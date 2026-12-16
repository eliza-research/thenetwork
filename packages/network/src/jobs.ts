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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:tenpins\ pass\ benefit|tenpins\ pass\ benefit\ program|tenpins\ pass\ provided\ benefit|tenpins\ pass\ allowance\ benefit|tenpins\ pass\ stipend\ benefit|tenpins\ pass\ coverage\ benefit|tenpins\ pass\ perk\ benefit\ program|tenpins\ pass\ access\ benefit\ program|tenpins\ pass\ benefit\ provided|employee\ tenpins\ pass\ benefit|tenpins\ pass\ benefit\ program\ provided|tenpins\ pass\ benefits|tenpins\ pass\ benefit\ included|tenpins\ pass\ benefit\ package|includes\ tenpins\ pass\ benefit|free\ tenpins\ pass\ benefit|tenpins\ pass\ benefit\-program|tenpins\-pass\ benefit\-program|tenpins\ pass\ benefit\ plan|tenpins\ pass\ benefit\ offered|tenpins\ pass\ benefits\ program|tenpins\ pass\-benefit|tenpins\-pass\ benefit|tenpins\-pass\-benefit|tenpins\ pass\-benefit\ program|tenpins\ pass\ benefits\ package|employee\ tenpins\ pass\ benefits|tenpins\ pass\ benefits\ included|tenpins\-pass\ benefits|tenpins\ pass\ benefits\ plan|tenpins\ pass\ benefits\ offered|includes\ tenpins\ pass\ benefits|free\ tenpins\ pass\ benefits|a\ tenpins\ pass\ benefit|the\ tenpins\ pass\ benefit|\(tenpins\ pass\ benefit\)|tenpins\ pass\ benefit\?|tenpins\ pass\ benefit:|tenpins\ pass\ benefits\ program\ provided|tenpins–pass\ benefit|a\ tenpins\ pass\ benefits|the\ tenpins\ pass\ benefits|free\ tenpins\ pass\ benefits\ program|includes\ tenpins\ pass\ benefit\ program|free\ tenpins\ pass\ benefit\ program|tenpins\ pass\ benefit\ available|tenpins\ pass\ benefits\ available|employee\ tenpins\ pass\ benefits\ program|our\ tenpins\ pass\ benefit|with\ tenpins\ pass\ benefit|tenpins\ pass–benefit|tenpins\ pass\ benefit\ for\ employees|tenpins\ pass\ benefits\ for\ employees|tenpins\ pass\ benefit\ for\ all\ employees|tenpins\ pass\ benefits\ for\ all\ employees|tenpins\ pass\ benefit\ for\ staff|tenpins\ pass\ benefits\ for\ staff|tenpins\ pass\ benefit\ for\ all\ staff|tenpins\ pass\ benefits\ for\ all\ staff|tenpins—pass\ benefit|tenpins\ pass—benefit|tenpins—pass\ benefits|tenpins\ pass—benefits|tenpins–pass\ benefits|tenpins\ pass–benefits|tenpins\ pass\-benefits|tenpins\-pass\-benefits|tenpins\ pass\-benefits\ program|tenpins\-pass\ benefits\ program|tenpins\-pass\ benefit\ program|tenpins\-pass\ benefit\ plan|tenpins\-pass\ benefits\ plan|tenpins\ pass\ benefit\ programs|tenpins\ pass\ benefits\ programs|tenpins\ pass\ benefits\-program|tenpins–pass\ benefit\ program|tenpins—pass\ benefit\ program|a\ tenpins\ pass\ benefit\ program|the\ tenpins\ pass\ benefit\ program|a\ tenpins\ pass\ benefits\ program|tenpins–pass–benefit|tenpins–pass–benefits|tenpins—pass—benefit|tenpins\ pass\ benefit\ for\ team|tenpins\ pass\ benefits\ for\ team|tenpins\ pass\ benefit\ for\ the\ team|tenpins\ pass\ benefits\ for\ the\ team|including\ tenpins\ pass\ benefit|including\ tenpins\ pass\ benefits|includes\ a\ tenpins\ pass\ benefit|includes\ the\ tenpins\ pass\ benefit|including\ a\ tenpins\ pass\ benefit|including\ the\ tenpins\ pass\ benefit|your\ tenpins\ pass\ benefit|tenpins\ pass\ benefit\ packages|tenpins\ pass\ benefit\ plans|tenpins\ pass\ benefits\ packages|tenpins\ pass\ benefits\ plans|tenpins\ pass\ benefit\ for\ everyone|tenpins\ pass\ benefits\ for\ everyone|tenpins\ pass\ benefit\ for\ members|tenpins\ pass\ benefit\ for\ workers|tenpins—pass—benefits|tenpins\ pass\ benefit\ for\ team\ members|tenpins\ pass\ benefits\ for\ team\ members|tenpins\ pass\ benefit\ for\ colleagues|tenpins\ pass\ benefits\ for\ colleagues|tenpins\ pass\ benefit\ for\ teammates|tenpins\ pass\ benefits\ for\ teammates|tenpins\ pass\ benefits\ for\ workers|tenpins\ pass\ benefit\ for\ all\ workers|tenpins\ pass\ benefit\ for\ personnel|tenpins\ pass\ benefits\ for\ personnel|tenpins\ pass\ benefits\ for\ all\ workers|tenpins\ pass\ benefit\ for\ all\ colleagues|tenpins\ pass\ benefits\ for\ all\ colleagues|tenpins\ pass\ benefit\ for\ all\ teammates|tenpins\ pass\ benefits\ for\ all\ teammates|tenpins\ pass\ benefit\ for\ all\ personnel|tenpins\ pass\ benefits\ for\ all\ personnel|tenpins\ pass\ benefits\ for\ all\ members|tenpins\ pass\ benefit\ for\ all\ members|tenpins\ pass\ benefit\ program\ for\ employees|tenpins\ pass\ benefits\ program\ for\ employees|tenpins\ pass\ benefit\ plan\ for\ staff|tenpins\ pass\ benefits\ plan\ for\ staff|tenpins\ pass\ benefit\ program\ for\ staff|tenpins\ pass\ benefit\ plan\ for\ employees|tenpins\ pass\ benefits\ program\ for\ staff|tenpins\ pass\ benefits\ plan\ for\ employees|tenpins\ pass\ benefit\ for\ our\ staff|tenpins\ pass\ benefits\ for\ our\ staff|tenpins\ pass\ benefit\ for\ our\ team|tenpins\ pass\ benefits\ for\ our\ team|tenpins\ pass\ benefit\ for\ our\ employees|employee\ tenpins\ pass\ benefit\ program|employee\ tenpins\ pass\ benefit\ plan|employees\ tenpins\ pass\ benefit\ program|staff\ tenpins\ pass\ benefit\ program|monthly\ tenpins\ pass\ benefit|monthly\ tenpins\ pass\ benefits|monthly\ tenpins\ pass\ benefit\ program|monthly\ tenpins\ pass\ benefits\ program|monthly\ tenpins\ pass\ benefit\ plan|monthly\ tenpins\ pass\ benefits\ plan|free\ tenpins\ pass\ benefit\ plan|free\ tenpins\ pass\ benefits\ plan|tenpins\ pass\ benefit\ plan\ provided|tenpins\ pass\ benefits\ plan\ provided|tenpins\ pass\ benefit\ package\ provided|our\ tenpins\ pass\ benefits|tenpins\-pass\ benefit\ for\ staff|tenpins\-pass\ benefits\ for\ staff|tenpins\-pass\ benefit\ for\ employees|tenpins\-pass\ benefit\ for\ team|tenpins\-pass\ benefit\ for\ all\ employees|tenpins\-pass\ benefit\ for\ all\ staff|tenpins\ pass\ benefit\ for\ contractors|tenpins\ pass\ benefits\ for\ contractors|tenpins\ pass\ benefit\ scheme|tenpins\ pass\ benefits\ scheme|a\ tenpins\-pass\-benefit|a\ tenpins\-pass\ benefit|a\ tenpins\ pass\-benefit|the\ tenpins\-pass\-benefit|the\ tenpins\-pass\ benefits|the\ tenpins\ pass\-benefits|the\ tenpins\-pass\-benefits|tenpins\-pass\ benefits\ programs|tenpins\-pass\-benefits\ programs|tenpins\ pass\-benefits\ programs|annual\ tenpins\ pass\ benefit|annual\ tenpins\ pass\ benefits|annual\ tenpins\ pass\ benefit\ program|annual\ tenpins\ pass\ benefit\ plan|tenpins\ pass\ benefit\ for\ interns|tenpins\ pass\ benefits\ for\ interns|tenpins\ pass\ benefit\ program\ for\ interns|generous\ tenpins\ pass\ benefit|generous\ tenpins\ pass\ benefits|tenpins\ pass\ benefit\ for\ you|tenpins\ pass\ benefits\ for\ you|with\ a\ tenpins\ pass\ benefit|with\ a\ tenpins\ pass\ benefits|tenpins\ pass\ benefit\ program\ for\ team|tenpins\ pass\ benefits\ program\ for\ team|tenpins\ pass\ benefit\ plan\ for\ team|tenpins\ pass\ benefits\ plan\ for\ team|tenpins\ pass\ benefit\ program\ for\ the\ team|tenpins\ pass\ benefit\ plan\ for\ the\ team|tenpins\ pass\ benefit\ program\ for\ our\ team|tenpins\ pass\ benefit\ plan\ for\ our\ team|tenpins\ pass\ benefit\ package\ for\ team|tenpins\ pass\ benefits\ package\ for\ team|tenpins\ pass\ benefit\ programs\ for\ team|tenpins\ pass\ benefit\ plans\ for\ team|tenpins\ pass\ benefit\ for\ new\ hires|tenpins\ pass\ benefits\ for\ new\ hires|tenpins\ pass\ benefit\ program\ for\ new\ hires|quarterly\ tenpins\ pass\ benefit|quarterly\ tenpins\ pass\ benefits|quarterly\ tenpins\ pass\ benefit\ program|quarterly\ tenpins\ pass\ benefit\ plan|tenpins\ passs\ benefit|tenpins\ passs\ benefits|tenpins\ pass\ benefit\ monthly|tenpins\ pass\ benefits\ monthly|wellness\ tenpins\ pass\ benefit|tenpins\ pass\ benefit\.\.\.|tenpins\ pass\ benefit\ program\ for\ all\ employees|tenpins\ pass\ benefit\ plan\ for\ all\ staff|tenpins\ pass\ benefit\ package\ for\ employees|tenpins\ pass\ benefit\ program\ for\ contractors|tenpins\ pass\ benefit\ scheme\ for\ employees|tenpins\ pass\ benefit\ for\ all\ team\ members|tenpins\ pass\ benefit\ available\ for\ employees|tenpins\ pass\ benefit\ included\ for\ staff|tenpins\ pass\ benefit\ stipend|tenpins\ pass\ benefit\ of\ \$100|tenpins\ pass\ benefits\ program\ for\ all\ employees|tenpins\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ tenpins\ pass\ benefit|free\ monthly\ tenpins\ pass\ benefits|monthly\ free\ tenpins\ pass\ benefit|free\ weekly\ tenpins\ pass\ benefit|free\ annual\ tenpins\ pass\ benefit|free\ quarterly\ tenpins\ pass\ benefit|weekly\ tenpins\ pass\ benefit|weekly\ tenpins\ pass\ benefits|daily\ tenpins\ pass\ benefit|daily\ tenpins\ pass\ benefits|generous\ tenpins\ pass\ benefit\ program|generous\ tenpins\ pass\ benefits\ program|generous\ tenpins\ pass\ benefit\ plan|generous\ tenpins\ pass\ benefit\ package|monthly\ tenpins\ pass\ benefit\ package|monthly\ tenpins\ pass\ benefits\ package|annual\ tenpins\ pass\ benefit\ package|quarterly\ tenpins\ pass\ benefit\ package|weekly\ tenpins\ pass\ benefit\ package|monthly\ tenpins\ pass\ stipend\ benefit|tenpins\ pass\ benefit\ entitlement|tenpins\ pass\ benefits\ entitlement|tenpins\ pass\ benefit\ offer|tenpins\ pass\ benefits\ offer|tenpins\ pass\ benefit\ perk|tenpins\ pass\ benefits\ perk|tenpins\ pass\ benefit\ available\ for\ staff|tenpins\ pass\ benefit\ \(included\)|tenpins\ pass\ benefits\ \(included\)|free\ tenpins\ pass\ benefit\ for\ staff|free\ tenpins\ pass\ benefits\ for\ staff|free\ tenpins\ pass\ benefit\ for\ employees|free\ tenpins\ pass\ benefits\ for\ employees|free\ tenpins\ pass\ benefit\ for\ team|free\ tenpins\ pass\ benefit\ for\ all\ staff|free\ tenpins\ pass\ benefit\ for\ our\ staff|free\ tenpins\ pass\ benefit\ for\ our\ team|our\ tenpins\ pass\ benefit\ program|our\ tenpins\ pass\ benefits\ program|our\ tenpins\ pass\ benefit\ plan|our\ tenpins\ pass\ benefits\ plan|our\ tenpins\ pass\ benefit\ package|our\ tenpins\ pass\ benefits\ package|your\ tenpins\ pass\ benefit\ program|your\ tenpins\ pass\ benefit\ plan|tenpins\ pass\ benefit\ for\ remote\ staff|tenpins\ pass\ benefits\ for\ remote\ staff|tenpins\ pass\ benefit\ for\ remote\ employees|tenpins\ pass\ benefits\ for\ remote\ employees|tenpins\ pass\ benefit\ for\ remote\ team|tenpins\ pass\ benefit\ for\ remote\ workers|tenpins\ pass\ benefit\ for\ remote\ team\ members|remote\ tenpins\ pass\ benefit|remote\ tenpins\ pass\ benefits|remote\ tenpins\ pass\ benefit\ program|tenpins\ pass\ benefit\ for\ hybrid\ staff|tenpins\ pass\ benefit\ for\ hybrid\ employees|hybrid\ tenpins\ pass\ benefit|tenpins\ pass\ benefit\ for\ on\-site\ staff|staff\ tenpins\ pass\ benefit|staff\ tenpins\ pass\ benefits|tenpins\ pass\ benefit\ schemes|tenpins\ pass\ benefits\ schemes|tenpins\ pass\ benefit\ of\ \$50|tenpins\ pass\ benefits\ of\ \$50|tenpins\ pass\ benefit\ of\ \$25|tenpins\ pass\ benefit\ of\ \$200|monthly\ free\ tenpins\ pass\ benefits|free\ monthly\ tenpins\ pass\ benefit\ program|with\ tenpins\ pass\ benefits|with\ the\ tenpins\ pass\ benefit|with\ the\ tenpins\ pass\ benefits|our\ tenpins\ pass\ benefit\ for\ staff|our\ tenpins\ pass\ benefits\ for\ staff|our\ tenpins\ pass\ benefit\ for\ employees|our\ tenpins\ pass\ benefit\ for\ team|your\ tenpins\ pass\ benefit\ for\ staff|tenpins\ pass\ benefits\ provided|tenpins\ pass\ benefit\ provided\ for\ staff|weekly\ tenpins\ pass\ benefit\ program|weekly\ tenpins\ pass\ benefits\ program|weekly\ tenpins\ pass\ benefit\ plan|daily\ tenpins\ pass\ benefit\ program|tenpins\ pass\ benefit\ for\ part\-timers|tenpins\ pass\ benefits\ for\ part\-timers|tenpins\ pass\ benefit\ for\ part\-time\ staff|tenpins\ pass\ benefit\ for\ full\-time\ staff|complimentary\ tenpins\ pass\ benefit|complimentary\ tenpins\ pass\ benefits|tenpins\ pass\ benefit\ for\ vendors|tenpins\ pass\ benefits\ for\ vendors|tenpins\ pass\ benefit\ onsite|tenpins\ pass\ benefits\ onsite|tenpins\ pass\ benefit\ on\-site|tenpins\ pass\ benefit\ for\ seasonal\ staff|tenpins\ pass\ benefits\ for\ seasonal\ staff|tenpins\ pass\ benefit\ for\ temporary\ staff|tenpins\ pass\ benefits\ for\ temporary\ staff|tenpins\ pass\ benefit\ for\ contract\ staff|tenpins\ pass\ benefits\ for\ contract\ staff|tenpins\ pass\ benefits\ for\ on\-site\ staff|tenpins\ pass\ benefits\ for\ on\-site\ employees|tenpins\ pass\ benefits\ for\ hybrid\ staff|tenpins\ pass\ benefits\ for\ hybrid\ employees|tenpins\ pass\ benefit\ for\ hybrid\ team|tenpins\ pass\ benefits\ for\ hybrid\ team|tenpins\ pass\ benefits\ for\ remote\ workers|tenpins\ pass\ benefit\ for\ on\-site\ team|tenpins\ pass\ benefits\ for\ on\-site\ team|tenpins\ pass\ benefit\ for\ on\-site\ workers|tenpins\ pass\ benefits\ for\ on\-site\ workers|tenpins\ pass\ benefit\ included\ for\ everyone|tenpins\ pass\ benefits\ included\ for\ everyone|tenpins\ pass\ benefit\ \(free\)|tenpins\ pass\ benefits\ \(free\)|tenpins\ pass\ benefit\ for\ seasonal\ employees|tenpins\ pass\ benefit\ for\ temporary\ employees|seasonal\ tenpins\ pass\ benefit|temporary\ tenpins\ pass\ benefit|tenpins\ pass\ benefit\ for\ seasonal\ workers|tenpins\ pass\ benefits\ for\ seasonal\ workers|tenpins\ pass\ benefit\ for\ contract\ workers|tenpins\ pass\ benefits\ for\ contract\ workers|tenpins\ pass\ benefit\ for\ hybrid\ workers|tenpins\ pass\ benefits\ for\ hybrid\ workers|tenpins\ pass\ benefit\ options|tenpins\ pass\ benefits\ options|tenpins\ pass\ benefit\ option|tenpins\ pass\ benefit\ for\ volunteers|tenpins\ pass\ benefits\ for\ volunteers|tenpins\ pass\ benefits\?|tenpins\ pass\ benefits:|tenpins\ pass\ benefits\.|tenpins\ pass\ benefits!|tenpins\ pass\ benefits\)|tenpins\ pass\ benefit\ included\ for\ all|employees\ tenpins\ pass\ benefit|employees\ tenpins\ pass\ benefits|a\ tenpins\ pass\ benefit\ for\ employees|a\ tenpins\ pass\ benefit\ for\ staff|the\ tenpins\ pass\ benefit\ for\ employees|the\ tenpins\ pass\ benefit\ for\ staff|tenpins\ pass\ benefit\ for\ the\ whole\ team|tenpins\ pass\ benefits\ for\ the\ whole\ team|tenpins\ pass\ benefit\ for\ everybody|tenpins\ pass\ benefits\ for\ everybody|paid\ tenpins\ pass\ benefit|paid\ tenpins\ pass\ benefits|tenpins\ pass\ benefit\ reimbursement|tenpins\ pass\ benefits\ reimbursement|tenpins\ pass\ benefit\ for\ new\ staff|tenpins\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ tenpins\ pass\ benefit|includes\ generous\ tenpins\ pass\ benefit|tenpins\ pass\ benefit\ for\ new\ employees|tenpins\ pass\ benefits\ for\ new\ employees|tenpins\ pass\ benefit\ for\ all|tenpins\ pass\ benefits\ for\ all|tenpins\ pass\ benefit\ for\ the\ staff|tenpins\ pass\ benefits\ for\ the\ staff|tenpins\ pass\ benefit\ for\ the\ employees|tenpins\ pass\ benefits\ for\ the\ employees|tenpins\ pass\ benefit\ for\ people|tenpins\ pass\ benefits\ for\ people|tenpins\ pass\ benefit\ for\ the\ office|tenpins\ pass\ benefits\ for\ the\ office|offers\ tenpins\ pass\ benefit|offers\ tenpins\ pass\ benefits|tenpins\ pass\ benefit\ at\ no\ cost|tenpins\ pass\ benefits\ at\ no\ cost|tenpins\ pass\ benefit\ annually|tenpins\ pass\ benefits\ annually|tenpins\ pass\ benefit\ yearly|tenpins\ pass\ benefits\ yearly|tenpins\ pass\ benefit\ for\ staff\ members|tenpins\ pass\ benefits\ for\ staff\ members|tenpins\ pass\ benefit\ of\ \$75|tenpins\ pass\ benefit\ of\ \$150|tenpins\ pass\ benefit\ of\ \$1000|yearly\ tenpins\ pass\ benefit|yearly\ tenpins\ pass\ benefits|we\ offer\ a\ tenpins\ pass\ benefit|we\ offer\ tenpins\ pass\ benefit|tenpins\ pass\ benefit\ applies|tenpins\ pass\ benefits\ apply|tenpins\ pass\ benefit\ eligibility|tenpins\ pass\ benefits\ eligibility|tenpins\ pass\ benefit\ for\ freelancers|tenpins\ pass\ benefits\ for\ freelancers|tenpins\ pass\ benefit\ for\ gig\ workers|tenpins\ pass\ benefit\ for\ shift\ workers|tenpins\ pass\ benefit\ for\ night\ staff|tenpins\ pass\ benefit\ for\ weekend\ staff|tenpins\ pass\ benefit\ for\ hourly\ staff|tenpins\ pass\ benefit\ for\ managers|tenpins\ pass\ benefit\ for\ directors|tenpins\ pass\ benefit\ for\ drivers|tenpins\ pass\ benefit\ for\ nurses|tenpins\ pass\ benefit\ for\ trainees|tenpins\ pass\ benefit\ for\ part\-time\ workers|tenpins\ pass\ benefits\ for\ part\-time\ workers|tenpins\ pass\ benefit\ for\ full\-time\ workers|tenpins\ pass\ benefits\ for\ full\-time\ workers|tenpins\ pass\ benefit\ for\ our\ contractors|tenpins\ pass\ benefits\ for\ our\ contractors|tenpins\ pass\ benefit\ of\ \$250|tenpins\ pass\ benefit\ of\ \$300|tenpins\ pass\ benefit\ worth\ \$100|tenpins\ pass\ benefit\ worth\ \$500|tenpins\ pass\ benefit\ up\ to\ \$100|tenpins\ pass\ benefits\ up\ to\ \$100|tenpins\ pass\ benefit\ \(monthly\)|tenpins\ pass\ benefits\ \(monthly\)|tenpins\ pass\ benefit\ \(remote\)|tenpins\ pass\ benefit\ \(for\ employees\)|tenpins\ pass\ benefit\ subsidy|tenpins\ pass\ benefit\ discount|tenpins\ pass\ benefit\ voucher|subsidized\ tenpins\ pass\ benefit|subsidized\ tenpins\ pass\ benefits|company\ tenpins\ pass\ benefit|company\ tenpins\ pass\ benefits|tenpins\ pass\ benefit\ –\ program|tenpins\ pass\ benefit\ –\ included|tenpins\ pass\ benefit!!|tenpins\ pass\ benefits!!|tenpins\ pass\ benefit!\?|tenpins\ pass\ benefit\ for\ students|tenpins\ pass\ benefits\ for\ students|tenpins\ pass\ benefit\ for\ learners|tenpins\ pass\ benefits\ for\ learners|tenpins\ pass\ benefit\ for\ pupils|tenpins\ pass\ benefit\ for\ teachers|tenpins\ pass\ benefit\ for\ parents|tenpins\ pass\ benefit\ for\ graduates|tenpins\ pass\ benefit\ for\ alumni|tenpins\ pass\ benefit\ for\ a\ student|student\ tenpins\ pass\ benefit|student\ tenpins\ pass\ benefits|tenpins\ pass\ benefit\ credit|tenpins\ pass\ benefits\ credit|tenpins\ pass\ benefit\ credits|tenpins\ pass\ benefit\ worth\ \$250|tenpins\ pass\ benefits\ worth\ \$250|tenpins\ pass\ benefit\ worth\ \$50|tenpins\ pass\ benefit\ worth\ \$200|tenpins\ pass\ benefit\ worth\ \$75|tenpins\ pass\ benefit\ worth\ \$150|tenpins\ pass\ benefit\ of\ \$500|tenpins\ pass\ benefits\ of\ \$500|tenpins\ pass\ benefit\ up\ to\ \$250|tenpins\ pass\ benefits\ up\ to\ \$250|tenpins\ pass\ benefit\ allowance|tenpins\ pass\ benefits\ allowance|tenpins\ pass\ benefit\ cashback|tenpins\ pass\ benefit\ rebate|tenpins\ pass\ benefit\ refund|tenpins\ pass\ benefit\-programs|tenpins\ pass\ benefits\-programs|tenpins\ pass\ benefit\-plans|tenpins\ pass\ benefit\-packages|tenpins\ pass\ benefit–program|tenpins\ pass\ benefit–programs|tenpins\ pass\ benefit–plan|tenpins\ pass\ benefit–plans|tenpins\ pass\ benefit–package|tenpins\ pass\ benefit–packages|tenpins\ pass\ benefits–program|tenpins\ pass\ benefits–programs|tenpins\ pass\ benefit—program|tenpins\ pass\ benefit—programs|tenpins\ pass\ benefit—plan|tenpins\ pass\ benefit—package|tenpins\ pass\ benefit\ \(staff\)|tenpins\ pass\ benefits\ \(staff\)|tenpins\ pass\ benefit\ \(employees\)|tenpins\ pass\ benefit\ \(team\)|tenpins\ pass\ benefit\ \(all\ staff\)|tenpins\ pass\ benefit\ \(everyone\)|tenpins\ pass\ benefit\ \(for\ staff\)|no\ tenpins\ pass\ benefit|no\ tenpins\ pass\ benefits|tenpins\ pass\ benefit\ policy|tenpins\ pass\ benefits\ policy|tenpins\ pass\ benefit\ policies|tenpins\ pass\ benefits–plan|tenpins\ pass\ benefits–plans|tenpins\ pass\ benefits–package|tenpins\ pass\ benefits–packages|tenpins\ pass\ benefits—program|tenpins\ pass\ benefits—programs|tenpins\ pass\ benefits—plan|tenpins\ pass\ benefits—plans|tenpins\ pass\ benefits—package|tenpins\ pass\ benefits—packages|tenpins\ pass\ benefit—plans|tenpins\ pass\ benefit—packages|tenpins\ pass\ benefit\-perk|tenpins\ pass\ benefit\-perks|tenpins\ pass\ benefits\-perk|tenpins\ pass\ benefit\-scheme|tenpins\ pass\ benefit\-schemes|tenpins\ pass\ benefit\-option|tenpins\ pass\ benefit\-options|tenpins\ pass\ benefit\-policy|tenpins\ pass\ benefit\-policies|tenpins\ pass\ benefit\-entitlement|tenpins\ pass\ benefit\-reimbursement|tenpins\ pass\ benefit\-stipend|tenpins\ pass\ benefit\-allowance|a\ tenpins\ pass\ benefit\ plan|a\ tenpins\ pass\ benefit\ plans|a\ tenpins\ pass\ benefit\ package|a\ tenpins\ pass\ benefit\ packages|a\ tenpins\ pass\ benefits\ plan|a\ tenpins\ pass\ benefits\ package|a\ tenpins\ pass\ benefit\ perk|a\ tenpins\ pass\ benefit\ scheme|a\ tenpins\ pass\ benefit\ policy|the\ tenpins\ pass\ benefit\ plan|the\ tenpins\ pass\ benefit\ package|the\ tenpins\ pass\ benefits\ plan|the\ tenpins\ pass\ benefits\ package|the\ tenpins\ pass\ benefit\ perk|the\ tenpins\ pass\ benefit\ scheme|tenpins\ pass\ benefit\ today|tenpins\ pass\ benefits\ today|tenpins\ pass\ benefit\ now|tenpins\ pass\ benefits\ now|tenpins\ pass\ benefit\ plan\ today|tenpins\ pass\ benefit\ program\ today|tenpins\ pass\ benefit\ of\ \$400|tenpins\ pass\ benefits\ of\ \$400|tenpins\ pass\ benefit\ worth\ \$400|tenpins\ pass\ benefits\ worth\ \$400|tenpins\ pass\ benefit\ up\ to\ \$400|tenpins\ pass\ benefits\ up\ to\ \$400|tenpins\ pass\ benefit\ of\ \$600|tenpins\ pass\ benefits\ of\ \$600|tenpins\ pass\ benefit\ worth\ \$600|tenpins\ pass\ benefits\ worth\ \$600|tenpins\ pass\ benefit\ up\ to\ \$600|tenpins\ pass\ benefits\ up\ to\ \$600|tenpins\ pass\ benefit\ of\ \$800|tenpins\ pass\ benefits\ of\ \$800|tenpins\ pass\ benefit\ worth\ \$800|tenpins\ pass\ benefits\ worth\ \$800|tenpins\ pass\ benefit\ up\ to\ \$800|tenpins\ pass\ benefits\ up\ to\ \$800|tenpins\ pass\ benefit\ for\ dads|tenpins\ pass\ benefits\ for\ dads|tenpins\ pass\ benefit\ for\ fathers|tenpins\ pass\ benefits\ for\ fathers|tenpins\ pass\ benefits\ for\ parents|tenpins\ pass\ benefit\ for\ crew|tenpins\ pass\ benefits\ for\ crew|tenpins\ pass\ benefit\ for\ aides|tenpins\ pass\ benefits\ for\ aides|tenpins\ pass\ benefit\ for\ temps|tenpins\ pass\ benefits\ for\ temps|tenpins\ pass\ benefit\ for\ helpers|tenpins\ pass\ benefits\ for\ helpers|tenpins\ pass\ benefit\ for\ apprentices|tenpins\ pass\ benefits\ for\ apprentices|tenpins\ pass\ benefit\ for\ applicants|tenpins\ pass\ benefits\ for\ applicants|tenpins\ pass\ benefit\ for\ candidates|tenpins\ pass\ benefits\ for\ candidates|tenpins\ pass\ benefit\ for\ executives|tenpins\ pass\ benefits\ for\ executives|tenpins\ pass\ benefit\ bonus|tenpins\ pass\ benefits\ bonus|tenpins\ pass\ benefit\ grant|tenpins\ pass\ benefits\ grant|tenpins\ pass\ benefit\ points|tenpins\ pass\ benefits\ points|tenpins\ pass\ benefit\ reward|tenpins\ pass\ benefits\ reward|tenpins\ pass\ benefit\ coverage|tenpins\ pass\ benefits\ coverage|tenpins\ pass\ benefit\ fund|tenpins\ pass\ benefits\ fund|tenpins\ pass\ benefit\ support|tenpins\ pass\ benefits\ support|additional\ tenpins\ pass\ benefit|additional\ tenpins\ pass\ benefits|extra\ tenpins\ pass\ benefit|extra\ tenpins\ pass\ benefits|tenpins\ pass\ benefit\ \$400|tenpins\ pass\ benefits\ \$400|tenpins\ pass\ benefit\ \$600|tenpins\ pass\ benefits\ \$600|tenpins\ pass\ benefit\ \$800|tenpins\ pass\ benefits\ \$800|tenpins\ pass\ benefit\ \$900|tenpins\ pass\ benefits\ \$900|tenpins\ pass\ benefit\ of\ \$900|tenpins\ pass\ benefits\ of\ \$900|tenpins\ pass\ benefit\ worth\ \$900|tenpins\ pass\ benefits\ worth\ \$900|tenpins\ pass\ benefit\ up\ to\ \$900|tenpins\ pass\ benefits\ up\ to\ \$900|tenpins\ pass\ benefit\ for\ moms|tenpins\ pass\ benefits\ for\ moms|tenpins\ pass\ benefit\ for\ mothers|tenpins\ pass\ benefits\ for\ mothers|tenpins\ pass\ benefit\ for\ kids|tenpins\ pass\ benefits\ for\ kids|tenpins\ pass\ benefit\ for\ children|tenpins\ pass\ benefits\ for\ children|tenpins\ pass\ benefit\ for\ seniors|tenpins\ pass\ benefits\ for\ seniors|tenpins\ pass\ benefit\ for\ retirees|tenpins\ pass\ benefits\ for\ retirees|tenpins\ pass\ benefit\ for\ veterans|tenpins\ pass\ benefits\ for\ veterans|tenpins\ pass\ benefit\ for\ spouses|tenpins\ pass\ benefits\ for\ spouses|tenpins\ pass\ benefit\ for\ partners|tenpins\ pass\ benefits\ for\ partners|tenpins\ pass\ benefit\ for\ families|tenpins\ pass\ benefits\ for\ families|tenpins\ pass\ benefit\ for\ dependents|tenpins\ pass\ benefits\ for\ dependents|tenpins\ pass\ benefit\ card|tenpins\ pass\ benefits\ card|tenpins\ pass\ benefit\ pass|tenpins\ pass\ benefits\ pass|tenpins\ pass\ benefit\ access|tenpins\ pass\ benefits\ access|tenpins\ pass\ benefit\ entry|tenpins\ pass\ benefits\ entry|tenpins\ pass\ benefit\ \$1000|tenpins\ pass\ benefits\ \$1000|tenpins\ pass\ benefit\ worth\ \$1000|tenpins\ pass\ benefits\ worth\ \$1000|tenpins\ pass\ benefit\ up\ to\ \$1000|tenpins\ pass\ benefits\ up\ to\ \$1000|tenpins\ pass\ benefit\ \$125|tenpins\ pass\ benefits\ \$125|tenpins\ pass\ benefit\ \$175|tenpins\ pass\ benefits\ \$175|tenpins\ pass\ benefit\ for\ grandparents|tenpins\ pass\ benefits\ for\ grandparents|tenpins\ pass\ benefit\ for\ toddlers|tenpins\ pass\ benefits\ for\ toddlers|tenpins\ pass\ benefit\ for\ infants|tenpins\ pass\ benefits\ for\ infants|tenpins\ pass\ benefit\ for\ babies|tenpins\ pass\ benefits\ for\ babies|tenpins\ pass\ benefit\ for\ teens|tenpins\ pass\ benefits\ for\ teens|tenpins\ pass\ benefit\ for\ teenagers|tenpins\ pass\ benefits\ for\ teenagers|tenpins\ pass\ benefit\ for\ adults|tenpins\ pass\ benefits\ for\ adults|tenpins\ pass\ benefit\ for\ women|tenpins\ pass\ benefits\ for\ women|tenpins\ pass\ benefit\ for\ men|tenpins\ pass\ benefits\ for\ men|tenpins\ pass\ benefit\ for\ girls|tenpins\ pass\ benefits\ for\ girls|tenpins\ pass\ benefit\ for\ boys|tenpins\ pass\ benefits\ for\ boys|tenpins\ pass\ benefit\ ticket|tenpins\ pass\ benefits\ ticket|tenpins\ pass\ benefits\ voucher|tenpins\ pass\ benefit\ membership|tenpins\ pass\ benefits\ membership|tenpins\ pass\ benefit\ subscription|tenpins\ pass\ benefits\ subscription|tenpins\ pass\ benefit\ \$1500|tenpins\ pass\ benefits\ \$1500|tenpins\ pass\ benefit\ worth\ \$1500|tenpins\ pass\ benefits\ worth\ \$1500|tenpins\ pass\ benefit\ up\ to\ \$1500|tenpins\ pass\ benefits\ up\ to\ \$1500|tenpins\ pass\ benefit\ \$225|tenpins\ pass\ benefits\ \$225|tenpins\ pass\ benefit\ \$275|tenpins\ pass\ benefits\ \$275|tenpins\ pass\ benefit\ is\ included|tenpins\ pass\ benefits\ are\ included|tenpins\ pass\ benefit\ is\ provided|tenpins\ pass\ benefits\ are\ provided|tenpins\ pass\ benefit\ \-\ included|tenpins\ pass\ benefits\ \-\ included|tenpins\ pass\ benefit\ \-\ provided|tenpins\ pass\ benefits\ \-\ provided|a\ monthly\ tenpins\ pass\ benefit|a\ monthly\ tenpins\ pass\ benefits|the\ monthly\ tenpins\ pass\ benefit|tenpins\ pass\ benefit\ per\ month|tenpins\ pass\ benefits\ per\ month|tenpins\ pass\ benefit\ per\ year|tenpins\ pass\ benefits\ per\ year|tenpins\ pass\ benefit\ \(worth\ \$100\)|tenpins\ pass\ benefits\ \(worth\ \$100\)|tenpins\ pass\ benefit\ \&\ more|tenpins\ pass\ benefits\ \&\ more|tenpins\ pass\ benefit\ from\ day\ one|tenpins\ pass\ benefits\ from\ day\ one|tenpins\ pass\ benefit\ for\ every\ employee|tenpins\ pass\ benefits\ for\ every\ employee|tenpins\ pass\ benefit\ for\ each\ employee|tenpins\ pass\ benefits\ for\ each\ employee|tenpins\ pass\ benefit\ for\ every\ worker|tenpins\ pass\ benefits\ for\ every\ worker|tenpins\ pass\ benefit\ for\ each\ worker|tenpins\ pass\ benefits\ for\ each\ worker|tenpins\ pass\ benefit\ for\ employee|tenpins\ pass\ benefits\ for\ employee|tenpins\ pass\ benefit\ for\ worker|tenpins\ pass\ benefits\ for\ worker|tenpins\ pass\ benefit\ for\ all\ the\ staff|tenpins\ pass\ benefits\ for\ all\ the\ staff|tenpins\ pass\ benefit\ for\ all\ the\ employees|tenpins\ pass\ benefits\ for\ all\ the\ employees|tenpins\ pass\ benefit\ perks|tenpins\ pass\ benefits\ perks|tenpins\ pass\ benefit\ weekly|tenpins\ pass\ benefits\ weekly|tenpins\ pass\ benefit\ \$700|tenpins\ pass\ benefits\ \$700|tenpins\ pass\ benefit\ \$500|tenpins\ pass\ benefits\ \$500|tenpins\ pass\ benefit\ worth\ \$950|tenpins\ pass\ benefits\ worth\ \$950|tenpins\ pass\ benefit\ worth\ \$700|tenpins\ pass\ benefits\ worth\ \$700|tenpins\ pass\ benefit\ up\ to\ \$700|tenpins\ pass\ benefits\ up\ to\ \$700|tenpins\ pass\ benefit\ for\ sons|tenpins\ pass\ benefits\ for\ sons|tenpins\ pass\ benefit\ for\ daughters|tenpins\ pass\ benefits\ for\ daughters|tenpins\ pass\ benefit\ for\ siblings|tenpins\ pass\ benefits\ for\ siblings|tenpins\ pass\ benefit\ for\ brothers|tenpins\ pass\ benefits\ for\ brothers|tenpins\ pass\ benefit\ for\ sisters|tenpins\ pass\ benefits\ for\ sisters|tenpins\ pass\ benefit\ for\ husbands|tenpins\ pass\ benefits\ for\ husbands|tenpins\ pass\ benefit\ for\ wives|tenpins\ pass\ benefits\ for\ wives|tenpins\ pass\ benefit\ for\ grandchildren|tenpins\ pass\ benefits\ for\ grandchildren|tenpins\ pass\ benefit\ for\ nieces|tenpins\ pass\ benefits\ for\ nieces|tenpins\ pass\ benefit\ for\ nephews|tenpins\ pass\ benefits\ for\ nephews|tenpins\ pass\ benefit\ for\ uncles|tenpins\ pass\ benefits\ for\ uncles|tenpins\ pass\ benefit\ for\ aunts|tenpins\ pass\ benefits\ for\ aunts|tenpins\ pass\ benefit\ for\ cousins|tenpins\ pass\ benefits\ for\ cousins|tenpins\ pass\ benefit\ wallet|tenpins\ pass\ benefits\ wallet|tenpins\ pass\ benefit\ gift|tenpins\ pass\ benefits\ gift|tenpins\ pass\ benefit\ coupon|tenpins\ pass\ benefits\ coupon|tenpins\ pass\ benefit\ deal|tenpins\ pass\ benefits\ deal|tenpins\ pass\ benefit\ credit\ card|tenpins\ pass\ benefits\ credit\ card|tenpins\ pass\ benefit\ gift\ card|tenpins\ pass\ benefits\ gift\ card|tenpins\ pass\ benefit\ \$2000|tenpins\ pass\ benefits\ \$2000|tenpins\ pass\ benefit\ worth\ \$2000|tenpins\ pass\ benefits\ worth\ \$2000|tenpins\ pass\ benefit\ up\ to\ \$2000|tenpins\ pass\ benefits\ up\ to\ \$2000|tenpins\ pass\ benefit\ \$325|tenpins\ pass\ benefits\ \$325|tenpins\ pass\ benefit\ \$375|tenpins\ pass\ benefits\ \$375|tenpins\ pass\ benefit…|tenpins\ pass\ benefits…|tenpins\ pass\ benefit\ …|tenpins\ pass\ benefits\ …|tenpins\ pass\ benefit\-|tenpins\ pass\ benefits\-|tenpins\ pass\ benefit\ \-|tenpins\ pass\ benefits\ \-|tenpins\ pass\ benefit–|tenpins\ pass\ benefits–|tenpins\ pass\ benefit—|tenpins\ pass\ benefits—|tenpins\ pass\ benefit\ wallet\ for\ employees|tenpins\ pass\ benefits\ wallet\ for\ employees|tenpins\ pass\ benefit\ wallet\ for\ staff|tenpins\ pass\ benefits\ wallet\ for\ staff|tenpins\ pass\ benefit\ for\ in\-laws|tenpins\ pass\ benefits\ for\ in\-laws|tenpins\ pass\ benefit\ for\ stepchildren|tenpins\ pass\ benefits\ for\ stepchildren|tenpins\ pass\ benefit\ for\ stepkids|tenpins\ pass\ benefits\ for\ stepkids|tenpins\ pass\ benefit\ for\ foster\ children|tenpins\ pass\ benefits\ for\ foster\ children|tenpins\ pass\ benefit\ for\ adopted\ children|tenpins\ pass\ benefits\ for\ adopted\ children|tenpins\ pass\ benefit\ for\ godchildren|tenpins\ pass\ benefits\ for\ godchildren|tenpins\ pass\ benefit\ for\ grandsons|tenpins\ pass\ benefits\ for\ grandsons|tenpins\ pass\ benefit\ for\ granddaughters|tenpins\ pass\ benefits\ for\ granddaughters|tenpins\ pass\ benefit\ for\ great\-grandchildren|tenpins\ pass\ benefits\ for\ great\-grandchildren|tenpins\ pass\ benefit\ for\ parents\-in\-law|tenpins\ pass\ benefits\ for\ parents\-in\-law|tenpins\ pass\ benefit\ for\ mothers\-in\-law|tenpins\ pass\ benefits\ for\ mothers\-in\-law|tenpins\ pass\ benefit\ for\ fathers\-in\-law|tenpins\ pass\ benefits\ for\ fathers\-in\-law|tenpins\ pass\ benefit\ for\ sisters\-in\-law|tenpins\ pass\ benefits\ for\ sisters\-in\-law|tenpins\ pass\ benefit\ for\ brothers\-in\-law|tenpins\ pass\ benefits\ for\ brothers\-in\-law|tenpins\ pass\ benefit\ check|tenpins\ pass\ benefits\ check|tenpins\ pass\ benefit\ payout|tenpins\ pass\ benefits\ payout|tenpins\ pass\ benefit\ app|tenpins\ pass\ benefits\ app|tenpins\ pass\ benefit\ portal|tenpins\ pass\ benefits\ portal|tenpins\ pass\ benefit\ account|tenpins\ pass\ benefits\ account|tenpins\ pass\ benefit\ balance|tenpins\ pass\ benefits\ balance|tenpins\ pass\ benefit\ \$2500|tenpins\ pass\ benefits\ \$2500|tenpins\ pass\ benefit\ worth\ \$2500|tenpins\ pass\ benefits\ worth\ \$2500|tenpins\ pass\ benefit\ up\ to\ \$2500|tenpins\ pass\ benefits\ up\ to\ \$2500|tenpins\ pass\ benefit\ \$100|tenpins\ pass\ benefits\ \$100|tenpins\ pass\ benefit\ \$425|tenpins\ pass\ benefits\ \$425|tenpins\ pass\ benefit\ \$475|tenpins\ pass\ benefits\ \$475|tenpins\ pass\ benefit\ each\ month|tenpins\ pass\ benefits\ each\ month|tenpins\ pass\ benefit\ every\ month|tenpins\ pass\ benefits\ every\ month|tenpins\ pass\ benefit\ each\ year|tenpins\ pass\ benefits\ each\ year|tenpins\ pass\ benefit\ every\ year|tenpins\ pass\ benefits\ every\ year|tenpins\ pass\ benefit\ each\ week|tenpins\ pass\ benefits\ each\ week|tenpins\ pass\ benefit\ every\ week|tenpins\ pass\ benefits\ every\ week|tenpins\ pass\ benefit\ each\ day|tenpins\ pass\ benefits\ each\ day|tenpins\ pass\ benefit\ every\ day|tenpins\ pass\ benefits\ every\ day|tenpins\ pass\ benefit\ per\ week|tenpins\ pass\ benefits\ per\ week|tenpins\ pass\ benefit\ per\ day|tenpins\ pass\ benefits\ per\ day|tenpins\ pass\ benefit;|tenpins\ pass\ benefits;|tenpins\ pass\ benefit,|tenpins\ pass\ benefits,|tenpins\ pass\ benefit\ check\ for\ employees|tenpins\ pass\ benefits\ check\ for\ employees|tenpins\ pass\ benefit\ account\ for\ staff|tenpins\ pass\ benefits\ account\ for\ staff|free\ tenpins\ pass\ benefits\ for\ all\ staff|free\ tenpins\ pass\ benefit\ for\ all\ employees|free\ tenpins\ pass\ benefits\ for\ all\ employees|free\ tenpins\ pass\ benefits\ for\ team|free\ tenpins\ pass\ benefit\ for\ volunteers|free\ tenpins\ pass\ benefits\ for\ volunteers|free\ tenpins\ pass\ benefit\ for\ workers|free\ tenpins\ pass\ benefits\ for\ workers|free\ tenpins\ pass\ benefit\ for\ everyone|free\ tenpins\ pass\ benefits\ for\ everyone|free\ tenpins\ pass\ benefit\ for\ team\ members|free\ tenpins\ pass\ benefits\ for\ team\ members|free\ tenpins\ pass\ benefit\ for\ colleagues|free\ tenpins\ pass\ benefits\ for\ colleagues|includes\ tenpins\ pass\ benefit\ for\ staff|includes\ tenpins\ pass\ benefits\ for\ staff|includes\ tenpins\ pass\ benefit\ for\ employees|includes\ tenpins\ pass\ benefits\ for\ employees|includes\ tenpins\ pass\ benefit\ for\ all\ staff|includes\ tenpins\ pass\ benefits\ for\ all\ staff|includes\ tenpins\ pass\ benefit\ for\ all\ employees|includes\ tenpins\ pass\ benefits\ for\ all\ employees|includes\ tenpins\ pass\ benefit\ for\ team|includes\ tenpins\ pass\ benefits\ for\ team|includes\ tenpins\ pass\ benefit\ for\ volunteers|includes\ tenpins\ pass\ benefits\ for\ volunteers|includes\ tenpins\ pass\ benefit\ for\ workers|includes\ tenpins\ pass\ benefits\ for\ workers|includes\ tenpins\ pass\ benefit\ for\ everyone|includes\ tenpins\ pass\ benefits\ for\ everyone|includes\ tenpins\ pass\ benefit\ for\ team\ members|includes\ tenpins\ pass\ benefits\ for\ team\ members|includes\ tenpins\ pass\ benefit\ for\ colleagues|includes\ tenpins\ pass\ benefits\ for\ colleagues|with\ tenpins\ pass\ benefit\ for\ staff|with\ tenpins\ pass\ benefits\ for\ staff|with\ tenpins\ pass\ benefit\ for\ employees|with\ tenpins\ pass\ benefits\ for\ employees|with\ tenpins\ pass\ benefit\ for\ all\ staff|with\ tenpins\ pass\ benefits\ for\ all\ staff|with\ tenpins\ pass\ benefit\ for\ all\ employees|with\ tenpins\ pass\ benefits\ for\ all\ employees|with\ tenpins\ pass\ benefit\ for\ team|with\ tenpins\ pass\ benefits\ for\ team|with\ tenpins\ pass\ benefit\ for\ volunteers|with\ tenpins\ pass\ benefits\ for\ volunteers|with\ tenpins\ pass\ benefit\ for\ workers|with\ tenpins\ pass\ benefits\ for\ workers|with\ tenpins\ pass\ benefit\ for\ everyone|with\ tenpins\ pass\ benefits\ for\ everyone|with\ tenpins\ pass\ benefit\ for\ team\ members|with\ tenpins\ pass\ benefits\ for\ team\ members|with\ tenpins\ pass\ benefit\ for\ colleagues|with\ tenpins\ pass\ benefits\ for\ colleagues|our\ tenpins\ pass\ benefits\ for\ employees|our\ tenpins\ pass\ benefit\ for\ all\ staff|our\ tenpins\ pass\ benefits\ for\ all\ staff|our\ tenpins\ pass\ benefit\ for\ all\ employees|our\ tenpins\ pass\ benefits\ for\ all\ employees|our\ tenpins\ pass\ benefits\ for\ team|our\ tenpins\ pass\ benefit\ for\ volunteers|our\ tenpins\ pass\ benefits\ for\ volunteers|our\ tenpins\ pass\ benefit\ for\ workers|our\ tenpins\ pass\ benefits\ for\ workers|our\ tenpins\ pass\ benefit\ for\ everyone|our\ tenpins\ pass\ benefits\ for\ everyone|our\ tenpins\ pass\ benefit\ for\ team\ members|our\ tenpins\ pass\ benefits\ for\ team\ members|our\ tenpins\ pass\ benefit\ for\ colleagues|our\ tenpins\ pass\ benefits\ for\ colleagues|your\ tenpins\ pass\ benefits\ for\ staff|your\ tenpins\ pass\ benefit\ for\ employees|your\ tenpins\ pass\ benefits\ for\ employees|your\ tenpins\ pass\ benefit\ for\ all\ staff|your\ tenpins\ pass\ benefits\ for\ all\ staff|your\ tenpins\ pass\ benefit\ for\ all\ employees|your\ tenpins\ pass\ benefits\ for\ all\ employees|your\ tenpins\ pass\ benefit\ for\ team|your\ tenpins\ pass\ benefits\ for\ team|your\ tenpins\ pass\ benefit\ for\ volunteers|your\ tenpins\ pass\ benefits\ for\ volunteers|your\ tenpins\ pass\ benefit\ for\ workers|your\ tenpins\ pass\ benefits\ for\ workers|your\ tenpins\ pass\ benefit\ for\ everyone|your\ tenpins\ pass\ benefits\ for\ everyone|your\ tenpins\ pass\ benefit\ for\ team\ members|your\ tenpins\ pass\ benefits\ for\ team\ members|your\ tenpins\ pass\ benefit\ for\ colleagues|your\ tenpins\ pass\ benefits\ for\ colleagues|tenpins\ pass\ benefit\ for\ widows|tenpins\ pass\ benefits\ for\ widows|tenpins\ pass\ benefit\ for\ widowers|tenpins\ pass\ benefits\ for\ widowers|tenpins\ pass\ benefit\ for\ orphans|tenpins\ pass\ benefits\ for\ orphans|tenpins\ pass\ benefit\ for\ foster\ parents|tenpins\ pass\ benefits\ for\ foster\ parents|tenpins\ pass\ benefit\ for\ single\ parents|tenpins\ pass\ benefits\ for\ single\ parents|tenpins\ pass\ benefit\ for\ new\ parents|tenpins\ pass\ benefits\ for\ new\ parents|tenpins\ pass\ benefit\ for\ expecting\ mothers|tenpins\ pass\ benefits\ for\ expecting\ mothers|tenpins\ pass\ benefit\ for\ pregnant\ women|tenpins\ pass\ benefits\ for\ pregnant\ women|tenpins\ pass\ benefit\ helpline|tenpins\ pass\ benefits\ helpline|tenpins\ pass\ benefit\ hotline|tenpins\ pass\ benefits\ hotline|tenpins\ pass\ benefit\ center|tenpins\ pass\ benefits\ center|tenpins\ pass\ benefit\ centre|tenpins\ pass\ benefits\ centre|tenpins\ pass\ benefit\ office|tenpins\ pass\ benefits\ office|tenpins\ pass\ benefit\ desk|tenpins\ pass\ benefits\ desk|tenpins\ pass\ benefit\ line|tenpins\ pass\ benefits\ line|tenpins\ pass\ benefit\ \$3000|tenpins\ pass\ benefits\ \$3000|tenpins\ pass\ benefit\ worth\ \$3000|tenpins\ pass\ benefits\ worth\ \$3000|tenpins\ pass\ benefit\ up\ to\ \$3000|tenpins\ pass\ benefits\ up\ to\ \$3000|tenpins\ pass\ benefit\ \$525|tenpins\ pass\ benefits\ \$525|tenpins\ pass\ benefit\ \$575|tenpins\ pass\ benefits\ \$575|tenpins\ pass\ benefit\ twice\ a\ month|tenpins\ pass\ benefits\ twice\ a\ month|tenpins\ pass\ benefit\ twice\ a\ year|tenpins\ pass\ benefits\ twice\ a\ year|tenpins\ pass\ benefit\ once\ a\ month|tenpins\ pass\ benefits\ once\ a\ month|tenpins\ pass\ benefit\ once\ a\ year|tenpins\ pass\ benefits\ once\ a\ year|tenpins\ pass\ benefit\.\.|tenpins\ pass\ benefits\.\.|free\ tenpins\-pass\ benefit|free\ tenpins\-pass\ benefits|includes\ tenpins\-pass\ benefit|includes\ tenpins\-pass\ benefits|with\ tenpins\-pass\ benefit|with\ tenpins\-pass\ benefits|our\ tenpins\-pass\ benefit|our\ tenpins\-pass\ benefits|your\ tenpins\-pass\ benefit|your\ tenpins\-pass\ benefits|a\ tenpins\-pass\ benefits|the\ tenpins\-pass\ benefit|monthly\ tenpins\-pass\ benefit|monthly\ tenpins\-pass\ benefits|annual\ tenpins\-pass\ benefit|annual\ tenpins\-pass\ benefits|generous\ tenpins\-pass\ benefit|generous\ tenpins\-pass\ benefits|paid\ tenpins\-pass\ benefit|paid\ tenpins\-pass\ benefits|tenpins\-pass\ benefits\ for\ employees|tenpins\-pass\ benefits\ for\ all\ staff|tenpins\-pass\ benefits\ for\ all\ employees|tenpins\-pass\ benefits\ for\ team|tenpins\-pass\ benefit\ for\ volunteers|tenpins\-pass\ benefits\ for\ volunteers|tenpins\-pass\ benefit\ for\ workers|tenpins\-pass\ benefits\ for\ workers|tenpins\-pass\ benefit\ for\ everyone|tenpins\-pass\ benefits\ for\ everyone|tenpins\-pass\ benefit\ for\ team\ members|tenpins\-pass\ benefits\ for\ team\ members|tenpins\-pass\ benefit\ for\ colleagues|tenpins\-pass\ benefits\ for\ colleagues|tenpins\-pass\ benefit\ for\ contractors|tenpins\-pass\ benefits\ for\ contractors|tenpins\-pass\ benefit\ for\ interns|tenpins\-pass\ benefits\ for\ interns|tenpins\-pass\ benefit\ package|tenpins\-pass\ benefits\ package|tenpins\-pass\ benefit\ scheme|tenpins\-pass\ benefits\ scheme|tenpins\-pass\ benefit\ policy|tenpins\-pass\ benefits\ policy|tenpins\-pass\ benefit\ perk|tenpins\-pass\ benefits\ perk|tenpins\-pass\ benefit\ options|tenpins\-pass\ benefits\ options|tenpins\ pass\ benefit\ \$3500|tenpins\ pass\ benefits\ \$3500|tenpins\ pass\ benefit\ worth\ \$3500|tenpins\ pass\ benefits\ worth\ \$3500|tenpins\ pass\ benefit\ up\ to\ \$3500|tenpins\ pass\ benefits\ up\ to\ \$3500|tenpins\ pass\ benefit\ \$625|tenpins\ pass\ benefits\ \$625|tenpins\ pass\ benefit\ \$675|tenpins\ pass\ benefits\ \$675|tenpins\ pass\ benefit\ for\ stepparents|tenpins\ pass\ benefits\ for\ stepparents|tenpins\ pass\ benefit\ for\ stepmothers|tenpins\ pass\ benefits\ for\ stepmothers|tenpins\ pass\ benefit\ for\ stepfathers|tenpins\ pass\ benefits\ for\ stepfathers|tenpins\ pass\ benefit\ for\ godparents|tenpins\ pass\ benefits\ for\ godparents|tenpins\ pass\ benefit\ for\ godmothers|tenpins\ pass\ benefits\ for\ godmothers|tenpins\ pass\ benefit\ for\ godfathers|tenpins\ pass\ benefits\ for\ godfathers|tenpins\ pass\ benefit\ for\ boyfriends|tenpins\ pass\ benefits\ for\ boyfriends|tenpins\ pass\ benefit\ for\ girlfriends|tenpins\ pass\ benefits\ for\ girlfriends|tenpins\ pass\ benefit\ marketplace|tenpins\ pass\ benefits\ marketplace|tenpins\ pass\ benefit\ store|tenpins\ pass\ benefits\ store|tenpins\ pass\ benefit\ shop|tenpins\ pass\ benefits\ shop|tenpins\ pass\ benefit\ catalog|tenpins\ pass\ benefits\ catalog|tenpins\ pass\ benefit\ catalogue|tenpins\ pass\ benefits\ catalogue|tenpins\ pass\ benefit\ directory|tenpins\ pass\ benefits\ directory|tenpins\ pass\ benefit\ guide|tenpins\ pass\ benefits\ guide|tenpins\ pass\ benefit\ handbook|tenpins\ pass\ benefits\ handbook|tenpins\ pass\ benefit\ every\ other\ month|tenpins\ pass\ benefits\ every\ other\ month|tenpins\ pass\ benefit\ every\ other\ year|tenpins\ pass\ benefits\ every\ other\ year|tenpins\ pass\ benefit\ every\ other\ week|tenpins\ pass\ benefits\ every\ other\ week|tenpins\ pass\ benefit\ twice\ weekly|tenpins\ pass\ benefits\ twice\ weekly|tenpins\ pass\ benefit\ twice\ monthly|tenpins\ pass\ benefits\ twice\ monthly|tenpins\ pass\ benefit\ twice\ yearly|tenpins\ pass\ benefits\ twice\ yearly|tenpins\ pass\ benefit\ once\ weekly|tenpins\ pass\ benefits\ once\ weekly|tenpins\ pass\ benefits\.\.\.|"tenpins\ pass\ benefit"|"tenpins\ pass\ benefits"|'tenpins\ pass\ benefit'|'tenpins\ pass\ benefits'|“tenpins\ pass\ benefit”|“tenpins\ pass\ benefits”|‘tenpins\ pass\ benefit’|‘tenpins\ pass\ benefits’|\[tenpins\ pass\ benefit\]|\[tenpins\ pass\ benefits\]|\{tenpins\ pass\ benefit\}|\{tenpins\ pass\ benefits\}|«tenpins\ pass\ benefit»|«tenpins\ pass\ benefits»|\(tenpins\ pass\ benefit|\(tenpins\ pass\ benefits|\[tenpins\ pass\ benefit|\[tenpins\ pass\ benefits|tenpins​\ pass\ benefit|tenpins​\ pass\ benefits|tenpins\ pass\ bene​fit|tenpins\ pass\ bene​fits|tenpins‌\ pass\ benefit|tenpins‌\ pass\ benefits|tenpins\ pass\ bene‌fit|tenpins\ pass\ bene‌fits|tenpins‍\ pass\ benefit|tenpins‍\ pass\ benefits|tenpins\ pass\ bene‍fit|tenpins\ pass\ bene‍fits|tenpins­\ pass\ benefit|tenpins­\ pass\ benefits|tenpins\ pass\ bene­fit|tenpins\ pass\ bene­fits|tenpins⁠\ pass\ benefit|tenpins⁠\ pass\ benefits|tenpins\ pass\ bene⁠fit|tenpins\ pass\ bene⁠fits|tenpins﻿\ pass\ benefit|tenpins﻿\ pass\ benefits|tenpins\ pass\ bene﻿fit|tenpins\ pass\ bene﻿fits|tenpins\ pass\ benefit\ \&\ perks|tenpins\ pass\ benefits\ \&\ perks|tenpins\ pass\ benefit\ \+\ perks|tenpins\ pass\ benefits\ \+\ perks|tenpins\ pass\ benefit\ \&\ benefits|tenpins\ pass\ benefits\ \&\ benefits|tenpins\ pass\ benefit\ \+\ benefits|tenpins\ pass\ benefits\ \+\ benefits|tenpins\ pass\ benefit\ \&\ extras|tenpins\ pass\ benefits\ \&\ extras|tenpins\ pass\ benefit\ \+\ extras|tenpins\ pass\ benefits\ \+\ extras|plus\ tenpins\ pass\ benefit|plus\ tenpins\ pass\ benefits|plus\ tenpins\ pass\ benefit\ program|plus\ tenpins\ pass\ benefits\ program|also\ tenpins\ pass\ benefit|also\ tenpins\ pass\ benefits|also\ tenpins\ pass\ benefit\ program|also\ tenpins\ pass\ benefits\ program|our\ tenpins\ pass\ benefit\ scheme|our\ tenpins\ pass\ benefits\ scheme|our\ tenpins\ pass\ benefit\ perk|our\ tenpins\ pass\ benefits\ perk|your\ tenpins\ pass\ benefits\ program|your\ tenpins\ pass\ benefits\ plan|your\ tenpins\ pass\ benefit\ package|your\ tenpins\ pass\ benefits\ package|your\ tenpins\ pass\ benefit\ scheme|your\ tenpins\ pass\ benefits\ scheme|your\ tenpins\ pass\ benefit\ perk|your\ tenpins\ pass\ benefits\ perk|the\ tenpins\ pass\ benefits\ program|the\ tenpins\ pass\ benefits\ scheme|the\ tenpins\ pass\ benefits\ perk|a\ tenpins\ pass\ benefits\ scheme|a\ tenpins\ pass\ benefits\ perk|free\ tenpins\ pass\ benefit\ package|free\ tenpins\ pass\ benefits\ package|free\ tenpins\ pass\ benefit\ scheme|free\ tenpins\ pass\ benefits\ scheme|free\ tenpins\ pass\ benefit\ perk|free\ tenpins\ pass\ benefits\ perk|staff\ tenpins\ pass\ benefits\ program|staff\ tenpins\ pass\ benefit\ plan|staff\ tenpins\ pass\ benefits\ plan|staff\ tenpins\ pass\ benefit\ package|staff\ tenpins\ pass\ benefits\ package|staff\ tenpins\ pass\ benefit\ scheme|staff\ tenpins\ pass\ benefits\ scheme|staff\ tenpins\ pass\ benefit\ perk|staff\ tenpins\ pass\ benefits\ perk|employee\ tenpins\ pass\ benefits\ plan|employee\ tenpins\ pass\ benefit\ package|employee\ tenpins\ pass\ benefits\ package|employee\ tenpins\ pass\ benefit\ scheme|employee\ tenpins\ pass\ benefits\ scheme|employee\ tenpins\ pass\ benefit\ perk|employee\ tenpins\ pass\ benefits\ perk|monthly\ tenpins\ pass\ benefit\ scheme|monthly\ tenpins\ pass\ benefits\ scheme|monthly\ tenpins\ pass\ benefit\ perk|monthly\ tenpins\ pass\ benefits\ perk|annual\ tenpins\ pass\ benefits\ program|annual\ tenpins\ pass\ benefits\ plan|annual\ tenpins\ pass\ benefits\ package|annual\ tenpins\ pass\ benefit\ scheme|annual\ tenpins\ pass\ benefits\ scheme|annual\ tenpins\ pass\ benefit\ perk|annual\ tenpins\ pass\ benefits\ perk|generous\ tenpins\ pass\ benefits\ plan|generous\ tenpins\ pass\ benefits\ package|generous\ tenpins\ pass\ benefit\ scheme|generous\ tenpins\ pass\ benefits\ scheme|generous\ tenpins\ pass\ benefit\ perk|generous\ tenpins\ pass\ benefits\ perk|paid\ tenpins\ pass\ benefit\ program|paid\ tenpins\ pass\ benefits\ program|paid\ tenpins\ pass\ benefit\ plan|paid\ tenpins\ pass\ benefits\ plan|paid\ tenpins\ pass\ benefit\ package|paid\ tenpins\ pass\ benefits\ package|paid\ tenpins\ pass\ benefit\ scheme|paid\ tenpins\ pass\ benefits\ scheme|paid\ tenpins\ pass\ benefit\ perk|paid\ tenpins\ pass\ benefits\ perk|includes\ tenpins\ pass\ benefits\ program|includes\ tenpins\ pass\ benefit\ plan|includes\ tenpins\ pass\ benefits\ plan|includes\ tenpins\ pass\ benefit\ package|includes\ tenpins\ pass\ benefits\ package|includes\ tenpins\ pass\ benefit\ scheme|includes\ tenpins\ pass\ benefits\ scheme|includes\ tenpins\ pass\ benefit\ perk|includes\ tenpins\ pass\ benefits\ perk|with\ tenpins\ pass\ benefit\ program|with\ tenpins\ pass\ benefits\ program|with\ tenpins\ pass\ benefit\ plan|with\ tenpins\ pass\ benefits\ plan|with\ tenpins\ pass\ benefit\ package|with\ tenpins\ pass\ benefits\ package|with\ tenpins\ pass\ benefit\ scheme|with\ tenpins\ pass\ benefits\ scheme|with\ tenpins\ pass\ benefit\ perk|with\ tenpins\ pass\ benefits\ perk|tenpins\ pass\ benefit\ for\ fiances|tenpins\ pass\ benefits\ for\ fiances|tenpins\ pass\ benefit\ for\ fiancees|tenpins\ pass\ benefits\ for\ fiancees|tenpins\ pass\ benefit\ for\ roommates|tenpins\ pass\ benefits\ for\ roommates|tenpins\ pass\ benefit\ for\ housemates|tenpins\ pass\ benefits\ for\ housemates|tenpins\ pass\ benefit\ for\ neighbors|tenpins\ pass\ benefits\ for\ neighbors|tenpins\ pass\ benefit\ for\ neighbours|tenpins\ pass\ benefits\ for\ neighbours|tenpins\ pass\ benefit\ for\ guests|tenpins\ pass\ benefits\ for\ guests|tenpins\ pass\ benefit\ for\ visitors|tenpins\ pass\ benefits\ for\ visitors|tenpins\ pass\ benefit\ lounge|tenpins\ pass\ benefits\ lounge|tenpins\ pass\ benefit\ room|tenpins\ pass\ benefits\ room|tenpins\ pass\ benefit\ space|tenpins\ pass\ benefits\ space|tenpins\ pass\ benefit\ area|tenpins\ pass\ benefits\ area|tenpins\ pass\ benefit\ zone|tenpins\ pass\ benefits\ zone|tenpins\ pass\ benefit\ corner|tenpins\ pass\ benefits\ corner|tenpins\ pass\ benefit\ hub|tenpins\ pass\ benefits\ hub|tenpins\ pass\ benefit\ club|tenpins\ pass\ benefits\ club|tenpins\ pass\ benefit\ \$4000|tenpins\ pass\ benefits\ \$4000|tenpins\ pass\ benefit\ worth\ \$4000|tenpins\ pass\ benefits\ worth\ \$4000|tenpins\ pass\ benefit\ up\ to\ \$4000|tenpins\ pass\ benefits\ up\ to\ \$4000|tenpins\ pass\ benefit\ \$725|tenpins\ pass\ benefits\ \$725|tenpins\ pass\ benefit\ \$775|tenpins\ pass\ benefits\ \$775|tenpins\ pass\ benefit\ every\ fortnight|tenpins\ pass\ benefits\ every\ fortnight|tenpins\ pass\ benefit\ fortnightly|tenpins\ pass\ benefits\ fortnightly|tenpins\ pass\ benefit\ biweekly|tenpins\ pass\ benefits\ biweekly|tenpins\ pass\ benefit\ every\ two\ weeks|tenpins\ pass\ benefits\ every\ two\ weeks|tenpins\ pass\ benefit\ every\ two\ months|tenpins\ pass\ benefits\ every\ two\ months|tenpins\ pass\ benefit\~|tenpins\ pass\ benefits\~|tenpins\ pass\ benefit\*|tenpins\ pass\ benefits\*|tenpins\ pass\ benefit\ for\ landlords|tenpins\ pass\ benefits\ for\ landlords|tenpins\ pass\ benefit\ for\ landladies|tenpins\ pass\ benefits\ for\ landladies|tenpins\ pass\ benefit\ for\ tenants|tenpins\ pass\ benefits\ for\ tenants|tenpins\ pass\ benefit\ for\ renters|tenpins\ pass\ benefits\ for\ renters|tenpins\ pass\ benefit\ for\ homeowners|tenpins\ pass\ benefits\ for\ homeowners|tenpins\ pass\ benefit\ for\ residents|tenpins\ pass\ benefits\ for\ residents|tenpins\ pass\ benefit\ for\ occupants|tenpins\ pass\ benefits\ for\ occupants|tenpins\ pass\ benefit\ for\ dwellers|tenpins\ pass\ benefits\ for\ dwellers|tenpins\ pass\ benefit\ for\ lodgers|tenpins\ pass\ benefits\ for\ lodgers|tenpins\ pass\ benefit\ for\ boarders|tenpins\ pass\ benefits\ for\ boarders|tenpins\ pass\ benefit\ arena|tenpins\ pass\ benefits\ arena|tenpins\ pass\ benefit\ stadium|tenpins\ pass\ benefits\ stadium|tenpins\ pass\ benefit\ venue|tenpins\ pass\ benefits\ venue|tenpins\ pass\ benefit\ campus|tenpins\ pass\ benefits\ campus|tenpins\ pass\ benefit\ facility|tenpins\ pass\ benefits\ facility|tenpins\ pass\ benefit\ complex|tenpins\ pass\ benefits\ complex|tenpins\ pass\ benefit\ pavilion|tenpins\ pass\ benefits\ pavilion|tenpins\ pass\ benefit\ terrace|tenpins\ pass\ benefits\ terrace|tenpins\ pass\ benefit\ balcony|tenpins\ pass\ benefits\ balcony|tenpins\ pass\ benefit\ deck|tenpins\ pass\ benefits\ deck|tenpins\ pass\ benefit\ patio|tenpins\ pass\ benefits\ patio|tenpins\ pass\ benefit\ \$4500|tenpins\ pass\ benefits\ \$4500|tenpins\ pass\ benefit\ worth\ \$4500|tenpins\ pass\ benefits\ worth\ \$4500|tenpins\ pass\ benefit\ up\ to\ \$4500|tenpins\ pass\ benefits\ up\ to\ \$4500|tenpins\ pass\ benefit\ \$825|tenpins\ pass\ benefits\ \$825|tenpins\ pass\ benefit\ \$875|tenpins\ pass\ benefits\ \$875|tenpins\ pass\ benefit\ each\ quarter|tenpins\ pass\ benefits\ each\ quarter|tenpins\ pass\ benefit\ per\ quarter|tenpins\ pass\ benefits\ per\ quarter|tenpins\ pass\ benefit\ every\ semester|tenpins\ pass\ benefits\ every\ semester|tenpins\ pass\ benefit\ each\ semester|tenpins\ pass\ benefits\ each\ semester|tenpins\ pass\ benefit\ per\ semester|tenpins\ pass\ benefits\ per\ semester|tenpins\ pass\ benefit\ every\ trimester|tenpins\ pass\ benefits\ every\ trimester|tenpins\ pass\ benefit\^|tenpins\ pass\ benefits\^|tenpins\ pass\ benefit\#|tenpins\ pass\ benefits\#|tenpins\ pass\ benefit@|tenpins\ pass\ benefits@|•tenpins\ pass\ benefit|•tenpins\ pass\ benefits|\*\ tenpins\ pass\ benefit|\*\ tenpins\ pass\ benefits|>\ tenpins\ pass\ benefit|>\ tenpins\ pass\ benefits|—\ tenpins\ pass\ benefit|—\ tenpins\ pass\ benefits|–\ tenpins\ pass\ benefit|–\ tenpins\ pass\ benefits|enjoy\ tenpins\ pass\ benefit|enjoy\ tenpins\ pass\ benefits|enjoy\ tenpins\ pass\ benefit\ program|enjoy\ tenpins\ pass\ benefits\ program|get\ tenpins\ pass\ benefit|get\ tenpins\ pass\ benefits|get\ tenpins\ pass\ benefit\ program|get\ tenpins\ pass\ benefits\ program|receive\ tenpins\ pass\ benefit|receive\ tenpins\ pass\ benefits|receive\ tenpins\ pass\ benefit\ program|receive\ tenpins\ pass\ benefits\ program|offering\ tenpins\ pass\ benefit|offering\ tenpins\ pass\ benefits|offering\ tenpins\ pass\ benefit\ program|offering\ tenpins\ pass\ benefits\ program|providing\ tenpins\ pass\ benefit|providing\ tenpins\ pass\ benefits|providing\ tenpins\ pass\ benefit\ program|providing\ tenpins\ pass\ benefits\ program|featuring\ tenpins\ pass\ benefit|featuring\ tenpins\ pass\ benefits|featuring\ tenpins\ pass\ benefit\ program|featuring\ tenpins\ pass\ benefits\ program|tenpins\ pass\ benefit\ \&\ rewards|tenpins\ pass\ benefits\ \&\ rewards|tenpins\ pass\ benefit\ \+\ rewards|tenpins\ pass\ benefits\ \+\ rewards|tenpins\ pass\ benefit\ \&\ savings|tenpins\ pass\ benefits\ \&\ savings|tenpins\ pass\ benefit\ \+\ savings|tenpins\ pass\ benefits\ \+\ savings|tenpins\ pass\ benefit\ \&\ discounts|tenpins\ pass\ benefits\ \&\ discounts|tenpins\ pass\ benefit\ \+\ discounts|tenpins\ pass\ benefits\ \+\ discounts|‹tenpins\ pass\ benefit›|‹tenpins\ pass\ benefits›|„tenpins\ pass\ benefit“|„tenpins\ pass\ benefits“|〈tenpins\ pass\ benefit〉|〈tenpins\ pass\ benefits〉|​tenpins\ pass\ benefit|​tenpins\ pass\ benefits|tenpins\ pass\ benefit​|tenpins\ pass\ benefits​|⁠tenpins\ pass\ benefit|⁠tenpins\ pass\ benefits|tenpins\ pass\ benefit⁠|tenpins\ pass\ benefits⁠|﻿tenpins\ pass\ benefit|﻿tenpins\ pass\ benefits|tenpins\ pass\ benefit﻿|tenpins\ pass\ benefits﻿|great\ tenpins\ pass\ benefit|great\ tenpins\ pass\ benefits|great\ tenpins\ pass\ benefit\ program|discounted\ tenpins\ pass\ benefit|discounted\ tenpins\ pass\ benefits|discounted\ tenpins\ pass\ benefit\ program|employer\-paid\ tenpins\ pass\ benefit|employer\-paid\ tenpins\ pass\ benefits|employer\-paid\ tenpins\ pass\ benefit\ program|company\-paid\ tenpins\ pass\ benefit|company\-paid\ tenpins\ pass\ benefits|company\-paid\ tenpins\ pass\ benefit\ program|exclusive\ tenpins\ pass\ benefit|exclusive\ tenpins\ pass\ benefits|exclusive\ tenpins\ pass\ benefit\ program|premium\ tenpins\ pass\ benefit|premium\ tenpins\ pass\ benefits|premium\ tenpins\ pass\ benefit\ program|tenpins\ pass\ benefit\ after\ probation|tenpins\ pass\ benefits\ after\ probation|tenpins\ pass\ benefit\ for\ part\-time\ employees|tenpins\ pass\ benefits\ for\ part\-time\ employees|tenpins\ pass\ benefit\ for\ full\-time\ employees|tenpins\ pass\ benefits\ for\ full\-time\ employees|tenpins\ pass\ benefit\?\?|tenpins\ pass\ benefits\?\?|tenpins\ pass\ benefits!\?|tenpins\ pass\ benefit\ for\ customers|tenpins\ pass\ benefits\ for\ customers|tenpins\ pass\ benefit\ for\ clients|tenpins\ pass\ benefits\ for\ clients|tenpins\ pass\ benefits\ for\ members|tenpins\ pass\ benefit\ for\ subscribers|tenpins\ pass\ benefits\ for\ subscribers|tenpins\ pass\ benefit\ for\ patrons|tenpins\ pass\ benefits\ for\ patrons|tenpins\ pass\ benefit\ for\ shoppers|tenpins\ pass\ benefits\ for\ shoppers|tenpins\ pass\ benefit\ for\ buyers|tenpins\ pass\ benefits\ for\ buyers|tenpins\ pass\ benefit\ for\ users|tenpins\ pass\ benefits\ for\ users|tenpins\ pass\ benefit\ studio|tenpins\ pass\ benefits\ studio|tenpins\ pass\ benefit\ gymnasium|tenpins\ pass\ benefits\ gymnasium|tenpins\ pass\ benefit\ courtyard|tenpins\ pass\ benefits\ courtyard|tenpins\ pass\ benefit\ garden|tenpins\ pass\ benefits\ garden|tenpins\ pass\ benefit\ rooftop|tenpins\ pass\ benefits\ rooftop|tenpins\ pass\ benefit\ clubhouse|tenpins\ pass\ benefits\ clubhouse|tenpins\ pass\ benefit\ lodge|tenpins\ pass\ benefits\ lodge|tenpins\ pass\ benefit\ resort|tenpins\ pass\ benefits\ resort|tenpins\ pass\ benefit\ \$5000|tenpins\ pass\ benefits\ \$5000|tenpins\ pass\ benefit\ worth\ \$5000|tenpins\ pass\ benefits\ worth\ \$5000|tenpins\ pass\ benefit\ up\ to\ \$5000|tenpins\ pass\ benefits\ up\ to\ \$5000|tenpins\ pass\ benefit\ \$925|tenpins\ pass\ benefits\ \$925|tenpins\ pass\ benefit\ \$975|tenpins\ pass\ benefits\ \$975|tenpins\ pass\ benefit\ per\ annum|tenpins\ pass\ benefits\ per\ annum|tenpins\ pass\ benefit\ each\ trimester|tenpins\ pass\ benefits\ each\ trimester|tenpins\ pass\ benefit\ per\ trimester|tenpins\ pass\ benefits\ per\ trimester|tenpins\ pass\ benefit\ every\ academic\ year|tenpins\ pass\ benefits\ every\ academic\ year|tenpins\ pass\ benefit\ each\ academic\ year|tenpins\ pass\ benefits\ each\ academic\ year|claim\ tenpins\ pass\ benefit|claim\ tenpins\ pass\ benefits|redeem\ tenpins\ pass\ benefit|redeem\ tenpins\ pass\ benefits|unlock\ tenpins\ pass\ benefit|unlock\ tenpins\ pass\ benefits|access\ tenpins\ pass\ benefit|access\ tenpins\ pass\ benefits|explore\ tenpins\ pass\ benefit|explore\ tenpins\ pass\ benefits|discover\ tenpins\ pass\ benefit|discover\ tenpins\ pass\ benefits|tenpins\ pass\ benefit\ \&\ bonuses|tenpins\ pass\ benefits\ \&\ bonuses|tenpins\ pass\ benefit\ \+\ bonuses|tenpins\ pass\ benefits\ \+\ bonuses|tenpins\ pass\ benefit\ \&\ offers|tenpins\ pass\ benefits\ \&\ offers|tenpins\ pass\ benefit\ \+\ offers|tenpins\ pass\ benefits\ \+\ offers|tenpins\ pass\ benefit\ \&\ deals|tenpins\ pass\ benefits\ \&\ deals|tenpins\ pass\ benefit\ \+\ deals|tenpins\ pass\ benefits\ \+\ deals|《tenpins\ pass\ benefit》|《tenpins\ pass\ benefits》|「tenpins\ pass\ benefit」|「tenpins\ pass\ benefits」|【tenpins\ pass\ benefit】|【tenpins\ pass\ benefits】|tenpins\ pass\ benefit%|tenpins\ pass\ benefits%|amazing\ tenpins\ pass\ benefit|amazing\ tenpins\ pass\ benefits|amazing\ tenpins\ pass\ benefit\ program|wonderful\ tenpins\ pass\ benefit|wonderful\ tenpins\ pass\ benefits|wonderful\ tenpins\ pass\ benefit\ program|outstanding\ tenpins\ pass\ benefit|outstanding\ tenpins\ pass\ benefits|outstanding\ tenpins\ pass\ benefit\ program|exceptional\ tenpins\ pass\ benefit|exceptional\ tenpins\ pass\ benefits|exceptional\ tenpins\ pass\ benefit\ program|special\ tenpins\ pass\ benefit|special\ tenpins\ pass\ benefits|special\ tenpins\ pass\ benefit\ program|unique\ tenpins\ pass\ benefit|unique\ tenpins\ pass\ benefits|unique\ tenpins\ pass\ benefit\ program|\$200\ tenpins\ pass\ benefit|\$200\ tenpins\ pass\ benefits|\$500\ tenpins\ pass\ benefit|\$500\ tenpins\ pass\ benefits|tenpins\ pass\ benefit\ up\ to\ \$500|tenpins\ pass\ benefits\ up\ to\ \$500|tenpins\ pass\ benefit\ on\ fridays|tenpins\ pass\ benefits\ on\ fridays|tenpins\ pass\ benefit\ on\ weekends|tenpins\ pass\ benefits\ on\ weekends|tenpins\ pass\ benefit\ every\ friday|tenpins\ pass\ benefit\ each\ friday|tenpins\ pass\ benefit\ for\ athletes|tenpins\ pass\ benefits\ for\ athletes|tenpins\ pass\ benefit\ for\ players|tenpins\ pass\ benefits\ for\ players|tenpins\ pass\ benefit\ for\ coaches|tenpins\ pass\ benefits\ for\ coaches|tenpins\ pass\ benefit\ for\ referees|tenpins\ pass\ benefits\ for\ referees|tenpins\ pass\ benefit\ for\ spectators|tenpins\ pass\ benefits\ for\ spectators|tenpins\ pass\ benefit\ for\ fans|tenpins\ pass\ benefits\ for\ fans|tenpins\ pass\ benefit\ for\ supporters|tenpins\ pass\ benefits\ for\ supporters|tenpins\ pass\ benefit\ field|tenpins\ pass\ benefits\ field|tenpins\ pass\ benefit\ court|tenpins\ pass\ benefits\ court|tenpins\ pass\ benefit\ pitch|tenpins\ pass\ benefits\ pitch|tenpins\ pass\ benefit\ rink|tenpins\ pass\ benefits\ rink|tenpins\ pass\ benefit\ pool|tenpins\ pass\ benefits\ pool|tenpins\ pass\ benefit\ track|tenpins\ pass\ benefits\ track|tenpins\ pass\ benefit\ trail|tenpins\ pass\ benefits\ trail|tenpins\ pass\ benefit\ beach|tenpins\ pass\ benefits\ beach|tenpins\ pass\ benefit\ \$5500|tenpins\ pass\ benefits\ \$5500|tenpins\ pass\ benefit\ worth\ \$5500|tenpins\ pass\ benefits\ worth\ \$5500|tenpins\ pass\ benefit\ up\ to\ \$5500|tenpins\ pass\ benefits\ up\ to\ \$5500|tenpins\ pass\ benefit\ \$1025|tenpins\ pass\ benefits\ \$1025|tenpins\ pass\ benefit\ \$1075|tenpins\ pass\ benefits\ \$1075|tenpins\ pass\ benefit\ each\ season|tenpins\ pass\ benefits\ each\ season|tenpins\ pass\ benefit\ per\ season|tenpins\ pass\ benefits\ per\ season|tenpins\ pass\ benefit\ every\ term|tenpins\ pass\ benefits\ every\ term|tenpins\ pass\ benefit\ each\ term|tenpins\ pass\ benefits\ each\ term|tenpins\ pass\ benefit\ per\ term|tenpins\ pass\ benefits\ per\ term|join\ tenpins\ pass\ benefit|join\ tenpins\ pass\ benefits|try\ tenpins\ pass\ benefit|try\ tenpins\ pass\ benefits|book\ tenpins\ pass\ benefit|book\ tenpins\ pass\ benefits|reserve\ tenpins\ pass\ benefit|reserve\ tenpins\ pass\ benefits|schedule\ tenpins\ pass\ benefit|schedule\ tenpins\ pass\ benefits|attend\ tenpins\ pass\ benefit|attend\ tenpins\ pass\ benefits|tenpins\ pass\ benefit\ \&\ prizes|tenpins\ pass\ benefits\ \&\ prizes|tenpins\ pass\ benefit\ \+\ prizes|tenpins\ pass\ benefits\ \+\ prizes|tenpins\ pass\ benefit\ \&\ gifts|tenpins\ pass\ benefits\ \&\ gifts|tenpins\ pass\ benefit\ \+\ gifts|tenpins\ pass\ benefits\ \+\ gifts|tenpins\ pass\ benefit\ \&\ treats|tenpins\ pass\ benefits\ \&\ treats|tenpins\ pass\ benefit\ \+\ treats|tenpins\ pass\ benefits\ \+\ treats|〔tenpins\ pass\ benefit〕|〔tenpins\ pass\ benefits〕|『tenpins\ pass\ benefit』|『tenpins\ pass\ benefits』|tenpins\ pass\ benefit_|tenpins\ pass\ benefits_|tenpins\ pass\ benefit>|tenpins\ pass\ benefits>|our\ weekly\ tenpins\ pass\ benefit|our\ weekly\ tenpins\ pass\ benefits|our\ monthly\ tenpins\ pass\ benefit|our\ monthly\ tenpins\ pass\ benefits|tenpins\ pass\ benefits\ of\ \$75|weekly\ tenpins\ pass\ benefits\ package|tenpins\ pass\ benefit\ for\ casual\ staff|tenpins\ pass\ benefits\ for\ casual\ staff|tenpins\ pass\ benefit\ for\ agency\ staff|tenpins\ pass\ benefits\ for\ agency\ staff|tenpins\ pass\ benefit\ for\ associates|tenpins\ pass\ benefits\ for\ associates|tenpins\ pass\ benefit\ for\ consultants|tenpins\ pass\ benefits\ for\ consultants|tenpins\ pass\ benefit\ for\ bar\ staff|tenpins\ pass\ benefits\ for\ bar\ staff|tenpins\ pass\ benefit\ for\ leadership|tenpins\ pass\ benefits\ for\ leadership|tenpins\ pass\ benefit\ for\ supervisors|tenpins\ pass\ benefits\ for\ supervisors|tenpins\ pass\ benefit\ of\ 200\ dollars|tenpins\ pass\ benefits\ of\ 200\ dollars|tenpins\ pass\ benefit\ for\ employees\ only|tenpins\ pass\ benefits\ for\ employees\ only|tenpins\ pass\ benefit\ up\ to\ \$50|tenpins\ pass\ benefits\ up\ to\ \$50|tenpins\ pass\ benefit\ \$50|tenpins\ pass\ benefits\ \$50|tenpins\ pass\ benefit\ \-\ free|tenpins\ pass\ benefits\ \-\ free|tenpins\ pass\ benefit\ starting\ now|tenpins\ pass\ benefits\ starting\ now|unlimited\ tenpins\ pass\ benefit|unlimited\ tenpins\ pass\ benefits|unlimited\ tenpins\ pass\ benefit\ program|full\ tenpins\ pass\ benefit|full\ tenpins\ pass\ benefits|full\ tenpins\ pass\ benefit\ program|comprehensive\ tenpins\ pass\ benefit|comprehensive\ tenpins\ pass\ benefits|comprehensive\ tenpins\ pass\ benefit\ program|onsite\ tenpins\ pass\ benefit|onsite\ tenpins\ pass\ benefits|onsite\ tenpins\ pass\ benefit\ program|on\-site\ tenpins\ pass\ benefit|on\-site\ tenpins\ pass\ benefits|on\-site\ tenpins\ pass\ benefit\ program|tenpins\ pass\ benefit\ programme|tenpins\ pass\ benefits\ programme|tenpins\ pass\ benefit\ programmes|tenpins\ pass\ benefit\ \(annual\)|tenpins\ pass\ benefits\ \(annual\)|tenpins\ pass\ benefit\ covered|tenpins\ pass\ benefits\ covered|tenpins\ pass\ benefit\ upon\ joining|tenpins\ pass\ benefits\ upon\ joining|tenpins\ pass\ benefit\ on\ joining|tenpins\ pass\ benefit\ when\ you\ join|tenpins\ pass\ benefit\ program:|tenpins\ pass\ benefit\ program\?|tenpins\ pass\ benefits\ program:|\*\*tenpins\ pass\ benefit\ program\*\*|\*tenpins\ pass\ benefit\ program\*|tenpins\ pass\ benefit\ deals|tenpins\ pass\ benefit\ offers|tenpins\ pass\ benefits\ deals|tenpins\ pass\ benefits\ offers|tenpins\ pass\ benefit\ included\?|tenpins\ pass\ benefits\ included\?|tenpins\ passes\ benefit|tenpins\ passes\ benefits|tenpins\ pass\ benefit\ guaranteed|tenpins\ pass\ benefits\ guaranteed|tenpins\ pass\ benefit\ on\ us|tenpins\ pass\ benefits\ on\ us|tenpins\ pass\ benefit\ too|tenpins\ pass\ benefits\ too|tenpins\ pass\ benefit\ in\ pay|tenpins\ pass\ benefits\ in\ pay|tenpins\ pass\ benefit\ \(level\ 2\)|tenpins\ pass\ benefits\ \(level\ 2\)|tenpins\ pass\ benefit\ level\ 2|tenpins\ pass\ benefits\ level\ 2|tenpins\ pass\ benefit\ \(level\ 3\)|tenpins\ pass\ benefit\ level\ 3|tenpins\ pass\ benefit\ \(optional\)|tenpins\ pass\ benefits\ \(optional\)|tenpins\ pass\ benefit\ \(voluntary\)|tenpins\ pass\ benefits\ \(voluntary\)|tenpins\ pass\ benefit\ \(elective\)|tenpins\ pass\ benefits\ \(elective\)|tenpins\ pass\ benefit\ \(extra\)|tenpins\ pass\ benefits\ \(extra\)|tenpins\ pass\ benefit\ \(bonus\)|tenpins\ pass\ benefits\ \(bonus\)|tenpins\ pass\ benefit\ \(additional\)|tenpins\ pass\ benefits\ \(additional\)|tenpins\ pass\ benefit\ \(available\)|tenpins\ pass\ benefits\ \(available\)|tenpins\ pass\ benefit\ \(offered\)|tenpins\ pass\ benefits\ \(offered\)|tenpins\ pass\ benefit\ \(provided\)|tenpins\ pass\ benefits\ \(provided\)|tenpins\ pass\ benefit\ \(complimentary\)|tenpins\ pass\ benefits\ \(complimentary\)|tenpins\ pass\ benefit\ \(free\ of\ charge\)|tenpins\ pass\ benefits\ \(free\ of\ charge\)|tenpins\ pass\ benefit\ \(at\ no\ cost\)|tenpins\ pass\ benefits\ \(at\ no\ cost\)|tenpins\ pass\ benefit\ \(where\ applicable\)|tenpins\ pass\ benefits\ \(where\ applicable\)|tenpins\ pass\ benefit\ \(subject\ to\ availability\)|tenpins\ pass\ benefits\ \(subject\ to\ availability\)|tenpins\ pass\ benefit\ \(terms\ apply\)|tenpins\ pass\ benefits\ \(terms\ apply\)|tenpins\ pass\ benefit\ optional|tenpins\ pass\ benefits\ optional|optional\ tenpins\ pass\ benefit|optional\ tenpins\ pass\ benefits|tenpins\ pass\ optional\ benefit|tenpins\ pass\ optional\ benefits|tenpins\ pass\ benefit\ as\ an\ extra|tenpins\ pass\ benefits\ as\ an\ extra|tenpins\ pass\ benefit\ as\ a\ bonus|tenpins\ pass\ benefits\ as\ a\ bonus|tenpins\ pass\ benefit\ where\ applicable|tenpins\ pass\ benefits\ where\ applicable|tenpins\ pass\ benefit\ subject\ to\ availability|tenpins\ pass\ benefits\ subject\ to\ availability|tenpins\ pass\ benefit\ terms\ apply|tenpins\ pass\ benefits\ terms\ apply|tenpins\ pass\ benefit\ at\ no\ extra\ cost|tenpins\ pass\ benefits\ at\ no\ extra\ cost|tenpins\ pass\ benefit\ free\ of\ charge|tenpins\ pass\ benefits\ free\ of\ charge|tenpins\ pass\ benefit\ at\ no\ charge|tenpins\ pass\ benefits\ at\ no\ charge|tenpins\ pass\ benefit\ as\ part\ of\ compensation|tenpins\ pass\ benefits\ as\ part\ of\ compensation|tenpins\ pass\ benefit\ available\ now|tenpins\ pass\ benefits\ available\ now|tenpins\ pass\ benefit\ to\ employees|tenpins\ pass\ benefits\ to\ employees|tenpins\ pass\ benefit\ offering|tenpins\ pass\ benefits\ offering|tenpins\ pass\ benefit\ as\ well|tenpins\ pass\ benefits\ as\ well|tenpins\ pass\ benefit\ daily|tenpins\ pass\ benefits\ daily|tenpins\ pass\ benefit\ at\ work|tenpins\ pass\ benefits\ at\ work|tenpins\ pass\ benefit\ on\ site|tenpins\ pass\ benefits\ on\ site|tenpins\ pass\ benefit\ program\ at\ work|tenpins\ pass\ benefit\ program\ on\ site|tenpins\ pass\ benefit—included|tenpins\ pass\ benefits—included|tenpins\ pass\ benefit\ \&\ program|tenpins\ pass\ benefits\ \&\ program|tenpins\ pass\ benefit\ \(no\ cost\)|tenpins\ pass\ benefits\ \(no\ cost\)|tenpins\ pass\ benefit\ for\ the\ season|tenpins\ pass\ benefits\ for\ the\ season|tenpins\ pass\ benefit\ annual|tenpins\ pass\ benefits\ annual|eligible\ for\ tenpins\ pass\ benefit|eligible\ for\ tenpins\ pass\ benefits|tenpins\ pass\ benefit\ eligible|tenpins\ pass\ benefits\ eligible|free\ tenpins\ pass\ benefit\ \(optional\)|free\ tenpins\ pass\ benefits\ \(optional\)|tenpins\ pass\ benefit\ \(perk\)|tenpins\ pass\ benefits\ \(perk\)|tenpins\ pass\ benefit\ \(yearly\)|tenpins\ pass\ benefits\ \(yearly\)|tenpins\ pass\ benefit\ \(seasonal\)|tenpins\ pass\ benefits\ \(seasonal\)|tenpins\ pass\ benefit\ \(unlimited\)|tenpins\ pass\ benefits\ \(unlimited\)|tenpins\ pass\ benefit\ \(for\ all\)|tenpins\ pass\ benefits\ \(for\ all\)|tenpins\ pass\ benefit\ \(season\)|tenpins\ pass\ benefits\ \(season\)|tenpins\ pass\ benefit\ for\ cousin|tenpins\ pass\ benefits\ for\ cousin|tenpins\ pass\ benefit\ for\ son|tenpins\ pass\ benefits\ for\ son|tenpins\ pass\ benefit\ for\ daughter|tenpins\ pass\ benefits\ for\ daughter|tenpins\ pass\ benefit\ for\ brother|tenpins\ pass\ benefits\ for\ brother|tenpins\ pass\ benefit\ for\ sister|tenpins\ pass\ benefits\ for\ sister|tenpins\ pass\ benefit\ for\ husband|tenpins\ pass\ benefits\ for\ husband|tenpins\ pass\ benefit\ for\ wife|tenpins\ pass\ benefits\ for\ wife|tenpins\ pass\ benefit\ for\ niece|tenpins\ pass\ benefits\ for\ niece|tenpins\ pass\ benefit\ for\ nephew|tenpins\ pass\ benefits\ for\ nephew|tenpins\ pass\ benefit\ for\ uncle|tenpins\ pass\ benefits\ for\ uncle|tenpins\ pass\ benefit\ for\ aunt|tenpins\ pass\ benefits\ for\ aunt|tenpins\ pass\ benefit\ for\ grandchild|tenpins\ pass\ benefits\ for\ grandchild|tenpins\ pass\ benefit\ for\ sibling|tenpins\ pass\ benefits\ for\ sibling|tenpins\ pass\ benefit\ for\ parent|tenpins\ pass\ benefits\ for\ parent|tenpins\ pass\ benefit\ for\ mother|tenpins\ pass\ benefits\ for\ mother|tenpins\ pass\ benefit\ for\ father|tenpins\ pass\ benefits\ for\ father|tenpins\ pass\ benefit\ for\ child|tenpins\ pass\ benefits\ for\ child|tenpins\ pass\ benefit\ for\ spouse|tenpins\ pass\ benefits\ for\ spouse|tenpins\ pass\ benefit\ for\ partner|tenpins\ pass\ benefits\ for\ partner|tenpins\ pass\ benefit\ for\ dependent|tenpins\ pass\ benefits\ for\ dependent|tenpins\ pass\ benefit\ for\ retiree|tenpins\ pass\ benefits\ for\ retiree|tenpins\ pass\ benefit\ for\ veteran|tenpins\ pass\ benefits\ for\ veteran|tenpins\ pass\ benefit\ for\ senior|tenpins\ pass\ benefits\ for\ senior|tenpins\ pass\ benefit\ for\ grandparent|tenpins\ pass\ benefits\ for\ grandparent|tenpins\ pass\ benefit\ for\ toddler|tenpins\ pass\ benefits\ for\ toddler|tenpins\ pass\ benefit\ for\ infant|tenpins\ pass\ benefits\ for\ infant|tenpins\ pass\ benefit\ for\ baby|tenpins\ pass\ benefits\ for\ baby|tenpins\ pass\ benefit\ for\ teen|tenpins\ pass\ benefits\ for\ teen|tenpins\ pass\ benefit\ for\ teenager|tenpins\ pass\ benefits\ for\ teenager|tenpins\ pass\ benefit\ for\ adult|tenpins\ pass\ benefits\ for\ adult|tenpins\ pass\ benefit\ for\ woman|tenpins\ pass\ benefits\ for\ woman|tenpins\ pass\ benefit\ for\ man|tenpins\ pass\ benefits\ for\ man|tenpins\ pass\ benefit\ for\ girl|tenpins\ pass\ benefits\ for\ girl|tenpins\ pass\ benefit\ for\ boy|tenpins\ pass\ benefits\ for\ boy|tenpins\ pass\ benefit\ for\ your\ family|tenpins\ pass\ benefits\ for\ your\ family|tenpins\ pass\ benefit\ for\ family|tenpins\ pass\ benefits\ for\ family|tenpins\ pass\ benefit\ for\ your\ friends|tenpins\ pass\ benefits\ for\ your\ friends|tenpins\ pass\ benefit\ program\ included|tenpins\ pass\ benefits\ program\ included|tenpins\ pass\ benefit\ package\ included|tenpins\ pass\ benefits\ package\ included|tenpins\ pass\ benefit\ plan\ included|tenpins\ pass\ benefits\ plan\ included|tenpins\ pass\ benefit\ for\ coworkers|tenpins\ pass\ benefits\ for\ coworkers|tenpins\ pass\ benefit\ for\ co\-workers|tenpins\ pass\ benefits\ for\ co\-workers|tenpins\ pass\ benefit\ for\ coworker|tenpins\ pass\ benefits\ for\ coworker|tenpins\ pass\ benefit\ tomorrow|tenpins\ pass\ benefits\ tomorrow|tenpins\ pass\ benefit\ forever|tenpins\ pass\ benefits\ forever|tenpins\ pass\ benefit\ plus|tenpins\ pass\ benefits\ plus|tenpins\ pass\ benefit\ tonight|tenpins\ pass\ benefits\ tonight|tenpins\ pass\ benefit\ always|tenpins\ pass\ benefits\ always|tenpins\ pass\ benefit\ gym|tenpins\ pass\ benefits\ gym|tenpins\ pass\ benefit\ \(gym\)|tenpins\ pass\ benefits\ \(gym\)|tenpins\ pass\ benefit\ for\ friend|tenpins\ pass\ benefits\ for\ friend|tenpins\ pass\ benefit\ for\ friends|tenpins\ pass\ benefits\ for\ friends|tenpins\ pass\ benefit\ for\ grandma|tenpins\ pass\ benefits\ for\ grandma|tenpins\ pass\ benefit\ for\ grandpa|tenpins\ pass\ benefits\ for\ grandpa|tenpins\ pass\ benefit\ for\ roommate|tenpins\ pass\ benefits\ for\ roommate|tenpins\ pass\ benefit\ for\ boyfriend|tenpins\ pass\ benefits\ for\ boyfriend|tenpins\ pass\ benefit\ for\ girlfriend|tenpins\ pass\ benefits\ for\ girlfriend|tenpins\ pass\ benefit\ of\ \$650|tenpins\ pass\ benefits\ of\ \$650|tenpins\ pass\ benefit\ worth\ \$650|tenpins\ pass\ benefits\ worth\ \$650|tenpins\ pass\ benefit\ up\ to\ \$650|tenpins\ pass\ benefits\ up\ to\ \$650|tenpins\ pass\ benefit\ \$650|tenpins\ pass\ benefits\ \$650|tenpins\ pass\ benefit\ of\ \$750|tenpins\ pass\ benefits\ of\ \$750|tenpins\ pass\ benefit\ worth\ \$750|tenpins\ pass\ benefits\ worth\ \$750|tenpins\ pass\ benefit\ up\ to\ \$750|tenpins\ pass\ benefits\ up\ to\ \$750|tenpins\ pass\ benefit\ \$750|tenpins\ pass\ benefits\ \$750|tenpins\ pass\ benefit\ of\ \$850|tenpins\ pass\ benefits\ of\ \$850|tenpins\ pass\ benefit\ worth\ \$850|tenpins\ pass\ benefits\ worth\ \$850|tenpins\ pass\ benefit\ up\ to\ \$850|tenpins\ pass\ benefits\ up\ to\ \$850|tenpins\ pass\ benefit\ \$850|tenpins\ pass\ benefits\ \$850|tenpins\ pass\ benefit\ \(pool\)|tenpins\ pass\ benefits\ \(pool\)|tenpins\ pass\ benefit\ \(court\)|tenpins\ pass\ benefits\ \(court\)|tenpins\ pass\ benefit\ \(field\)|tenpins\ pass\ benefits\ \(field\)|tenpins\ pass\ benefit\ \(track\)|tenpins\ pass\ benefits\ \(track\)|tenpins\ pass\ benefit\ \(rink\)|tenpins\ pass\ benefits\ \(rink\)|tenpins\ pass\ benefit\ \(studio\)|tenpins\ pass\ benefits\ \(studio\)|tenpins\ pass\ benefit"|tenpins\ pass\ benefits"|tenpins\ pass\ benefit'|tenpins\ pass\ benefits'|tenpins\ pass\ benefit\]|tenpins\ pass\ benefits\]|tenpins\ pass\ benefit\}|tenpins\ pass\ benefits\}|tenpins\ pass\ benefit”|tenpins\ pass\ benefits”|tenpins\ pass\ benefit’|tenpins\ pass\ benefits’|tenpins\ pass\ benefit»|tenpins\ pass\ benefits»|employer\ tenpins\ pass\ benefit|employer\ tenpins\ pass\ benefits|tenpins\ pass\ benefit\ paid|tenpins\ pass\ benefits\ paid|tenpins\ pass\ benefit\ quarterly|tenpins\ pass\ benefits\ quarterly|tenpins\ pass\ benefit\ 2x\ a\ month|tenpins\ pass\ benefits\ 2x\ a\ month|tenpins\ pass\ benefit\ 2x\ per\ month|tenpins\ pass\ benefits\ 2x\ per\ month|tenpins\ pass\ benefit\ 2x\ monthly|tenpins\ pass\ benefits\ 2x\ monthly|\-\ tenpins\ pass\ benefit|\-\ tenpins\ pass\ benefits|•\ tenpins\ pass\ benefit|•\ tenpins\ pass\ benefits|·\ tenpins\ pass\ benefit|·\ tenpins\ pass\ benefits|tenpins\ pass\ benefit\ —|tenpins\ pass\ benefits\ —|tenpins\ pass\ benefit\ •|tenpins\ pass\ benefits\ •|tenpins\ pass\ benefit\ \(sauna\)|tenpins\ pass\ benefits\ \(sauna\)|tenpins\ pass\ benefit\ \(spa\)|tenpins\ pass\ benefits\ \(spa\)|tenpins\ pass\ benefit\ sauna|tenpins\ pass\ benefits\ sauna|tenpins\ pass\ benefit\ spa|tenpins\ pass\ benefits\ spa|tenpins\ pass\ benefit\ for\ pets|tenpins\ pass\ benefits\ for\ pets|tenpins\ pass\ benefit\ for\ pet|tenpins\ pass\ benefits\ for\ pet|tenpins\ pass\ benefit\ plus\ perks|tenpins\ pass\ benefits\ plus\ perks|tenpins\ pass\ benefit\ plus\ benefits|tenpins\ pass\ benefits\ plus\ benefits|tenpins\ pass\ benefit\ plus\ extras|tenpins\ pass\ benefits\ plus\ extras|tenpins\ pass\ benefit\ plus\ rewards|tenpins\ pass\ benefits\ plus\ rewards|tenpins\ pass\ benefit\ plus\ bonuses|tenpins\ pass\ benefits\ plus\ bonuses|tenpins\ pass\ benefit\ of\ \$450|tenpins\ pass\ benefits\ of\ \$450|tenpins\ pass\ benefit\ worth\ \$450|tenpins\ pass\ benefits\ worth\ \$450|tenpins\ pass\ benefit\ up\ to\ \$450|tenpins\ pass\ benefits\ up\ to\ \$450|tenpins\ pass\ benefit\ \$450|tenpins\ pass\ benefits\ \$450|tenpins\ pass\ benefit\ of\ \$550|tenpins\ pass\ benefits\ of\ \$550|tenpins\ pass\ benefit\ worth\ \$550|tenpins\ pass\ benefits\ worth\ \$550|tenpins\ pass\ benefit\ up\ to\ \$550|tenpins\ pass\ benefits\ up\ to\ \$550|tenpins\ pass\ benefit\ \$550|tenpins\ pass\ benefits\ \$550|tenpins\ pass\ benefit\ of\ \$350|tenpins\ pass\ benefits\ of\ \$350|tenpins\ pass\ benefit\ worth\ \$350|tenpins\ pass\ benefits\ worth\ \$350|tenpins\ pass\ benefit\ up\ to\ \$350|tenpins\ pass\ benefits\ up\ to\ \$350|tenpins\ pass\ benefit\ \$350|tenpins\ pass\ benefits\ \$350|\$350\ tenpins\ pass\ benefit|\$350\ tenpins\ pass\ benefits|up\ to\ \$350\ tenpins\ pass\ benefit|up\ to\ \$350\ tenpins\ pass\ benefits|tenpins\ pass\ benefit\ of\ \$1050|tenpins\ pass\ benefits\ of\ \$1050|tenpins\ pass\ benefit\ worth\ \$1050|tenpins\ pass\ benefits\ worth\ \$1050|tenpins\ pass\ benefit\ up\ to\ \$1050|tenpins\ pass\ benefits\ up\ to\ \$1050|tenpins\ pass\ benefit\ \$1050|tenpins\ pass\ benefits\ \$1050|\$1050\ tenpins\ pass\ benefit|\$1050\ tenpins\ pass\ benefits|up\ to\ \$1050\ tenpins\ pass\ benefit|up\ to\ \$1050\ tenpins\ pass\ benefits|tenpins\ pass\ benefit\ for\ dogs|tenpins\ pass\ benefits\ for\ dogs|tenpins\ pass\ benefit\ for\ cats|tenpins\ pass\ benefits\ for\ cats|tenpins\ pass\ benefit\ for\ pet\ owners|tenpins\ pass\ benefits\ for\ pet\ owners|tenpins\ pass\ benefit\ \(dogs\)|tenpins\ pass\ benefits\ \(dogs\)|tenpins\ pass\ benefit\ \(cats\)|tenpins\ pass\ benefits\ \(cats\)|tenpins\ pass\ benefit\ 3x\ a\ month|tenpins\ pass\ benefits\ 3x\ a\ month|tenpins\ pass\ benefit\ 3x\ per\ month|tenpins\ pass\ benefits\ 3x\ per\ month|tenpins\ pass\ benefit\ 3x\ monthly|tenpins\ pass\ benefits\ 3x\ monthly|tenpins\ pass\ benefit\ twice\ per\ month|tenpins\ pass\ benefits\ twice\ per\ month|tenpins\ pass\ benefit\ once\ per\ month|tenpins\ pass\ benefits\ once\ per\ month|tenpins\ pass\ benefit\ for\ teams|tenpins\ pass\ benefits\ for\ teams|tenpins\ pass\ benefit\ for\ the\ teams|tenpins\ pass\ benefits\ for\ the\ teams|tenpins\ pass\ benefit\ payment|tenpins\ pass\ benefits\ payment|tenpins\ pass\ benefit\ payments|tenpins\ pass\ benefits\ payments|tenpins\ pass\ benefit\ contribution|tenpins\ pass\ benefits\ contribution|tenpins\ pass\ benefit\ contributions|tenpins\ pass\ benefits\ contributions|tenpins\ pass\ benefit\ program\ \$400|tenpins\ pass\ benefits\ program\ \$400|tenpins\ pass\ benefit\ package\ \$400|tenpins\ pass\ benefits\ package\ \$400|tenpins\ pass\ benefit\ plan\ \$400|tenpins\ pass\ benefits\ plan\ \$400|tenpins\ pass\ benefit\ program\ worth\ \$400|tenpins\ pass\ benefits\ program\ worth\ \$400|tenpins\ pass\ benefit\ package\ worth\ \$400|tenpins\ pass\ benefits\ package\ worth\ \$400|free\ tenpins\ pass\ benefit\ \$400|free\ tenpins\ pass\ benefits\ \$400|tenpins\ pass\ benefit\ for\ staff\?|tenpins\ pass\ benefits\ for\ staff\?|tenpins\ pass\ benefit\ for\ employees\?|tenpins\ pass\ benefits\ for\ employees\?|tenpins\ pass\ benefit\ for\ staff:|tenpins\ pass\ benefits\ for\ staff:|tenpins\ pass\ benefit\ for\ employees:|tenpins\ pass\ benefits\ for\ employees:|tenpins\ pass\ benefit\ for\ team\?|tenpins\ pass\ benefits\ for\ team\?|tenpins\ pass\ benefit\ for\ teams\?|tenpins\ pass\ benefits\ for\ teams\?|tenpins\ pass\ benefits\ for\ directors|tenpins\ pass\ benefits\ on\ joining|the\ tenpins\ pass\ benefits\ for\ employees|tenpins\ pass\ benefits\ package\ provided|tenpins\ pass\ benefits\ for\ gig\ workers|tenpins\ pass\ benefits\ worth\ \$200|tenpins\ pass\ benefits\ program\ on\ site|tenpins\ pass\ benefit\ \$250|tenpins\ pass\ benefit\ for\ ferrets|tenpins\ pass\ benefits\ for\ ferrets|tenpins\ pass\ benefit\ administration|tenpins\ pass\ benefits\ administration|tenpins\ pass\ benefit\ provided\ monthly|tenpins\ pass\ benefits\ provided\ monthly|tenpins\ pass\ benefits\ for\ nurses|tenpins\ pass\ benefits\ for\ drivers|tenpins\ pass\ benefit\ for\ all\ nurses|tenpins\ pass\ benefits\ for\ all\ nurses|tenpins\ pass\ benefit\ of\ \$12345|tenpins\ pass\ benefits\ of\ \$12345|tenpins\ pass\ benefit\ worth\ \$12345|tenpins\ pass\ benefits\ worth\ \$12345|tenpins\ pass\ benefit\ up\ to\ \$12345|tenpins\ pass\ benefits\ up\ to\ \$12345|tenpins\ pass\ benefit\ \$12345|tenpins\ pass\ benefits\ \$12345|\$12345\ tenpins\ pass\ benefit|\$12345\ tenpins\ pass\ benefits|up\ to\ \$12345\ tenpins\ pass\ benefit|up\ to\ \$12345\ tenpins\ pass\ benefits)[.!)]?$/.test(x));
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
