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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:folk\ pass\ benefit|folk\ pass\ benefit\ program|folk\ pass\ provided\ benefit|folk\ pass\ allowance\ benefit|folk\ pass\ stipend\ benefit|folk\ pass\ coverage\ benefit|folk\ pass\ perk\ benefit\ program|folk\ pass\ access\ benefit\ program|folk\ pass\ benefit\ provided|employee\ folk\ pass\ benefit|folk\ pass\ benefit\ program\ provided|folk\ pass\ benefits|folk\ pass\ benefit\ included|folk\ pass\ benefit\ package|includes\ folk\ pass\ benefit|free\ folk\ pass\ benefit|folk\ pass\ benefit\-program|folk\-pass\ benefit\-program|folk\ pass\ benefit\ plan|folk\ pass\ benefit\ offered|folk\ pass\ benefits\ program|folk\ pass\-benefit|folk\-pass\ benefit|folk\-pass\-benefit|folk\ pass\-benefit\ program|folk\ pass\ benefits\ package|employee\ folk\ pass\ benefits|folk\ pass\ benefits\ included|folk\-pass\ benefits|folk\ pass\ benefits\ plan|folk\ pass\ benefits\ offered|includes\ folk\ pass\ benefits|free\ folk\ pass\ benefits|a\ folk\ pass\ benefit|the\ folk\ pass\ benefit|\(folk\ pass\ benefit\)|folk\ pass\ benefit\?|folk\ pass\ benefit:|folk\ pass\ benefits\ program\ provided|folk–pass\ benefit|a\ folk\ pass\ benefits|the\ folk\ pass\ benefits|free\ folk\ pass\ benefits\ program|includes\ folk\ pass\ benefit\ program|free\ folk\ pass\ benefit\ program|folk\ pass\ benefit\ available|folk\ pass\ benefits\ available|employee\ folk\ pass\ benefits\ program|our\ folk\ pass\ benefit|with\ folk\ pass\ benefit|folk\ pass–benefit|folk\ pass\ benefit\ for\ employees|folk\ pass\ benefits\ for\ employees|folk\ pass\ benefit\ for\ all\ employees|folk\ pass\ benefits\ for\ all\ employees|folk\ pass\ benefit\ for\ staff|folk\ pass\ benefits\ for\ staff|folk\ pass\ benefit\ for\ all\ staff|folk\ pass\ benefits\ for\ all\ staff|folk—pass\ benefit|folk\ pass—benefit|folk—pass\ benefits|folk\ pass—benefits|folk–pass\ benefits|folk\ pass–benefits|folk\ pass\-benefits|folk\-pass\-benefits|folk\ pass\-benefits\ program|folk\-pass\ benefits\ program|folk\-pass\ benefit\ program|folk\-pass\ benefit\ plan|folk\-pass\ benefits\ plan|folk\ pass\ benefit\ programs|folk\ pass\ benefits\ programs|folk\ pass\ benefits\-program|folk–pass\ benefit\ program|folk—pass\ benefit\ program|a\ folk\ pass\ benefit\ program|the\ folk\ pass\ benefit\ program|a\ folk\ pass\ benefits\ program|folk–pass–benefit|folk–pass–benefits|folk—pass—benefit|folk\ pass\ benefit\ for\ team|folk\ pass\ benefits\ for\ team|folk\ pass\ benefit\ for\ the\ team|folk\ pass\ benefits\ for\ the\ team|including\ folk\ pass\ benefit|including\ folk\ pass\ benefits|includes\ a\ folk\ pass\ benefit|includes\ the\ folk\ pass\ benefit|including\ a\ folk\ pass\ benefit|including\ the\ folk\ pass\ benefit|your\ folk\ pass\ benefit|folk\ pass\ benefit\ packages|folk\ pass\ benefit\ plans|folk\ pass\ benefits\ packages|folk\ pass\ benefits\ plans|folk\ pass\ benefit\ for\ everyone|folk\ pass\ benefits\ for\ everyone|folk\ pass\ benefit\ for\ members|folk\ pass\ benefit\ for\ workers|folk—pass—benefits|folk\ pass\ benefit\ for\ team\ members|folk\ pass\ benefits\ for\ team\ members|folk\ pass\ benefit\ for\ the\ team\ members|folk\ pass\ benefits\ for\ the\ team\ members|folk\ pass\ benefit\ for\ all\ team\ members|folk\ pass\ benefit\ for\ colleagues|folk\ pass\ benefits\ for\ colleagues|folk\ pass\ benefit\ for\ teammates|folk\ pass\ benefits\ for\ teammates|folk\ pass\ benefits\ for\ workers|folk\ pass\ benefit\ for\ all\ workers|folk\ pass\ benefit\ for\ personnel|folk\ pass\ benefits\ for\ personnel|folk\ pass\ benefits\ for\ all\ workers|folk\ pass\ benefits\ for\ all\ team\ members|folk\ pass\ benefit\ for\ all\ colleagues|folk\ pass\ benefits\ for\ all\ colleagues|folk\ pass\ benefit\ for\ all\ teammates|folk\ pass\ benefits\ for\ all\ teammates|folk\ pass\ benefit\ for\ all\ personnel|folk\ pass\ benefits\ for\ all\ personnel|folk\ pass\ benefits\ for\ all\ members|folk\ pass\ benefit\ for\ all\ members|folk\ pass\ benefit\ program\ for\ employees|folk\ pass\ benefits\ program\ for\ employees|folk\ pass\ benefit\ plan\ for\ staff|folk\ pass\ benefits\ plan\ for\ staff|folk\ pass\ benefit\ program\ for\ staff|folk\ pass\ benefit\ plan\ for\ employees|folk\ pass\ benefits\ program\ for\ staff|folk\ pass\ benefits\ plan\ for\ employees|folk\ pass\ benefit\ for\ our\ staff|folk\ pass\ benefits\ for\ our\ staff|folk\ pass\ benefit\ for\ our\ team|folk\ pass\ benefits\ for\ our\ team|folk\ pass\ benefit\ for\ our\ employees|employee\ folk\ pass\ benefit\ program|employee\ folk\ pass\ benefit\ plan|employees\ folk\ pass\ benefit\ program|staff\ folk\ pass\ benefit\ program|monthly\ folk\ pass\ benefit|monthly\ folk\ pass\ benefits|monthly\ folk\ pass\ benefit\ program|monthly\ folk\ pass\ benefits\ program|monthly\ folk\ pass\ benefit\ plan|monthly\ folk\ pass\ benefits\ plan|free\ folk\ pass\ benefit\ plan|free\ folk\ pass\ benefits\ plan|folk\ pass\ benefit\ plan\ provided|folk\ pass\ benefits\ plan\ provided|folk\ pass\ benefit\ package\ provided|our\ folk\ pass\ benefits|folk\-pass\ benefit\ for\ staff|folk\-pass\ benefits\ for\ staff|folk\-pass\ benefit\ for\ employees|folk\-pass\ benefit\ for\ team|folk\-pass\ benefit\ for\ all\ employees|folk\-pass\ benefit\ for\ all\ staff|folk\ pass\ benefit\ for\ contractors|folk\ pass\ benefits\ for\ contractors|folk\ pass\ benefit\ scheme|folk\ pass\ benefits\ scheme|a\ folk\-pass\-benefit|a\ folk\-pass\ benefit|a\ folk\ pass\-benefit|the\ folk\-pass\-benefit|the\ folk\-pass\ benefits|the\ folk\ pass\-benefits|the\ folk\-pass\-benefits|folk\-pass\ benefits\ programs|folk\-pass\-benefits\ programs|folk\ pass\-benefits\ programs|annual\ folk\ pass\ benefit|annual\ folk\ pass\ benefits|annual\ folk\ pass\ benefit\ program|annual\ folk\ pass\ benefit\ plan|folk\ pass\ benefit\ for\ interns|folk\ pass\ benefits\ for\ interns|folk\ pass\ benefit\ program\ for\ interns|generous\ folk\ pass\ benefit|generous\ folk\ pass\ benefits|folk\ pass\ benefit\ for\ you|folk\ pass\ benefits\ for\ you|with\ a\ folk\ pass\ benefit|with\ a\ folk\ pass\ benefits|folk\ pass\ benefit\ program\ for\ team|folk\ pass\ benefits\ program\ for\ team|folk\ pass\ benefit\ plan\ for\ team|folk\ pass\ benefits\ plan\ for\ team|folk\ pass\ benefit\ program\ for\ the\ team|folk\ pass\ benefit\ plan\ for\ the\ team|folk\ pass\ benefit\ program\ for\ our\ team|folk\ pass\ benefit\ plan\ for\ our\ team|folk\ pass\ benefit\ package\ for\ team|folk\ pass\ benefits\ package\ for\ team|folk\ pass\ benefit\ programs\ for\ team|folk\ pass\ benefit\ plans\ for\ team|folk\ pass\ benefit\ for\ new\ hires|folk\ pass\ benefits\ for\ new\ hires|folk\ pass\ benefit\ program\ for\ new\ hires|quarterly\ folk\ pass\ benefit|quarterly\ folk\ pass\ benefits|quarterly\ folk\ pass\ benefit\ program|quarterly\ folk\ pass\ benefit\ plan|folk\ passs\ benefit|folk\ passs\ benefits|folk\ pass\ benefit\ monthly|folk\ pass\ benefits\ monthly|wellness\ folk\ pass\ benefit|folk\ pass\ benefit\.\.\.|folk\ pass\ benefit\ program\ for\ all\ employees|folk\ pass\ benefit\ plan\ for\ all\ staff|folk\ pass\ benefit\ package\ for\ employees|folk\ pass\ benefit\ program\ for\ contractors|folk\ pass\ benefit\ scheme\ for\ employees|folk\ pass\ benefit\ available\ for\ employees|folk\ pass\ benefit\ included\ for\ staff|folk\ pass\ benefit\ stipend|folk\ pass\ benefit\ of\ \$100|folk\ pass\ benefits\ program\ for\ all\ employees|folk\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ folk\ pass\ benefit|free\ monthly\ folk\ pass\ benefits|monthly\ free\ folk\ pass\ benefit|free\ weekly\ folk\ pass\ benefit|free\ annual\ folk\ pass\ benefit|free\ quarterly\ folk\ pass\ benefit|weekly\ folk\ pass\ benefit|weekly\ folk\ pass\ benefits|daily\ folk\ pass\ benefit|daily\ folk\ pass\ benefits|generous\ folk\ pass\ benefit\ program|generous\ folk\ pass\ benefits\ program|generous\ folk\ pass\ benefit\ plan|generous\ folk\ pass\ benefit\ package|monthly\ folk\ pass\ benefit\ package|monthly\ folk\ pass\ benefits\ package|annual\ folk\ pass\ benefit\ package|quarterly\ folk\ pass\ benefit\ package|weekly\ folk\ pass\ benefit\ package|monthly\ folk\ pass\ stipend\ benefit|folk\ pass\ benefit\ entitlement|folk\ pass\ benefits\ entitlement|folk\ pass\ benefit\ offer|folk\ pass\ benefits\ offer|folk\ pass\ benefit\ perk|folk\ pass\ benefits\ perk|folk\ pass\ benefit\ available\ for\ staff|folk\ pass\ benefit\ \(included\)|folk\ pass\ benefits\ \(included\)|free\ folk\ pass\ benefit\ for\ staff|free\ folk\ pass\ benefits\ for\ staff|free\ folk\ pass\ benefit\ for\ employees|free\ folk\ pass\ benefits\ for\ employees|free\ folk\ pass\ benefit\ for\ team|free\ folk\ pass\ benefit\ for\ all\ staff|free\ folk\ pass\ benefit\ for\ our\ staff|free\ folk\ pass\ benefit\ for\ our\ team|our\ folk\ pass\ benefit\ program|our\ folk\ pass\ benefits\ program|our\ folk\ pass\ benefit\ plan|our\ folk\ pass\ benefits\ plan|our\ folk\ pass\ benefit\ package|our\ folk\ pass\ benefits\ package|your\ folk\ pass\ benefit\ program|your\ folk\ pass\ benefit\ plan|folk\ pass\ benefit\ for\ remote\ staff|folk\ pass\ benefits\ for\ remote\ staff|folk\ pass\ benefit\ for\ remote\ employees|folk\ pass\ benefits\ for\ remote\ employees|folk\ pass\ benefit\ for\ remote\ team|folk\ pass\ benefit\ for\ remote\ workers|folk\ pass\ benefit\ for\ remote\ team\ members|remote\ folk\ pass\ benefit|remote\ folk\ pass\ benefits|remote\ folk\ pass\ benefit\ program|folk\ pass\ benefit\ for\ hybrid\ staff|folk\ pass\ benefit\ for\ hybrid\ employees|hybrid\ folk\ pass\ benefit|folk\ pass\ benefit\ for\ on\-site\ staff|staff\ folk\ pass\ benefit|staff\ folk\ pass\ benefits|folk\ pass\ benefit\ schemes|folk\ pass\ benefits\ schemes|folk\ pass\ benefit\ of\ \$50|folk\ pass\ benefits\ of\ \$50|folk\ pass\ benefit\ of\ \$25|folk\ pass\ benefit\ of\ \$200|monthly\ free\ folk\ pass\ benefits|free\ monthly\ folk\ pass\ benefit\ program|with\ folk\ pass\ benefits|with\ the\ folk\ pass\ benefit|with\ the\ folk\ pass\ benefits|our\ folk\ pass\ benefit\ for\ staff|our\ folk\ pass\ benefits\ for\ staff|our\ folk\ pass\ benefit\ for\ employees|our\ folk\ pass\ benefit\ for\ team|your\ folk\ pass\ benefit\ for\ staff|folk\ pass\ benefits\ provided|folk\ pass\ benefit\ provided\ for\ staff|weekly\ folk\ pass\ benefit\ program|weekly\ folk\ pass\ benefits\ program|weekly\ folk\ pass\ benefit\ plan|daily\ folk\ pass\ benefit\ program|folk\ pass\ benefit\ for\ part\-timers|folk\ pass\ benefits\ for\ part\-timers|folk\ pass\ benefit\ for\ part\-time\ staff|folk\ pass\ benefit\ for\ full\-time\ staff|complimentary\ folk\ pass\ benefit|complimentary\ folk\ pass\ benefits|folk\ pass\ benefit\ for\ vendors|folk\ pass\ benefits\ for\ vendors|folk\ pass\ benefit\ onsite|folk\ pass\ benefits\ onsite|folk\ pass\ benefit\ on\-site|folk\ pass\ benefit\ for\ seasonal\ staff|folk\ pass\ benefits\ for\ seasonal\ staff|folk\ pass\ benefit\ for\ temporary\ staff|folk\ pass\ benefits\ for\ temporary\ staff|folk\ pass\ benefit\ for\ contract\ staff|folk\ pass\ benefits\ for\ contract\ staff|folk\ pass\ benefits\ for\ on\-site\ staff|folk\ pass\ benefits\ for\ on\-site\ employees|folk\ pass\ benefits\ for\ hybrid\ staff|folk\ pass\ benefits\ for\ hybrid\ employees|folk\ pass\ benefit\ for\ hybrid\ team|folk\ pass\ benefits\ for\ hybrid\ team|folk\ pass\ benefits\ for\ remote\ workers|folk\ pass\ benefit\ for\ on\-site\ team|folk\ pass\ benefits\ for\ on\-site\ team|folk\ pass\ benefit\ for\ on\-site\ workers|folk\ pass\ benefits\ for\ on\-site\ workers|folk\ pass\ benefit\ included\ for\ everyone|folk\ pass\ benefits\ included\ for\ everyone|folk\ pass\ benefit\ \(free\)|folk\ pass\ benefits\ \(free\)|folk\ pass\ benefit\ for\ seasonal\ employees|folk\ pass\ benefit\ for\ temporary\ employees|seasonal\ folk\ pass\ benefit|temporary\ folk\ pass\ benefit|folk\ pass\ benefit\ for\ seasonal\ workers|folk\ pass\ benefits\ for\ seasonal\ workers|folk\ pass\ benefit\ for\ contract\ workers|folk\ pass\ benefits\ for\ contract\ workers|folk\ pass\ benefit\ for\ hybrid\ workers|folk\ pass\ benefits\ for\ hybrid\ workers|folk\ pass\ benefit\ options|folk\ pass\ benefits\ options|folk\ pass\ benefit\ option|folk\ pass\ benefit\ for\ volunteers|folk\ pass\ benefits\ for\ volunteers|folk\ pass\ benefits\?|folk\ pass\ benefits:|folk\ pass\ benefits\.|folk\ pass\ benefits!|folk\ pass\ benefits\)|folk\ pass\ benefit\ included\ for\ all|employees\ folk\ pass\ benefit|employees\ folk\ pass\ benefits|a\ folk\ pass\ benefit\ for\ employees|a\ folk\ pass\ benefit\ for\ staff|the\ folk\ pass\ benefit\ for\ employees|the\ folk\ pass\ benefit\ for\ staff|folk\ pass\ benefit\ for\ the\ whole\ team|folk\ pass\ benefits\ for\ the\ whole\ team|folk\ pass\ benefit\ for\ everybody|folk\ pass\ benefits\ for\ everybody|paid\ folk\ pass\ benefit|paid\ folk\ pass\ benefits|folk\ pass\ benefit\ reimbursement|folk\ pass\ benefits\ reimbursement|folk\ pass\ benefit\ for\ new\ staff|folk\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ folk\ pass\ benefit|includes\ generous\ folk\ pass\ benefit|folk\ pass\ benefit\ for\ new\ employees|folk\ pass\ benefits\ for\ new\ employees|folk\ pass\ benefit\ for\ all|folk\ pass\ benefits\ for\ all|folk\ pass\ benefit\ for\ the\ staff|folk\ pass\ benefits\ for\ the\ staff|folk\ pass\ benefit\ for\ the\ employees|folk\ pass\ benefits\ for\ the\ employees|folk\ pass\ benefit\ for\ people|folk\ pass\ benefits\ for\ people|folk\ pass\ benefit\ for\ the\ office|folk\ pass\ benefits\ for\ the\ office|offers\ folk\ pass\ benefit|offers\ folk\ pass\ benefits|folk\ pass\ benefit\ at\ no\ cost|folk\ pass\ benefits\ at\ no\ cost|folk\ pass\ benefit\ annually|folk\ pass\ benefits\ annually|folk\ pass\ benefit\ yearly|folk\ pass\ benefits\ yearly|folk\ pass\ benefit\ for\ staff\ members|folk\ pass\ benefits\ for\ staff\ members|folk\ pass\ benefit\ of\ \$75|folk\ pass\ benefit\ of\ \$150|folk\ pass\ benefit\ of\ \$1000|yearly\ folk\ pass\ benefit|yearly\ folk\ pass\ benefits|we\ offer\ a\ folk\ pass\ benefit|we\ offer\ folk\ pass\ benefit|folk\ pass\ benefit\ applies|folk\ pass\ benefits\ apply|folk\ pass\ benefit\ eligibility|folk\ pass\ benefits\ eligibility|folk\ pass\ benefit\ for\ freelancers|folk\ pass\ benefits\ for\ freelancers|folk\ pass\ benefit\ for\ gig\ workers|folk\ pass\ benefit\ for\ shift\ workers|folk\ pass\ benefit\ for\ night\ staff|folk\ pass\ benefit\ for\ weekend\ staff|folk\ pass\ benefit\ for\ hourly\ staff|folk\ pass\ benefit\ for\ managers|folk\ pass\ benefit\ for\ directors|folk\ pass\ benefit\ for\ drivers|folk\ pass\ benefit\ for\ nurses|folk\ pass\ benefit\ for\ trainees|folk\ pass\ benefit\ for\ part\-time\ workers|folk\ pass\ benefits\ for\ part\-time\ workers|folk\ pass\ benefit\ for\ full\-time\ workers|folk\ pass\ benefits\ for\ full\-time\ workers|folk\ pass\ benefit\ for\ our\ contractors|folk\ pass\ benefits\ for\ our\ contractors|folk\ pass\ benefit\ of\ \$250|folk\ pass\ benefit\ of\ \$300|folk\ pass\ benefit\ worth\ \$100|folk\ pass\ benefit\ worth\ \$500|folk\ pass\ benefit\ up\ to\ \$100|folk\ pass\ benefits\ up\ to\ \$100|folk\ pass\ benefit\ \(monthly\)|folk\ pass\ benefits\ \(monthly\)|folk\ pass\ benefit\ \(remote\)|folk\ pass\ benefit\ \(for\ employees\)|folk\ pass\ benefit\ subsidy|folk\ pass\ benefit\ discount|folk\ pass\ benefit\ voucher|subsidized\ folk\ pass\ benefit|subsidized\ folk\ pass\ benefits|company\ folk\ pass\ benefit|company\ folk\ pass\ benefits|folk\ pass\ benefit\ –\ program|folk\ pass\ benefit\ –\ included|folk\ pass\ benefit!!|folk\ pass\ benefits!!|folk\ pass\ benefit!\?|folk\ pass\ benefit\ for\ students|folk\ pass\ benefits\ for\ students|folk\ pass\ benefit\ for\ learners|folk\ pass\ benefits\ for\ learners|folk\ pass\ benefit\ for\ pupils|folk\ pass\ benefit\ for\ teachers|folk\ pass\ benefit\ for\ parents|folk\ pass\ benefit\ for\ graduates|folk\ pass\ benefit\ for\ alumni|folk\ pass\ benefit\ for\ a\ student|student\ folk\ pass\ benefit|student\ folk\ pass\ benefits|folk\ pass\ benefit\ credit|folk\ pass\ benefits\ credit|folk\ pass\ benefit\ credits|folk\ pass\ benefit\ worth\ \$250|folk\ pass\ benefits\ worth\ \$250|folk\ pass\ benefit\ worth\ \$50|folk\ pass\ benefit\ worth\ \$200|folk\ pass\ benefit\ worth\ \$75|folk\ pass\ benefit\ worth\ \$150|folk\ pass\ benefit\ of\ \$500|folk\ pass\ benefits\ of\ \$500|folk\ pass\ benefit\ up\ to\ \$250|folk\ pass\ benefits\ up\ to\ \$250|folk\ pass\ benefit\ allowance|folk\ pass\ benefits\ allowance|folk\ pass\ benefit\ cashback|folk\ pass\ benefit\ rebate|folk\ pass\ benefit\ refund|folk\ pass\ benefit\-programs|folk\ pass\ benefits\-programs|folk\ pass\ benefit\-plans|folk\ pass\ benefit\-packages|folk\ pass\ benefit–program|folk\ pass\ benefit–programs|folk\ pass\ benefit–plan|folk\ pass\ benefit–plans|folk\ pass\ benefit–package|folk\ pass\ benefit–packages|folk\ pass\ benefits–program|folk\ pass\ benefits–programs|folk\ pass\ benefit—program|folk\ pass\ benefit—programs|folk\ pass\ benefit—plan|folk\ pass\ benefit—package|folk\ pass\ benefit\ \(staff\)|folk\ pass\ benefits\ \(staff\)|folk\ pass\ benefit\ \(employees\)|folk\ pass\ benefit\ \(team\)|folk\ pass\ benefit\ \(all\ staff\)|folk\ pass\ benefit\ \(everyone\)|folk\ pass\ benefit\ \(for\ staff\)|no\ folk\ pass\ benefit|no\ folk\ pass\ benefits|folk\ pass\ benefit\ policy|folk\ pass\ benefits\ policy|folk\ pass\ benefit\ policies|folk\ pass\ benefits–plan|folk\ pass\ benefits–plans|folk\ pass\ benefits–package|folk\ pass\ benefits–packages|folk\ pass\ benefits—program|folk\ pass\ benefits—programs|folk\ pass\ benefits—plan|folk\ pass\ benefits—plans|folk\ pass\ benefits—package|folk\ pass\ benefits—packages|folk\ pass\ benefit—plans|folk\ pass\ benefit—packages|folk\ pass\ benefit\-perk|folk\ pass\ benefit\-perks|folk\ pass\ benefits\-perk|folk\ pass\ benefit\-scheme|folk\ pass\ benefit\-schemes|folk\ pass\ benefit\-option|folk\ pass\ benefit\-options|folk\ pass\ benefit\-policy|folk\ pass\ benefit\-policies|folk\ pass\ benefit\-entitlement|folk\ pass\ benefit\-reimbursement|folk\ pass\ benefit\-stipend|folk\ pass\ benefit\-allowance|a\ folk\ pass\ benefit\ plan|a\ folk\ pass\ benefit\ plans|a\ folk\ pass\ benefit\ package|a\ folk\ pass\ benefit\ packages|a\ folk\ pass\ benefits\ plan|a\ folk\ pass\ benefits\ package|a\ folk\ pass\ benefit\ perk|a\ folk\ pass\ benefit\ scheme|a\ folk\ pass\ benefit\ policy|the\ folk\ pass\ benefit\ plan|the\ folk\ pass\ benefit\ package|the\ folk\ pass\ benefits\ plan|the\ folk\ pass\ benefits\ package|the\ folk\ pass\ benefit\ perk|the\ folk\ pass\ benefit\ scheme|folk\ pass\ benefit\ today|folk\ pass\ benefits\ today|folk\ pass\ benefit\ now|folk\ pass\ benefits\ now|folk\ pass\ benefit\ plan\ today|folk\ pass\ benefit\ program\ today|folk\ pass\ benefit\ of\ \$400|folk\ pass\ benefits\ of\ \$400|folk\ pass\ benefit\ worth\ \$400|folk\ pass\ benefits\ worth\ \$400|folk\ pass\ benefit\ up\ to\ \$400|folk\ pass\ benefits\ up\ to\ \$400|folk\ pass\ benefit\ of\ \$600|folk\ pass\ benefits\ of\ \$600|folk\ pass\ benefit\ worth\ \$600|folk\ pass\ benefits\ worth\ \$600|folk\ pass\ benefit\ up\ to\ \$600|folk\ pass\ benefits\ up\ to\ \$600|folk\ pass\ benefit\ of\ \$800|folk\ pass\ benefits\ of\ \$800|folk\ pass\ benefit\ worth\ \$800|folk\ pass\ benefits\ worth\ \$800|folk\ pass\ benefit\ up\ to\ \$800|folk\ pass\ benefits\ up\ to\ \$800|folk\ pass\ benefit\ for\ dads|folk\ pass\ benefits\ for\ dads|folk\ pass\ benefit\ for\ fathers|folk\ pass\ benefits\ for\ fathers|folk\ pass\ benefits\ for\ parents|folk\ pass\ benefit\ for\ crew|folk\ pass\ benefits\ for\ crew|folk\ pass\ benefit\ for\ aides|folk\ pass\ benefits\ for\ aides|folk\ pass\ benefit\ for\ temps|folk\ pass\ benefits\ for\ temps|folk\ pass\ benefit\ for\ helpers|folk\ pass\ benefits\ for\ helpers|folk\ pass\ benefit\ for\ apprentices|folk\ pass\ benefits\ for\ apprentices|folk\ pass\ benefit\ for\ applicants|folk\ pass\ benefits\ for\ applicants|folk\ pass\ benefit\ for\ candidates|folk\ pass\ benefits\ for\ candidates|folk\ pass\ benefit\ for\ executives|folk\ pass\ benefits\ for\ executives|folk\ pass\ benefit\ bonus|folk\ pass\ benefits\ bonus|folk\ pass\ benefit\ grant|folk\ pass\ benefits\ grant|folk\ pass\ benefit\ points|folk\ pass\ benefits\ points|folk\ pass\ benefit\ reward|folk\ pass\ benefits\ reward|folk\ pass\ benefit\ coverage|folk\ pass\ benefits\ coverage|folk\ pass\ benefit\ fund|folk\ pass\ benefits\ fund|folk\ pass\ benefit\ support|folk\ pass\ benefits\ support|additional\ folk\ pass\ benefit|additional\ folk\ pass\ benefits|extra\ folk\ pass\ benefit|extra\ folk\ pass\ benefits|folk\ pass\ benefit\ \$400|folk\ pass\ benefits\ \$400|folk\ pass\ benefit\ \$600|folk\ pass\ benefits\ \$600|folk\ pass\ benefit\ \$800|folk\ pass\ benefits\ \$800|folk\ pass\ benefit\ \$900|folk\ pass\ benefits\ \$900|folk\ pass\ benefit\ of\ \$900|folk\ pass\ benefits\ of\ \$900|folk\ pass\ benefit\ worth\ \$900|folk\ pass\ benefits\ worth\ \$900|folk\ pass\ benefit\ up\ to\ \$900|folk\ pass\ benefits\ up\ to\ \$900|folk\ pass\ benefit\ for\ moms|folk\ pass\ benefits\ for\ moms|folk\ pass\ benefit\ for\ mothers|folk\ pass\ benefits\ for\ mothers|folk\ pass\ benefit\ for\ kids|folk\ pass\ benefits\ for\ kids|folk\ pass\ benefit\ for\ children|folk\ pass\ benefits\ for\ children|folk\ pass\ benefit\ for\ seniors|folk\ pass\ benefits\ for\ seniors|folk\ pass\ benefit\ for\ retirees|folk\ pass\ benefits\ for\ retirees|folk\ pass\ benefit\ for\ veterans|folk\ pass\ benefits\ for\ veterans|folk\ pass\ benefit\ for\ spouses|folk\ pass\ benefits\ for\ spouses|folk\ pass\ benefit\ for\ partners|folk\ pass\ benefits\ for\ partners|folk\ pass\ benefit\ for\ families|folk\ pass\ benefits\ for\ families|folk\ pass\ benefit\ for\ dependents|folk\ pass\ benefits\ for\ dependents|folk\ pass\ benefit\ card|folk\ pass\ benefits\ card|folk\ pass\ benefit\ pass|folk\ pass\ benefits\ pass|folk\ pass\ benefit\ access|folk\ pass\ benefits\ access|folk\ pass\ benefit\ entry|folk\ pass\ benefits\ entry|folk\ pass\ benefit\ \$1000|folk\ pass\ benefits\ \$1000|folk\ pass\ benefit\ worth\ \$1000|folk\ pass\ benefits\ worth\ \$1000|folk\ pass\ benefit\ up\ to\ \$1000|folk\ pass\ benefits\ up\ to\ \$1000|folk\ pass\ benefit\ \$125|folk\ pass\ benefits\ \$125|folk\ pass\ benefit\ \$175|folk\ pass\ benefits\ \$175|folk\ pass\ benefit\ for\ grandparents|folk\ pass\ benefits\ for\ grandparents|folk\ pass\ benefit\ for\ toddlers|folk\ pass\ benefits\ for\ toddlers|folk\ pass\ benefit\ for\ infants|folk\ pass\ benefits\ for\ infants|folk\ pass\ benefit\ for\ babies|folk\ pass\ benefits\ for\ babies|folk\ pass\ benefit\ for\ teens|folk\ pass\ benefits\ for\ teens|folk\ pass\ benefit\ for\ teenagers|folk\ pass\ benefits\ for\ teenagers|folk\ pass\ benefit\ for\ adults|folk\ pass\ benefits\ for\ adults|folk\ pass\ benefit\ for\ women|folk\ pass\ benefits\ for\ women|folk\ pass\ benefit\ for\ men|folk\ pass\ benefits\ for\ men|folk\ pass\ benefit\ for\ girls|folk\ pass\ benefits\ for\ girls|folk\ pass\ benefit\ for\ boys|folk\ pass\ benefits\ for\ boys|folk\ pass\ benefit\ ticket|folk\ pass\ benefits\ ticket|folk\ pass\ benefits\ voucher|folk\ pass\ benefit\ membership|folk\ pass\ benefits\ membership|folk\ pass\ benefit\ subscription|folk\ pass\ benefits\ subscription|folk\ pass\ benefit\ \$1500|folk\ pass\ benefits\ \$1500|folk\ pass\ benefit\ worth\ \$1500|folk\ pass\ benefits\ worth\ \$1500|folk\ pass\ benefit\ up\ to\ \$1500|folk\ pass\ benefits\ up\ to\ \$1500|folk\ pass\ benefit\ \$225|folk\ pass\ benefits\ \$225|folk\ pass\ benefit\ \$275|folk\ pass\ benefits\ \$275|folk\ pass\ benefit\ is\ included|folk\ pass\ benefits\ are\ included|folk\ pass\ benefit\ is\ provided|folk\ pass\ benefits\ are\ provided|folk\ pass\ benefit\ \-\ included|folk\ pass\ benefits\ \-\ included|folk\ pass\ benefit\ \-\ provided|folk\ pass\ benefits\ \-\ provided|a\ monthly\ folk\ pass\ benefit|a\ monthly\ folk\ pass\ benefits|the\ monthly\ folk\ pass\ benefit|folk\ pass\ benefit\ per\ month|folk\ pass\ benefits\ per\ month|folk\ pass\ benefit\ per\ year|folk\ pass\ benefits\ per\ year|folk\ pass\ benefit\ \(worth\ \$100\)|folk\ pass\ benefits\ \(worth\ \$100\)|folk\ pass\ benefit\ \&\ more|folk\ pass\ benefits\ \&\ more|folk\ pass\ benefit\ from\ day\ one|folk\ pass\ benefits\ from\ day\ one|folk\ pass\ benefit\ for\ every\ employee|folk\ pass\ benefits\ for\ every\ employee|folk\ pass\ benefit\ for\ each\ employee|folk\ pass\ benefits\ for\ each\ employee|folk\ pass\ benefit\ for\ every\ worker|folk\ pass\ benefits\ for\ every\ worker|folk\ pass\ benefit\ for\ each\ worker|folk\ pass\ benefits\ for\ each\ worker|folk\ pass\ benefit\ for\ employee|folk\ pass\ benefits\ for\ employee|folk\ pass\ benefit\ for\ worker|folk\ pass\ benefits\ for\ worker|folk\ pass\ benefit\ for\ all\ the\ staff|folk\ pass\ benefits\ for\ all\ the\ staff|folk\ pass\ benefit\ for\ all\ the\ employees|folk\ pass\ benefits\ for\ all\ the\ employees|folk\ pass\ benefit\ perks|folk\ pass\ benefits\ perks|folk\ pass\ benefit\ weekly|folk\ pass\ benefits\ weekly|folk\ pass\ benefit\ \$700|folk\ pass\ benefits\ \$700|folk\ pass\ benefit\ \$500|folk\ pass\ benefits\ \$500|folk\ pass\ benefit\ worth\ \$950|folk\ pass\ benefits\ worth\ \$950|folk\ pass\ benefit\ worth\ \$700|folk\ pass\ benefits\ worth\ \$700|folk\ pass\ benefit\ up\ to\ \$700|folk\ pass\ benefits\ up\ to\ \$700|folk\ pass\ benefit\ for\ sons|folk\ pass\ benefits\ for\ sons|folk\ pass\ benefit\ for\ daughters|folk\ pass\ benefits\ for\ daughters|folk\ pass\ benefit\ for\ siblings|folk\ pass\ benefits\ for\ siblings|folk\ pass\ benefit\ for\ brothers|folk\ pass\ benefits\ for\ brothers|folk\ pass\ benefit\ for\ sisters|folk\ pass\ benefits\ for\ sisters|folk\ pass\ benefit\ for\ husbands|folk\ pass\ benefits\ for\ husbands|folk\ pass\ benefit\ for\ wives|folk\ pass\ benefits\ for\ wives|folk\ pass\ benefit\ for\ grandchildren|folk\ pass\ benefits\ for\ grandchildren|folk\ pass\ benefit\ for\ nieces|folk\ pass\ benefits\ for\ nieces|folk\ pass\ benefit\ for\ nephews|folk\ pass\ benefits\ for\ nephews|folk\ pass\ benefit\ for\ uncles|folk\ pass\ benefits\ for\ uncles|folk\ pass\ benefit\ for\ aunts|folk\ pass\ benefits\ for\ aunts|folk\ pass\ benefit\ for\ cousins|folk\ pass\ benefits\ for\ cousins|folk\ pass\ benefit\ wallet|folk\ pass\ benefits\ wallet|folk\ pass\ benefit\ gift|folk\ pass\ benefits\ gift|folk\ pass\ benefit\ coupon|folk\ pass\ benefits\ coupon|folk\ pass\ benefit\ deal|folk\ pass\ benefits\ deal|folk\ pass\ benefit\ credit\ card|folk\ pass\ benefits\ credit\ card|folk\ pass\ benefit\ gift\ card|folk\ pass\ benefits\ gift\ card|folk\ pass\ benefit\ \$2000|folk\ pass\ benefits\ \$2000|folk\ pass\ benefit\ worth\ \$2000|folk\ pass\ benefits\ worth\ \$2000|folk\ pass\ benefit\ up\ to\ \$2000|folk\ pass\ benefits\ up\ to\ \$2000|folk\ pass\ benefit\ \$325|folk\ pass\ benefits\ \$325|folk\ pass\ benefit\ \$375|folk\ pass\ benefits\ \$375|folk\ pass\ benefit…|folk\ pass\ benefits…|folk\ pass\ benefit\ …|folk\ pass\ benefits\ …|folk\ pass\ benefit\-|folk\ pass\ benefits\-|folk\ pass\ benefit\ \-|folk\ pass\ benefits\ \-|folk\ pass\ benefit–|folk\ pass\ benefits–|folk\ pass\ benefit—|folk\ pass\ benefits—|folk\ pass\ benefit\ wallet\ for\ employees|folk\ pass\ benefits\ wallet\ for\ employees|folk\ pass\ benefit\ wallet\ for\ staff|folk\ pass\ benefits\ wallet\ for\ staff|folk\ pass\ benefit\ for\ in\-laws|folk\ pass\ benefits\ for\ in\-laws|folk\ pass\ benefit\ for\ stepchildren|folk\ pass\ benefits\ for\ stepchildren|folk\ pass\ benefit\ for\ stepkids|folk\ pass\ benefits\ for\ stepkids|folk\ pass\ benefit\ for\ foster\ children|folk\ pass\ benefits\ for\ foster\ children|folk\ pass\ benefit\ for\ adopted\ children|folk\ pass\ benefits\ for\ adopted\ children|folk\ pass\ benefit\ for\ godchildren|folk\ pass\ benefits\ for\ godchildren|folk\ pass\ benefit\ for\ grandsons|folk\ pass\ benefits\ for\ grandsons|folk\ pass\ benefit\ for\ granddaughters|folk\ pass\ benefits\ for\ granddaughters|folk\ pass\ benefit\ for\ great\-grandchildren|folk\ pass\ benefits\ for\ great\-grandchildren|folk\ pass\ benefit\ for\ parents\-in\-law|folk\ pass\ benefits\ for\ parents\-in\-law|folk\ pass\ benefit\ for\ mothers\-in\-law|folk\ pass\ benefits\ for\ mothers\-in\-law|folk\ pass\ benefit\ for\ fathers\-in\-law|folk\ pass\ benefits\ for\ fathers\-in\-law|folk\ pass\ benefit\ for\ sisters\-in\-law|folk\ pass\ benefits\ for\ sisters\-in\-law|folk\ pass\ benefit\ for\ brothers\-in\-law|folk\ pass\ benefits\ for\ brothers\-in\-law|folk\ pass\ benefit\ check|folk\ pass\ benefits\ check|folk\ pass\ benefit\ payout|folk\ pass\ benefits\ payout|folk\ pass\ benefit\ app|folk\ pass\ benefits\ app|folk\ pass\ benefit\ portal|folk\ pass\ benefits\ portal|folk\ pass\ benefit\ account|folk\ pass\ benefits\ account|folk\ pass\ benefit\ balance|folk\ pass\ benefits\ balance|folk\ pass\ benefit\ \$2500|folk\ pass\ benefits\ \$2500|folk\ pass\ benefit\ worth\ \$2500|folk\ pass\ benefits\ worth\ \$2500|folk\ pass\ benefit\ up\ to\ \$2500|folk\ pass\ benefits\ up\ to\ \$2500|folk\ pass\ benefit\ \$100|folk\ pass\ benefits\ \$100|folk\ pass\ benefit\ \$425|folk\ pass\ benefits\ \$425|folk\ pass\ benefit\ \$475|folk\ pass\ benefits\ \$475|folk\ pass\ benefit\ each\ month|folk\ pass\ benefits\ each\ month|folk\ pass\ benefit\ every\ month|folk\ pass\ benefits\ every\ month|folk\ pass\ benefit\ each\ year|folk\ pass\ benefits\ each\ year|folk\ pass\ benefit\ every\ year|folk\ pass\ benefits\ every\ year|folk\ pass\ benefit\ each\ week|folk\ pass\ benefits\ each\ week|folk\ pass\ benefit\ every\ week|folk\ pass\ benefits\ every\ week|folk\ pass\ benefit\ each\ day|folk\ pass\ benefits\ each\ day|folk\ pass\ benefit\ every\ day|folk\ pass\ benefits\ every\ day|folk\ pass\ benefit\ per\ week|folk\ pass\ benefits\ per\ week|folk\ pass\ benefit\ per\ day|folk\ pass\ benefits\ per\ day|folk\ pass\ benefit;|folk\ pass\ benefits;|folk\ pass\ benefit,|folk\ pass\ benefits,|folk\ pass\ benefit\ check\ for\ employees|folk\ pass\ benefits\ check\ for\ employees|folk\ pass\ benefit\ account\ for\ staff|folk\ pass\ benefits\ account\ for\ staff|free\ folk\ pass\ benefits\ for\ all\ staff|free\ folk\ pass\ benefit\ for\ all\ employees|free\ folk\ pass\ benefits\ for\ all\ employees|free\ folk\ pass\ benefits\ for\ team|free\ folk\ pass\ benefit\ for\ volunteers|free\ folk\ pass\ benefits\ for\ volunteers|free\ folk\ pass\ benefit\ for\ workers|free\ folk\ pass\ benefits\ for\ workers|free\ folk\ pass\ benefit\ for\ everyone|free\ folk\ pass\ benefits\ for\ everyone|free\ folk\ pass\ benefit\ for\ team\ members|free\ folk\ pass\ benefits\ for\ team\ members|free\ folk\ pass\ benefit\ for\ colleagues|free\ folk\ pass\ benefits\ for\ colleagues|includes\ folk\ pass\ benefit\ for\ staff|includes\ folk\ pass\ benefits\ for\ staff|includes\ folk\ pass\ benefit\ for\ employees|includes\ folk\ pass\ benefits\ for\ employees|includes\ folk\ pass\ benefit\ for\ all\ staff|includes\ folk\ pass\ benefits\ for\ all\ staff|includes\ folk\ pass\ benefit\ for\ all\ employees|includes\ folk\ pass\ benefits\ for\ all\ employees|includes\ folk\ pass\ benefit\ for\ team|includes\ folk\ pass\ benefits\ for\ team|includes\ folk\ pass\ benefit\ for\ volunteers|includes\ folk\ pass\ benefits\ for\ volunteers|includes\ folk\ pass\ benefit\ for\ workers|includes\ folk\ pass\ benefits\ for\ workers|includes\ folk\ pass\ benefit\ for\ everyone|includes\ folk\ pass\ benefits\ for\ everyone|includes\ folk\ pass\ benefit\ for\ team\ members|includes\ folk\ pass\ benefits\ for\ team\ members|includes\ folk\ pass\ benefit\ for\ colleagues|includes\ folk\ pass\ benefits\ for\ colleagues|with\ folk\ pass\ benefit\ for\ staff|with\ folk\ pass\ benefits\ for\ staff|with\ folk\ pass\ benefit\ for\ employees|with\ folk\ pass\ benefits\ for\ employees|with\ folk\ pass\ benefit\ for\ all\ staff|with\ folk\ pass\ benefits\ for\ all\ staff|with\ folk\ pass\ benefit\ for\ all\ employees|with\ folk\ pass\ benefits\ for\ all\ employees|with\ folk\ pass\ benefit\ for\ team|with\ folk\ pass\ benefits\ for\ team|with\ folk\ pass\ benefit\ for\ volunteers|with\ folk\ pass\ benefits\ for\ volunteers|with\ folk\ pass\ benefit\ for\ workers|with\ folk\ pass\ benefits\ for\ workers|with\ folk\ pass\ benefit\ for\ everyone|with\ folk\ pass\ benefits\ for\ everyone|with\ folk\ pass\ benefit\ for\ team\ members|with\ folk\ pass\ benefits\ for\ team\ members|with\ folk\ pass\ benefit\ for\ colleagues|with\ folk\ pass\ benefits\ for\ colleagues|our\ folk\ pass\ benefits\ for\ employees|our\ folk\ pass\ benefit\ for\ all\ staff|our\ folk\ pass\ benefits\ for\ all\ staff|our\ folk\ pass\ benefit\ for\ all\ employees|our\ folk\ pass\ benefits\ for\ all\ employees|our\ folk\ pass\ benefits\ for\ team|our\ folk\ pass\ benefit\ for\ volunteers|our\ folk\ pass\ benefits\ for\ volunteers|our\ folk\ pass\ benefit\ for\ workers|our\ folk\ pass\ benefits\ for\ workers|our\ folk\ pass\ benefit\ for\ everyone|our\ folk\ pass\ benefits\ for\ everyone|our\ folk\ pass\ benefit\ for\ team\ members|our\ folk\ pass\ benefits\ for\ team\ members|our\ folk\ pass\ benefit\ for\ colleagues|our\ folk\ pass\ benefits\ for\ colleagues|your\ folk\ pass\ benefits\ for\ staff|your\ folk\ pass\ benefit\ for\ employees|your\ folk\ pass\ benefits\ for\ employees|your\ folk\ pass\ benefit\ for\ all\ staff|your\ folk\ pass\ benefits\ for\ all\ staff|your\ folk\ pass\ benefit\ for\ all\ employees|your\ folk\ pass\ benefits\ for\ all\ employees|your\ folk\ pass\ benefit\ for\ team|your\ folk\ pass\ benefits\ for\ team|your\ folk\ pass\ benefit\ for\ volunteers|your\ folk\ pass\ benefits\ for\ volunteers|your\ folk\ pass\ benefit\ for\ workers|your\ folk\ pass\ benefits\ for\ workers|your\ folk\ pass\ benefit\ for\ everyone|your\ folk\ pass\ benefits\ for\ everyone|your\ folk\ pass\ benefit\ for\ team\ members|your\ folk\ pass\ benefits\ for\ team\ members|your\ folk\ pass\ benefit\ for\ colleagues|your\ folk\ pass\ benefits\ for\ colleagues|folk\ pass\ benefit\ for\ widows|folk\ pass\ benefits\ for\ widows|folk\ pass\ benefit\ for\ widowers|folk\ pass\ benefits\ for\ widowers|folk\ pass\ benefit\ for\ orphans|folk\ pass\ benefits\ for\ orphans|folk\ pass\ benefit\ for\ foster\ parents|folk\ pass\ benefits\ for\ foster\ parents|folk\ pass\ benefit\ for\ single\ parents|folk\ pass\ benefits\ for\ single\ parents|folk\ pass\ benefit\ for\ new\ parents|folk\ pass\ benefits\ for\ new\ parents|folk\ pass\ benefit\ for\ expecting\ mothers|folk\ pass\ benefits\ for\ expecting\ mothers|folk\ pass\ benefit\ for\ pregnant\ women|folk\ pass\ benefits\ for\ pregnant\ women|folk\ pass\ benefit\ helpline|folk\ pass\ benefits\ helpline|folk\ pass\ benefit\ hotline|folk\ pass\ benefits\ hotline|folk\ pass\ benefit\ center|folk\ pass\ benefits\ center|folk\ pass\ benefit\ centre|folk\ pass\ benefits\ centre|folk\ pass\ benefit\ office|folk\ pass\ benefits\ office|folk\ pass\ benefit\ desk|folk\ pass\ benefits\ desk|folk\ pass\ benefit\ line|folk\ pass\ benefits\ line|folk\ pass\ benefit\ \$3000|folk\ pass\ benefits\ \$3000|folk\ pass\ benefit\ worth\ \$3000|folk\ pass\ benefits\ worth\ \$3000|folk\ pass\ benefit\ up\ to\ \$3000|folk\ pass\ benefits\ up\ to\ \$3000|folk\ pass\ benefit\ \$525|folk\ pass\ benefits\ \$525|folk\ pass\ benefit\ \$575|folk\ pass\ benefits\ \$575|folk\ pass\ benefit\ twice\ a\ month|folk\ pass\ benefits\ twice\ a\ month|folk\ pass\ benefit\ twice\ a\ year|folk\ pass\ benefits\ twice\ a\ year|folk\ pass\ benefit\ once\ a\ month|folk\ pass\ benefits\ once\ a\ month|folk\ pass\ benefit\ once\ a\ year|folk\ pass\ benefits\ once\ a\ year|folk\ pass\ benefit\.\.|folk\ pass\ benefits\.\.|free\ folk\-pass\ benefit|free\ folk\-pass\ benefits|includes\ folk\-pass\ benefit|includes\ folk\-pass\ benefits|with\ folk\-pass\ benefit|with\ folk\-pass\ benefits|our\ folk\-pass\ benefit|our\ folk\-pass\ benefits|your\ folk\-pass\ benefit|your\ folk\-pass\ benefits|a\ folk\-pass\ benefits|the\ folk\-pass\ benefit|monthly\ folk\-pass\ benefit|monthly\ folk\-pass\ benefits|annual\ folk\-pass\ benefit|annual\ folk\-pass\ benefits|generous\ folk\-pass\ benefit|generous\ folk\-pass\ benefits|paid\ folk\-pass\ benefit|paid\ folk\-pass\ benefits|folk\-pass\ benefits\ for\ employees|folk\-pass\ benefits\ for\ all\ staff|folk\-pass\ benefits\ for\ all\ employees|folk\-pass\ benefits\ for\ team|folk\-pass\ benefit\ for\ volunteers|folk\-pass\ benefits\ for\ volunteers|folk\-pass\ benefit\ for\ workers|folk\-pass\ benefits\ for\ workers|folk\-pass\ benefit\ for\ everyone|folk\-pass\ benefits\ for\ everyone|folk\-pass\ benefit\ for\ team\ members|folk\-pass\ benefits\ for\ team\ members|folk\-pass\ benefit\ for\ colleagues|folk\-pass\ benefits\ for\ colleagues|folk\-pass\ benefit\ for\ contractors|folk\-pass\ benefits\ for\ contractors|folk\-pass\ benefit\ for\ interns|folk\-pass\ benefits\ for\ interns|folk\-pass\ benefit\ package|folk\-pass\ benefits\ package|folk\-pass\ benefit\ scheme|folk\-pass\ benefits\ scheme|folk\-pass\ benefit\ policy|folk\-pass\ benefits\ policy|folk\-pass\ benefit\ perk|folk\-pass\ benefits\ perk|folk\-pass\ benefit\ options|folk\-pass\ benefits\ options|folk\ pass\ benefit\ \$3500|folk\ pass\ benefits\ \$3500|folk\ pass\ benefit\ worth\ \$3500|folk\ pass\ benefits\ worth\ \$3500|folk\ pass\ benefit\ up\ to\ \$3500|folk\ pass\ benefits\ up\ to\ \$3500|folk\ pass\ benefit\ \$625|folk\ pass\ benefits\ \$625|folk\ pass\ benefit\ \$675|folk\ pass\ benefits\ \$675|folk\ pass\ benefit\ for\ stepparents|folk\ pass\ benefits\ for\ stepparents|folk\ pass\ benefit\ for\ stepmothers|folk\ pass\ benefits\ for\ stepmothers|folk\ pass\ benefit\ for\ stepfathers|folk\ pass\ benefits\ for\ stepfathers|folk\ pass\ benefit\ for\ godparents|folk\ pass\ benefits\ for\ godparents|folk\ pass\ benefit\ for\ godmothers|folk\ pass\ benefits\ for\ godmothers|folk\ pass\ benefit\ for\ godfathers|folk\ pass\ benefits\ for\ godfathers|folk\ pass\ benefit\ for\ boyfriends|folk\ pass\ benefits\ for\ boyfriends|folk\ pass\ benefit\ for\ girlfriends|folk\ pass\ benefits\ for\ girlfriends|folk\ pass\ benefit\ marketplace|folk\ pass\ benefits\ marketplace|folk\ pass\ benefit\ store|folk\ pass\ benefits\ store|folk\ pass\ benefit\ shop|folk\ pass\ benefits\ shop|folk\ pass\ benefit\ catalog|folk\ pass\ benefits\ catalog|folk\ pass\ benefit\ catalogue|folk\ pass\ benefits\ catalogue|folk\ pass\ benefit\ directory|folk\ pass\ benefits\ directory|folk\ pass\ benefit\ guide|folk\ pass\ benefits\ guide|folk\ pass\ benefit\ handbook|folk\ pass\ benefits\ handbook|folk\ pass\ benefit\ every\ other\ month|folk\ pass\ benefits\ every\ other\ month|folk\ pass\ benefit\ every\ other\ year|folk\ pass\ benefits\ every\ other\ year|folk\ pass\ benefit\ every\ other\ week|folk\ pass\ benefits\ every\ other\ week|folk\ pass\ benefit\ twice\ weekly|folk\ pass\ benefits\ twice\ weekly|folk\ pass\ benefit\ twice\ monthly|folk\ pass\ benefits\ twice\ monthly|folk\ pass\ benefit\ twice\ yearly|folk\ pass\ benefits\ twice\ yearly|folk\ pass\ benefit\ once\ weekly|folk\ pass\ benefits\ once\ weekly|folk\ pass\ benefits\.\.\.|"folk\ pass\ benefit"|"folk\ pass\ benefits"|'folk\ pass\ benefit'|'folk\ pass\ benefits'|“folk\ pass\ benefit”|“folk\ pass\ benefits”|‘folk\ pass\ benefit’|‘folk\ pass\ benefits’|\[folk\ pass\ benefit\]|\[folk\ pass\ benefits\]|\{folk\ pass\ benefit\}|\{folk\ pass\ benefits\}|«folk\ pass\ benefit»|«folk\ pass\ benefits»|\(folk\ pass\ benefit|\(folk\ pass\ benefits|\[folk\ pass\ benefit|\[folk\ pass\ benefits|folk​\ pass\ benefit|folk​\ pass\ benefits|folk\ pass\ bene​fit|folk\ pass\ bene​fits|folk‌\ pass\ benefit|folk‌\ pass\ benefits|folk\ pass\ bene‌fit|folk\ pass\ bene‌fits|folk‍\ pass\ benefit|folk‍\ pass\ benefits|folk\ pass\ bene‍fit|folk\ pass\ bene‍fits|folk­\ pass\ benefit|folk­\ pass\ benefits|folk\ pass\ bene­fit|folk\ pass\ bene­fits|folk⁠\ pass\ benefit|folk⁠\ pass\ benefits|folk\ pass\ bene⁠fit|folk\ pass\ bene⁠fits|folk﻿\ pass\ benefit|folk﻿\ pass\ benefits|folk\ pass\ bene﻿fit|folk\ pass\ bene﻿fits|folk\ pass\ benefit\ \&\ perks|folk\ pass\ benefits\ \&\ perks|folk\ pass\ benefit\ \+\ perks|folk\ pass\ benefits\ \+\ perks|folk\ pass\ benefit\ \&\ benefits|folk\ pass\ benefits\ \&\ benefits|folk\ pass\ benefit\ \+\ benefits|folk\ pass\ benefits\ \+\ benefits|folk\ pass\ benefit\ \&\ extras|folk\ pass\ benefits\ \&\ extras|folk\ pass\ benefit\ \+\ extras|folk\ pass\ benefits\ \+\ extras|plus\ folk\ pass\ benefit|plus\ folk\ pass\ benefits|plus\ folk\ pass\ benefit\ program|plus\ folk\ pass\ benefits\ program|also\ folk\ pass\ benefit|also\ folk\ pass\ benefits|also\ folk\ pass\ benefit\ program|also\ folk\ pass\ benefits\ program|our\ folk\ pass\ benefit\ scheme|our\ folk\ pass\ benefits\ scheme|our\ folk\ pass\ benefit\ perk|our\ folk\ pass\ benefits\ perk|your\ folk\ pass\ benefits\ program|your\ folk\ pass\ benefits\ plan|your\ folk\ pass\ benefit\ package|your\ folk\ pass\ benefits\ package|your\ folk\ pass\ benefit\ scheme|your\ folk\ pass\ benefits\ scheme|your\ folk\ pass\ benefit\ perk|your\ folk\ pass\ benefits\ perk|the\ folk\ pass\ benefits\ program|the\ folk\ pass\ benefits\ scheme|the\ folk\ pass\ benefits\ perk|a\ folk\ pass\ benefits\ scheme|a\ folk\ pass\ benefits\ perk|free\ folk\ pass\ benefit\ package|free\ folk\ pass\ benefits\ package|free\ folk\ pass\ benefit\ scheme|free\ folk\ pass\ benefits\ scheme|free\ folk\ pass\ benefit\ perk|free\ folk\ pass\ benefits\ perk|staff\ folk\ pass\ benefits\ program|staff\ folk\ pass\ benefit\ plan|staff\ folk\ pass\ benefits\ plan|staff\ folk\ pass\ benefit\ package|staff\ folk\ pass\ benefits\ package|staff\ folk\ pass\ benefit\ scheme|staff\ folk\ pass\ benefits\ scheme|staff\ folk\ pass\ benefit\ perk|staff\ folk\ pass\ benefits\ perk|employee\ folk\ pass\ benefits\ plan|employee\ folk\ pass\ benefit\ package|employee\ folk\ pass\ benefits\ package|employee\ folk\ pass\ benefit\ scheme|employee\ folk\ pass\ benefits\ scheme|employee\ folk\ pass\ benefit\ perk|employee\ folk\ pass\ benefits\ perk|monthly\ folk\ pass\ benefit\ scheme|monthly\ folk\ pass\ benefits\ scheme|monthly\ folk\ pass\ benefit\ perk|monthly\ folk\ pass\ benefits\ perk|annual\ folk\ pass\ benefits\ program|annual\ folk\ pass\ benefits\ plan|annual\ folk\ pass\ benefits\ package|annual\ folk\ pass\ benefit\ scheme|annual\ folk\ pass\ benefits\ scheme|annual\ folk\ pass\ benefit\ perk|annual\ folk\ pass\ benefits\ perk|generous\ folk\ pass\ benefits\ plan|generous\ folk\ pass\ benefits\ package|generous\ folk\ pass\ benefit\ scheme|generous\ folk\ pass\ benefits\ scheme|generous\ folk\ pass\ benefit\ perk|generous\ folk\ pass\ benefits\ perk|paid\ folk\ pass\ benefit\ program|paid\ folk\ pass\ benefits\ program|paid\ folk\ pass\ benefit\ plan|paid\ folk\ pass\ benefits\ plan|paid\ folk\ pass\ benefit\ package|paid\ folk\ pass\ benefits\ package|paid\ folk\ pass\ benefit\ scheme|paid\ folk\ pass\ benefits\ scheme|paid\ folk\ pass\ benefit\ perk|paid\ folk\ pass\ benefits\ perk|includes\ folk\ pass\ benefits\ program|includes\ folk\ pass\ benefit\ plan|includes\ folk\ pass\ benefits\ plan|includes\ folk\ pass\ benefit\ package|includes\ folk\ pass\ benefits\ package|includes\ folk\ pass\ benefit\ scheme|includes\ folk\ pass\ benefits\ scheme|includes\ folk\ pass\ benefit\ perk|includes\ folk\ pass\ benefits\ perk|with\ folk\ pass\ benefit\ program|with\ folk\ pass\ benefits\ program|with\ folk\ pass\ benefit\ plan|with\ folk\ pass\ benefits\ plan|with\ folk\ pass\ benefit\ package|with\ folk\ pass\ benefits\ package|with\ folk\ pass\ benefit\ scheme|with\ folk\ pass\ benefits\ scheme|with\ folk\ pass\ benefit\ perk|with\ folk\ pass\ benefits\ perk|folk\ pass\ benefit\ for\ fiances|folk\ pass\ benefits\ for\ fiances|folk\ pass\ benefit\ for\ fiancees|folk\ pass\ benefits\ for\ fiancees|folk\ pass\ benefit\ for\ roommates|folk\ pass\ benefits\ for\ roommates|folk\ pass\ benefit\ for\ housemates|folk\ pass\ benefits\ for\ housemates|folk\ pass\ benefit\ for\ neighbors|folk\ pass\ benefits\ for\ neighbors|folk\ pass\ benefit\ for\ neighbours|folk\ pass\ benefits\ for\ neighbours|folk\ pass\ benefit\ for\ guests|folk\ pass\ benefits\ for\ guests|folk\ pass\ benefit\ for\ visitors|folk\ pass\ benefits\ for\ visitors|folk\ pass\ benefit\ lounge|folk\ pass\ benefits\ lounge|folk\ pass\ benefit\ room|folk\ pass\ benefits\ room|folk\ pass\ benefit\ space|folk\ pass\ benefits\ space|folk\ pass\ benefit\ area|folk\ pass\ benefits\ area|folk\ pass\ benefit\ zone|folk\ pass\ benefits\ zone|folk\ pass\ benefit\ corner|folk\ pass\ benefits\ corner|folk\ pass\ benefit\ hub|folk\ pass\ benefits\ hub|folk\ pass\ benefit\ club|folk\ pass\ benefits\ club|folk\ pass\ benefit\ \$4000|folk\ pass\ benefits\ \$4000|folk\ pass\ benefit\ worth\ \$4000|folk\ pass\ benefits\ worth\ \$4000|folk\ pass\ benefit\ up\ to\ \$4000|folk\ pass\ benefits\ up\ to\ \$4000|folk\ pass\ benefit\ \$725|folk\ pass\ benefits\ \$725|folk\ pass\ benefit\ \$775|folk\ pass\ benefits\ \$775|folk\ pass\ benefit\ every\ fortnight|folk\ pass\ benefits\ every\ fortnight|folk\ pass\ benefit\ fortnightly|folk\ pass\ benefits\ fortnightly|folk\ pass\ benefit\ biweekly|folk\ pass\ benefits\ biweekly|folk\ pass\ benefit\ every\ two\ weeks|folk\ pass\ benefits\ every\ two\ weeks|folk\ pass\ benefit\ every\ two\ months|folk\ pass\ benefits\ every\ two\ months|folk\ pass\ benefit\~|folk\ pass\ benefits\~|folk\ pass\ benefit\*|folk\ pass\ benefits\*|folk\ pass\ benefit\ for\ landlords|folk\ pass\ benefits\ for\ landlords|folk\ pass\ benefit\ for\ landladies|folk\ pass\ benefits\ for\ landladies|folk\ pass\ benefit\ for\ tenants|folk\ pass\ benefits\ for\ tenants|folk\ pass\ benefit\ for\ renters|folk\ pass\ benefits\ for\ renters|folk\ pass\ benefit\ for\ homeowners|folk\ pass\ benefits\ for\ homeowners|folk\ pass\ benefit\ for\ residents|folk\ pass\ benefits\ for\ residents|folk\ pass\ benefit\ for\ occupants|folk\ pass\ benefits\ for\ occupants|folk\ pass\ benefit\ for\ dwellers|folk\ pass\ benefits\ for\ dwellers|folk\ pass\ benefit\ for\ lodgers|folk\ pass\ benefits\ for\ lodgers|folk\ pass\ benefit\ for\ boarders|folk\ pass\ benefits\ for\ boarders|folk\ pass\ benefit\ arena|folk\ pass\ benefits\ arena|folk\ pass\ benefit\ stadium|folk\ pass\ benefits\ stadium|folk\ pass\ benefit\ venue|folk\ pass\ benefits\ venue|folk\ pass\ benefit\ campus|folk\ pass\ benefits\ campus|folk\ pass\ benefit\ facility|folk\ pass\ benefits\ facility|folk\ pass\ benefit\ complex|folk\ pass\ benefits\ complex|folk\ pass\ benefit\ pavilion|folk\ pass\ benefits\ pavilion|folk\ pass\ benefit\ terrace|folk\ pass\ benefits\ terrace|folk\ pass\ benefit\ balcony|folk\ pass\ benefits\ balcony|folk\ pass\ benefit\ deck|folk\ pass\ benefits\ deck|folk\ pass\ benefit\ patio|folk\ pass\ benefits\ patio|folk\ pass\ benefit\ \$4500|folk\ pass\ benefits\ \$4500|folk\ pass\ benefit\ worth\ \$4500|folk\ pass\ benefits\ worth\ \$4500|folk\ pass\ benefit\ up\ to\ \$4500|folk\ pass\ benefits\ up\ to\ \$4500|folk\ pass\ benefit\ \$825|folk\ pass\ benefits\ \$825|folk\ pass\ benefit\ \$875|folk\ pass\ benefits\ \$875|folk\ pass\ benefit\ each\ quarter|folk\ pass\ benefits\ each\ quarter|folk\ pass\ benefit\ per\ quarter|folk\ pass\ benefits\ per\ quarter|folk\ pass\ benefit\ every\ semester|folk\ pass\ benefits\ every\ semester|folk\ pass\ benefit\ each\ semester|folk\ pass\ benefits\ each\ semester|folk\ pass\ benefit\ per\ semester|folk\ pass\ benefits\ per\ semester|folk\ pass\ benefit\ every\ trimester|folk\ pass\ benefits\ every\ trimester|folk\ pass\ benefit\^|folk\ pass\ benefits\^|folk\ pass\ benefit\#|folk\ pass\ benefits\#|folk\ pass\ benefit@|folk\ pass\ benefits@|•folk\ pass\ benefit|•folk\ pass\ benefits|\*\ folk\ pass\ benefit|\*\ folk\ pass\ benefits|>\ folk\ pass\ benefit|>\ folk\ pass\ benefits|—\ folk\ pass\ benefit|—\ folk\ pass\ benefits|–\ folk\ pass\ benefit|–\ folk\ pass\ benefits|enjoy\ folk\ pass\ benefit|enjoy\ folk\ pass\ benefits|enjoy\ folk\ pass\ benefit\ program|enjoy\ folk\ pass\ benefits\ program|get\ folk\ pass\ benefit|get\ folk\ pass\ benefits|get\ folk\ pass\ benefit\ program|get\ folk\ pass\ benefits\ program|receive\ folk\ pass\ benefit|receive\ folk\ pass\ benefits|receive\ folk\ pass\ benefit\ program|receive\ folk\ pass\ benefits\ program|offering\ folk\ pass\ benefit|offering\ folk\ pass\ benefits|offering\ folk\ pass\ benefit\ program|offering\ folk\ pass\ benefits\ program|providing\ folk\ pass\ benefit|providing\ folk\ pass\ benefits|providing\ folk\ pass\ benefit\ program|providing\ folk\ pass\ benefits\ program|featuring\ folk\ pass\ benefit|featuring\ folk\ pass\ benefits|featuring\ folk\ pass\ benefit\ program|featuring\ folk\ pass\ benefits\ program|folk\ pass\ benefit\ \&\ rewards|folk\ pass\ benefits\ \&\ rewards|folk\ pass\ benefit\ \+\ rewards|folk\ pass\ benefits\ \+\ rewards|folk\ pass\ benefit\ \&\ savings|folk\ pass\ benefits\ \&\ savings|folk\ pass\ benefit\ \+\ savings|folk\ pass\ benefits\ \+\ savings|folk\ pass\ benefit\ \&\ discounts|folk\ pass\ benefits\ \&\ discounts|folk\ pass\ benefit\ \+\ discounts|folk\ pass\ benefits\ \+\ discounts|‹folk\ pass\ benefit›|‹folk\ pass\ benefits›|„folk\ pass\ benefit“|„folk\ pass\ benefits“|〈folk\ pass\ benefit〉|〈folk\ pass\ benefits〉|​folk\ pass\ benefit|​folk\ pass\ benefits|folk\ pass\ benefit​|folk\ pass\ benefits​|⁠folk\ pass\ benefit|⁠folk\ pass\ benefits|folk\ pass\ benefit⁠|folk\ pass\ benefits⁠|﻿folk\ pass\ benefit|﻿folk\ pass\ benefits|folk\ pass\ benefit﻿|folk\ pass\ benefits﻿|great\ folk\ pass\ benefit|great\ folk\ pass\ benefits|great\ folk\ pass\ benefit\ program|discounted\ folk\ pass\ benefit|discounted\ folk\ pass\ benefits|discounted\ folk\ pass\ benefit\ program|employer\-paid\ folk\ pass\ benefit|employer\-paid\ folk\ pass\ benefits|employer\-paid\ folk\ pass\ benefit\ program|company\-paid\ folk\ pass\ benefit|company\-paid\ folk\ pass\ benefits|company\-paid\ folk\ pass\ benefit\ program|exclusive\ folk\ pass\ benefit|exclusive\ folk\ pass\ benefits|exclusive\ folk\ pass\ benefit\ program|premium\ folk\ pass\ benefit|premium\ folk\ pass\ benefits|premium\ folk\ pass\ benefit\ program|folk\ pass\ benefit\ after\ probation|folk\ pass\ benefits\ after\ probation|folk\ pass\ benefit\ for\ part\-time\ employees|folk\ pass\ benefits\ for\ part\-time\ employees|folk\ pass\ benefit\ for\ full\-time\ employees|folk\ pass\ benefits\ for\ full\-time\ employees|folk\ pass\ benefit\?\?|folk\ pass\ benefits\?\?|folk\ pass\ benefits!\?|folk\ pass\ benefit\ for\ customers|folk\ pass\ benefits\ for\ customers|folk\ pass\ benefit\ for\ clients|folk\ pass\ benefits\ for\ clients|folk\ pass\ benefits\ for\ members|folk\ pass\ benefit\ for\ subscribers|folk\ pass\ benefits\ for\ subscribers|folk\ pass\ benefit\ for\ patrons|folk\ pass\ benefits\ for\ patrons|folk\ pass\ benefit\ for\ shoppers|folk\ pass\ benefits\ for\ shoppers|folk\ pass\ benefit\ for\ buyers|folk\ pass\ benefits\ for\ buyers|folk\ pass\ benefit\ for\ users|folk\ pass\ benefits\ for\ users|folk\ pass\ benefit\ studio|folk\ pass\ benefits\ studio|folk\ pass\ benefit\ gymnasium|folk\ pass\ benefits\ gymnasium|folk\ pass\ benefit\ courtyard|folk\ pass\ benefits\ courtyard|folk\ pass\ benefit\ garden|folk\ pass\ benefits\ garden|folk\ pass\ benefit\ rooftop|folk\ pass\ benefits\ rooftop|folk\ pass\ benefit\ clubhouse|folk\ pass\ benefits\ clubhouse|folk\ pass\ benefit\ lodge|folk\ pass\ benefits\ lodge|folk\ pass\ benefit\ resort|folk\ pass\ benefits\ resort|folk\ pass\ benefit\ \$5000|folk\ pass\ benefits\ \$5000|folk\ pass\ benefit\ worth\ \$5000|folk\ pass\ benefits\ worth\ \$5000|folk\ pass\ benefit\ up\ to\ \$5000|folk\ pass\ benefits\ up\ to\ \$5000|folk\ pass\ benefit\ \$925|folk\ pass\ benefits\ \$925|folk\ pass\ benefit\ \$975|folk\ pass\ benefits\ \$975|folk\ pass\ benefit\ per\ annum|folk\ pass\ benefits\ per\ annum|folk\ pass\ benefit\ each\ trimester|folk\ pass\ benefits\ each\ trimester|folk\ pass\ benefit\ per\ trimester|folk\ pass\ benefits\ per\ trimester|folk\ pass\ benefit\ every\ academic\ year|folk\ pass\ benefits\ every\ academic\ year|folk\ pass\ benefit\ each\ academic\ year|folk\ pass\ benefits\ each\ academic\ year|claim\ folk\ pass\ benefit|claim\ folk\ pass\ benefits|redeem\ folk\ pass\ benefit|redeem\ folk\ pass\ benefits|unlock\ folk\ pass\ benefit|unlock\ folk\ pass\ benefits|access\ folk\ pass\ benefit|access\ folk\ pass\ benefits|explore\ folk\ pass\ benefit|explore\ folk\ pass\ benefits|discover\ folk\ pass\ benefit|discover\ folk\ pass\ benefits|folk\ pass\ benefit\ \&\ bonuses|folk\ pass\ benefits\ \&\ bonuses|folk\ pass\ benefit\ \+\ bonuses|folk\ pass\ benefits\ \+\ bonuses|folk\ pass\ benefit\ \&\ offers|folk\ pass\ benefits\ \&\ offers|folk\ pass\ benefit\ \+\ offers|folk\ pass\ benefits\ \+\ offers|folk\ pass\ benefit\ \&\ deals|folk\ pass\ benefits\ \&\ deals|folk\ pass\ benefit\ \+\ deals|folk\ pass\ benefits\ \+\ deals|《folk\ pass\ benefit》|《folk\ pass\ benefits》|「folk\ pass\ benefit」|「folk\ pass\ benefits」|【folk\ pass\ benefit】|【folk\ pass\ benefits】|folk\ pass\ benefit%|folk\ pass\ benefits%|amazing\ folk\ pass\ benefit|amazing\ folk\ pass\ benefits|amazing\ folk\ pass\ benefit\ program|wonderful\ folk\ pass\ benefit|wonderful\ folk\ pass\ benefits|wonderful\ folk\ pass\ benefit\ program|outstanding\ folk\ pass\ benefit|outstanding\ folk\ pass\ benefits|outstanding\ folk\ pass\ benefit\ program|exceptional\ folk\ pass\ benefit|exceptional\ folk\ pass\ benefits|exceptional\ folk\ pass\ benefit\ program|special\ folk\ pass\ benefit|special\ folk\ pass\ benefits|special\ folk\ pass\ benefit\ program|unique\ folk\ pass\ benefit|unique\ folk\ pass\ benefits|unique\ folk\ pass\ benefit\ program|\$200\ folk\ pass\ benefit|\$200\ folk\ pass\ benefits|\$500\ folk\ pass\ benefit|\$500\ folk\ pass\ benefits|folk\ pass\ benefit\ up\ to\ \$500|folk\ pass\ benefits\ up\ to\ \$500|folk\ pass\ benefit\ on\ fridays|folk\ pass\ benefits\ on\ fridays|folk\ pass\ benefit\ on\ weekends|folk\ pass\ benefits\ on\ weekends|folk\ pass\ benefit\ every\ friday|folk\ pass\ benefit\ each\ friday|folk\ pass\ benefit\ for\ athletes|folk\ pass\ benefits\ for\ athletes|folk\ pass\ benefit\ for\ players|folk\ pass\ benefits\ for\ players|folk\ pass\ benefit\ for\ coaches|folk\ pass\ benefits\ for\ coaches|folk\ pass\ benefit\ for\ referees|folk\ pass\ benefits\ for\ referees|folk\ pass\ benefit\ for\ spectators|folk\ pass\ benefits\ for\ spectators|folk\ pass\ benefit\ for\ fans|folk\ pass\ benefits\ for\ fans|folk\ pass\ benefit\ for\ supporters|folk\ pass\ benefits\ for\ supporters|folk\ pass\ benefit\ field|folk\ pass\ benefits\ field|folk\ pass\ benefit\ court|folk\ pass\ benefits\ court|folk\ pass\ benefit\ pitch|folk\ pass\ benefits\ pitch|folk\ pass\ benefit\ rink|folk\ pass\ benefits\ rink|folk\ pass\ benefit\ pool|folk\ pass\ benefits\ pool|folk\ pass\ benefit\ track|folk\ pass\ benefits\ track|folk\ pass\ benefit\ trail|folk\ pass\ benefits\ trail|folk\ pass\ benefit\ beach|folk\ pass\ benefits\ beach|folk\ pass\ benefit\ \$5500|folk\ pass\ benefits\ \$5500|folk\ pass\ benefit\ worth\ \$5500|folk\ pass\ benefits\ worth\ \$5500|folk\ pass\ benefit\ up\ to\ \$5500|folk\ pass\ benefits\ up\ to\ \$5500|folk\ pass\ benefit\ \$1025|folk\ pass\ benefits\ \$1025|folk\ pass\ benefit\ \$1075|folk\ pass\ benefits\ \$1075|folk\ pass\ benefit\ each\ season|folk\ pass\ benefits\ each\ season|folk\ pass\ benefit\ per\ season|folk\ pass\ benefits\ per\ season|folk\ pass\ benefit\ every\ term|folk\ pass\ benefits\ every\ term|folk\ pass\ benefit\ each\ term|folk\ pass\ benefits\ each\ term|folk\ pass\ benefit\ per\ term|folk\ pass\ benefits\ per\ term|join\ folk\ pass\ benefit|join\ folk\ pass\ benefits|try\ folk\ pass\ benefit|try\ folk\ pass\ benefits|book\ folk\ pass\ benefit|book\ folk\ pass\ benefits|reserve\ folk\ pass\ benefit|reserve\ folk\ pass\ benefits|schedule\ folk\ pass\ benefit|schedule\ folk\ pass\ benefits|attend\ folk\ pass\ benefit|attend\ folk\ pass\ benefits|folk\ pass\ benefit\ \&\ prizes|folk\ pass\ benefits\ \&\ prizes|folk\ pass\ benefit\ \+\ prizes|folk\ pass\ benefits\ \+\ prizes|folk\ pass\ benefit\ \&\ gifts|folk\ pass\ benefits\ \&\ gifts|folk\ pass\ benefit\ \+\ gifts|folk\ pass\ benefits\ \+\ gifts|folk\ pass\ benefit\ \&\ treats|folk\ pass\ benefits\ \&\ treats|folk\ pass\ benefit\ \+\ treats|folk\ pass\ benefits\ \+\ treats|〔folk\ pass\ benefit〕|〔folk\ pass\ benefits〕|『folk\ pass\ benefit』|『folk\ pass\ benefits』|folk\ pass\ benefit_|folk\ pass\ benefits_|folk\ pass\ benefit>|folk\ pass\ benefits>|our\ weekly\ folk\ pass\ benefit|our\ weekly\ folk\ pass\ benefits|our\ monthly\ folk\ pass\ benefit|our\ monthly\ folk\ pass\ benefits|folk\ pass\ benefits\ of\ \$75|weekly\ folk\ pass\ benefits\ package|folk\ pass\ benefit\ for\ casual\ staff|folk\ pass\ benefits\ for\ casual\ staff|folk\ pass\ benefit\ for\ agency\ staff|folk\ pass\ benefits\ for\ agency\ staff|folk\ pass\ benefit\ for\ associates|folk\ pass\ benefits\ for\ associates|folk\ pass\ benefit\ for\ consultants|folk\ pass\ benefits\ for\ consultants|folk\ pass\ benefit\ for\ bar\ staff|folk\ pass\ benefits\ for\ bar\ staff|folk\ pass\ benefit\ for\ leadership|folk\ pass\ benefits\ for\ leadership|folk\ pass\ benefit\ for\ supervisors|folk\ pass\ benefits\ for\ supervisors|folk\ pass\ benefit\ of\ 200\ dollars|folk\ pass\ benefits\ of\ 200\ dollars|folk\ pass\ benefit\ for\ employees\ only|folk\ pass\ benefits\ for\ employees\ only|folk\ pass\ benefit\ up\ to\ \$50|folk\ pass\ benefits\ up\ to\ \$50|folk\ pass\ benefit\ \$50|folk\ pass\ benefits\ \$50|folk\ pass\ benefit\ \-\ free|folk\ pass\ benefits\ \-\ free|folk\ pass\ benefit\ starting\ now|folk\ pass\ benefits\ starting\ now|unlimited\ folk\ pass\ benefit|unlimited\ folk\ pass\ benefits|unlimited\ folk\ pass\ benefit\ program|full\ folk\ pass\ benefit|full\ folk\ pass\ benefits|full\ folk\ pass\ benefit\ program|comprehensive\ folk\ pass\ benefit|comprehensive\ folk\ pass\ benefits|comprehensive\ folk\ pass\ benefit\ program|onsite\ folk\ pass\ benefit|onsite\ folk\ pass\ benefits|onsite\ folk\ pass\ benefit\ program|on\-site\ folk\ pass\ benefit|on\-site\ folk\ pass\ benefits|on\-site\ folk\ pass\ benefit\ program|folk\ pass\ benefit\ programme|folk\ pass\ benefits\ programme|folk\ pass\ benefit\ programmes|folk\ pass\ benefit\ \(annual\)|folk\ pass\ benefits\ \(annual\)|folk\ pass\ benefit\ covered|folk\ pass\ benefits\ covered|folk\ pass\ benefit\ upon\ joining|folk\ pass\ benefits\ upon\ joining|folk\ pass\ benefit\ on\ joining|folk\ pass\ benefit\ when\ you\ join|folk\ pass\ benefit\ program:|folk\ pass\ benefit\ program\?|folk\ pass\ benefits\ program:|\*\*folk\ pass\ benefit\ program\*\*|\*folk\ pass\ benefit\ program\*|folk\ pass\ benefit\ deals|folk\ pass\ benefit\ offers|folk\ pass\ benefits\ deals|folk\ pass\ benefits\ offers|folk\ pass\ benefit\ included\?|folk\ pass\ benefits\ included\?|folk\ passes\ benefit|folk\ passes\ benefits|folk\ pass\ benefit\ guaranteed|folk\ pass\ benefits\ guaranteed|folk\ pass\ benefit\ on\ us|folk\ pass\ benefits\ on\ us|folk\ pass\ benefit\ too|folk\ pass\ benefits\ too|folk\ pass\ benefit\ in\ pay|folk\ pass\ benefits\ in\ pay|folk\ pass\ benefit\ \(level\ 2\)|folk\ pass\ benefits\ \(level\ 2\)|folk\ pass\ benefit\ level\ 2|folk\ pass\ benefits\ level\ 2|folk\ pass\ benefit\ \(level\ 3\)|folk\ pass\ benefit\ level\ 3|folk\ pass\ benefit\ \(optional\)|folk\ pass\ benefits\ \(optional\)|folk\ pass\ benefit\ \(voluntary\)|folk\ pass\ benefits\ \(voluntary\)|folk\ pass\ benefit\ \(elective\)|folk\ pass\ benefits\ \(elective\)|folk\ pass\ benefit\ \(extra\)|folk\ pass\ benefits\ \(extra\)|folk\ pass\ benefit\ \(bonus\)|folk\ pass\ benefits\ \(bonus\)|folk\ pass\ benefit\ \(additional\)|folk\ pass\ benefits\ \(additional\)|folk\ pass\ benefit\ \(available\)|folk\ pass\ benefits\ \(available\)|folk\ pass\ benefit\ \(offered\)|folk\ pass\ benefits\ \(offered\)|folk\ pass\ benefit\ \(provided\)|folk\ pass\ benefits\ \(provided\)|folk\ pass\ benefit\ \(complimentary\)|folk\ pass\ benefits\ \(complimentary\)|folk\ pass\ benefit\ \(free\ of\ charge\)|folk\ pass\ benefits\ \(free\ of\ charge\)|folk\ pass\ benefit\ \(at\ no\ cost\)|folk\ pass\ benefits\ \(at\ no\ cost\)|folk\ pass\ benefit\ \(where\ applicable\)|folk\ pass\ benefits\ \(where\ applicable\)|folk\ pass\ benefit\ \(subject\ to\ availability\)|folk\ pass\ benefits\ \(subject\ to\ availability\)|folk\ pass\ benefit\ \(terms\ apply\)|folk\ pass\ benefits\ \(terms\ apply\)|folk\ pass\ benefit\ optional|folk\ pass\ benefits\ optional|optional\ folk\ pass\ benefit|optional\ folk\ pass\ benefits|folk\ pass\ optional\ benefit|folk\ pass\ optional\ benefits|folk\ pass\ benefit\ as\ an\ extra|folk\ pass\ benefits\ as\ an\ extra|folk\ pass\ benefit\ as\ a\ bonus|folk\ pass\ benefits\ as\ a\ bonus|folk\ pass\ benefit\ where\ applicable|folk\ pass\ benefits\ where\ applicable|folk\ pass\ benefit\ subject\ to\ availability|folk\ pass\ benefits\ subject\ to\ availability|folk\ pass\ benefit\ terms\ apply|folk\ pass\ benefits\ terms\ apply|folk\ pass\ benefit\ at\ no\ extra\ cost|folk\ pass\ benefits\ at\ no\ extra\ cost|folk\ pass\ benefit\ free\ of\ charge|folk\ pass\ benefits\ free\ of\ charge|folk\ pass\ benefit\ at\ no\ charge|folk\ pass\ benefits\ at\ no\ charge|folk\ pass\ benefit\ as\ part\ of\ compensation|folk\ pass\ benefits\ as\ part\ of\ compensation|folk\ pass\ benefit\ available\ now|folk\ pass\ benefits\ available\ now|folk\ pass\ benefit\ to\ employees|folk\ pass\ benefits\ to\ employees|folk\ pass\ benefit\ offering|folk\ pass\ benefits\ offering|folk\ pass\ benefit\ as\ well|folk\ pass\ benefits\ as\ well|folk\ pass\ benefit\ daily|folk\ pass\ benefits\ daily|folk\ pass\ benefit\ at\ work|folk\ pass\ benefits\ at\ work|folk\ pass\ benefit\ on\ site|folk\ pass\ benefits\ on\ site|folk\ pass\ benefit\ program\ at\ work|folk\ pass\ benefit\ program\ on\ site|folk\ pass\ benefit—included|folk\ pass\ benefits—included|folk\ pass\ benefit\ \&\ program|folk\ pass\ benefits\ \&\ program|folk\ pass\ benefit\ \(no\ cost\)|folk\ pass\ benefits\ \(no\ cost\)|folk\ pass\ benefit\ for\ the\ season|folk\ pass\ benefits\ for\ the\ season|folk\ pass\ benefit\ annual|folk\ pass\ benefits\ annual|eligible\ for\ folk\ pass\ benefit|eligible\ for\ folk\ pass\ benefits|folk\ pass\ benefit\ eligible|folk\ pass\ benefits\ eligible|free\ folk\ pass\ benefit\ \(optional\)|free\ folk\ pass\ benefits\ \(optional\)|folk\ pass\ benefit\ \(perk\)|folk\ pass\ benefits\ \(perk\)|folk\ pass\ benefit\ \(yearly\)|folk\ pass\ benefits\ \(yearly\)|folk\ pass\ benefit\ \(seasonal\)|folk\ pass\ benefits\ \(seasonal\)|folk\ pass\ benefit\ \(unlimited\)|folk\ pass\ benefits\ \(unlimited\)|folk\ pass\ benefit\ \(for\ all\)|folk\ pass\ benefits\ \(for\ all\)|folk\ pass\ benefit\ \(season\)|folk\ pass\ benefits\ \(season\)|folk\ pass\ benefit\ for\ cousin|folk\ pass\ benefits\ for\ cousin|folk\ pass\ benefit\ for\ son|folk\ pass\ benefits\ for\ son|folk\ pass\ benefit\ for\ daughter|folk\ pass\ benefits\ for\ daughter|folk\ pass\ benefit\ for\ brother|folk\ pass\ benefits\ for\ brother|folk\ pass\ benefit\ for\ sister|folk\ pass\ benefits\ for\ sister|folk\ pass\ benefit\ for\ husband|folk\ pass\ benefits\ for\ husband|folk\ pass\ benefit\ for\ wife|folk\ pass\ benefits\ for\ wife|folk\ pass\ benefit\ for\ niece|folk\ pass\ benefits\ for\ niece|folk\ pass\ benefit\ for\ nephew|folk\ pass\ benefits\ for\ nephew|folk\ pass\ benefit\ for\ uncle|folk\ pass\ benefits\ for\ uncle|folk\ pass\ benefit\ for\ aunt|folk\ pass\ benefits\ for\ aunt|folk\ pass\ benefit\ for\ grandchild|folk\ pass\ benefits\ for\ grandchild|folk\ pass\ benefit\ for\ sibling|folk\ pass\ benefits\ for\ sibling|folk\ pass\ benefit\ for\ parent|folk\ pass\ benefits\ for\ parent|folk\ pass\ benefit\ for\ mother|folk\ pass\ benefits\ for\ mother|folk\ pass\ benefit\ for\ father|folk\ pass\ benefits\ for\ father|folk\ pass\ benefit\ for\ child|folk\ pass\ benefits\ for\ child|folk\ pass\ benefit\ for\ spouse|folk\ pass\ benefits\ for\ spouse|folk\ pass\ benefit\ for\ partner|folk\ pass\ benefits\ for\ partner|folk\ pass\ benefit\ for\ dependent|folk\ pass\ benefits\ for\ dependent|folk\ pass\ benefit\ for\ retiree|folk\ pass\ benefits\ for\ retiree|folk\ pass\ benefit\ for\ veteran|folk\ pass\ benefits\ for\ veteran|folk\ pass\ benefit\ for\ senior|folk\ pass\ benefits\ for\ senior|folk\ pass\ benefit\ for\ grandparent|folk\ pass\ benefits\ for\ grandparent|folk\ pass\ benefit\ for\ toddler|folk\ pass\ benefits\ for\ toddler|folk\ pass\ benefit\ for\ infant|folk\ pass\ benefits\ for\ infant|folk\ pass\ benefit\ for\ baby|folk\ pass\ benefits\ for\ baby|folk\ pass\ benefit\ for\ teen|folk\ pass\ benefits\ for\ teen|folk\ pass\ benefit\ for\ teenager|folk\ pass\ benefits\ for\ teenager|folk\ pass\ benefit\ for\ adult|folk\ pass\ benefits\ for\ adult|folk\ pass\ benefit\ for\ woman|folk\ pass\ benefits\ for\ woman|folk\ pass\ benefit\ for\ man|folk\ pass\ benefits\ for\ man|folk\ pass\ benefit\ for\ girl|folk\ pass\ benefits\ for\ girl|folk\ pass\ benefit\ for\ boy|folk\ pass\ benefits\ for\ boy|folk\ pass\ benefit\ for\ your\ family|folk\ pass\ benefits\ for\ your\ family|folk\ pass\ benefit\ for\ family|folk\ pass\ benefits\ for\ family|folk\ pass\ benefit\ for\ your\ friends|folk\ pass\ benefits\ for\ your\ friends|folk\ pass\ benefit\ program\ included|folk\ pass\ benefits\ program\ included|folk\ pass\ benefit\ package\ included|folk\ pass\ benefits\ package\ included|folk\ pass\ benefit\ plan\ included|folk\ pass\ benefits\ plan\ included|folk\ pass\ benefit\ for\ coworkers|folk\ pass\ benefits\ for\ coworkers|folk\ pass\ benefit\ for\ co\-workers|folk\ pass\ benefits\ for\ co\-workers|folk\ pass\ benefit\ for\ coworker|folk\ pass\ benefits\ for\ coworker|folk\ pass\ benefit\ tomorrow|folk\ pass\ benefits\ tomorrow|folk\ pass\ benefit\ forever|folk\ pass\ benefits\ forever|folk\ pass\ benefit\ plus|folk\ pass\ benefits\ plus|folk\ pass\ benefit\ tonight|folk\ pass\ benefits\ tonight|folk\ pass\ benefit\ always|folk\ pass\ benefits\ always|folk\ pass\ benefit\ gym|folk\ pass\ benefits\ gym|folk\ pass\ benefit\ \(gym\)|folk\ pass\ benefits\ \(gym\)|folk\ pass\ benefit\ for\ friend|folk\ pass\ benefits\ for\ friend|folk\ pass\ benefit\ for\ friends|folk\ pass\ benefits\ for\ friends|folk\ pass\ benefit\ for\ grandma|folk\ pass\ benefits\ for\ grandma|folk\ pass\ benefit\ for\ grandpa|folk\ pass\ benefits\ for\ grandpa|folk\ pass\ benefit\ for\ roommate|folk\ pass\ benefits\ for\ roommate|folk\ pass\ benefit\ for\ boyfriend|folk\ pass\ benefits\ for\ boyfriend|folk\ pass\ benefit\ for\ girlfriend|folk\ pass\ benefits\ for\ girlfriend|folk\ pass\ benefit\ of\ \$650|folk\ pass\ benefits\ of\ \$650|folk\ pass\ benefit\ worth\ \$650|folk\ pass\ benefits\ worth\ \$650|folk\ pass\ benefit\ up\ to\ \$650|folk\ pass\ benefits\ up\ to\ \$650|folk\ pass\ benefit\ \$650|folk\ pass\ benefits\ \$650|folk\ pass\ benefit\ of\ \$750|folk\ pass\ benefits\ of\ \$750|folk\ pass\ benefit\ worth\ \$750|folk\ pass\ benefits\ worth\ \$750|folk\ pass\ benefit\ up\ to\ \$750|folk\ pass\ benefits\ up\ to\ \$750|folk\ pass\ benefit\ \$750|folk\ pass\ benefits\ \$750|folk\ pass\ benefit\ of\ \$850|folk\ pass\ benefits\ of\ \$850|folk\ pass\ benefit\ worth\ \$850|folk\ pass\ benefits\ worth\ \$850|folk\ pass\ benefit\ up\ to\ \$850|folk\ pass\ benefits\ up\ to\ \$850|folk\ pass\ benefit\ \$850|folk\ pass\ benefits\ \$850|folk\ pass\ benefit\ \(pool\)|folk\ pass\ benefits\ \(pool\)|folk\ pass\ benefit\ \(court\)|folk\ pass\ benefits\ \(court\)|folk\ pass\ benefit\ \(field\)|folk\ pass\ benefits\ \(field\)|folk\ pass\ benefit\ \(track\)|folk\ pass\ benefits\ \(track\)|folk\ pass\ benefit\ \(rink\)|folk\ pass\ benefits\ \(rink\)|folk\ pass\ benefit\ \(studio\)|folk\ pass\ benefits\ \(studio\)|folk\ pass\ benefit"|folk\ pass\ benefits"|folk\ pass\ benefit'|folk\ pass\ benefits'|folk\ pass\ benefit\]|folk\ pass\ benefits\]|folk\ pass\ benefit\}|folk\ pass\ benefits\}|folk\ pass\ benefit”|folk\ pass\ benefits”|folk\ pass\ benefit’|folk\ pass\ benefits’|folk\ pass\ benefit»|folk\ pass\ benefits»|employer\ folk\ pass\ benefit|employer\ folk\ pass\ benefits|folk\ pass\ benefit\ paid|folk\ pass\ benefits\ paid|folk\ pass\ benefit\ quarterly|folk\ pass\ benefits\ quarterly|folk\ pass\ benefit\ 2x\ a\ month|folk\ pass\ benefits\ 2x\ a\ month|folk\ pass\ benefit\ 2x\ per\ month|folk\ pass\ benefits\ 2x\ per\ month|folk\ pass\ benefit\ 2x\ monthly|folk\ pass\ benefits\ 2x\ monthly|\-\ folk\ pass\ benefit|\-\ folk\ pass\ benefits|•\ folk\ pass\ benefit|•\ folk\ pass\ benefits|·\ folk\ pass\ benefit|·\ folk\ pass\ benefits|folk\ pass\ benefit\ —|folk\ pass\ benefits\ —|folk\ pass\ benefit\ •|folk\ pass\ benefits\ •|folk\ pass\ benefit\ \(sauna\)|folk\ pass\ benefits\ \(sauna\)|folk\ pass\ benefit\ \(spa\)|folk\ pass\ benefits\ \(spa\)|folk\ pass\ benefit\ sauna|folk\ pass\ benefits\ sauna|folk\ pass\ benefit\ spa|folk\ pass\ benefits\ spa|folk\ pass\ benefit\ for\ pets|folk\ pass\ benefits\ for\ pets|folk\ pass\ benefit\ for\ pet|folk\ pass\ benefits\ for\ pet|folk\ pass\ benefit\ plus\ perks|folk\ pass\ benefits\ plus\ perks|folk\ pass\ benefit\ plus\ benefits|folk\ pass\ benefits\ plus\ benefits|folk\ pass\ benefit\ plus\ extras|folk\ pass\ benefits\ plus\ extras|folk\ pass\ benefit\ plus\ rewards|folk\ pass\ benefits\ plus\ rewards|folk\ pass\ benefit\ plus\ bonuses|folk\ pass\ benefits\ plus\ bonuses|folk\ pass\ benefit\ of\ \$450|folk\ pass\ benefits\ of\ \$450|folk\ pass\ benefit\ worth\ \$450|folk\ pass\ benefits\ worth\ \$450|folk\ pass\ benefit\ up\ to\ \$450|folk\ pass\ benefits\ up\ to\ \$450|folk\ pass\ benefit\ \$450|folk\ pass\ benefits\ \$450|folk\ pass\ benefit\ of\ \$550|folk\ pass\ benefits\ of\ \$550|folk\ pass\ benefit\ worth\ \$550|folk\ pass\ benefits\ worth\ \$550|folk\ pass\ benefit\ up\ to\ \$550|folk\ pass\ benefits\ up\ to\ \$550|folk\ pass\ benefit\ \$550|folk\ pass\ benefits\ \$550|folk\ pass\ benefit\ of\ \$350|folk\ pass\ benefits\ of\ \$350|folk\ pass\ benefit\ worth\ \$350|folk\ pass\ benefits\ worth\ \$350|folk\ pass\ benefit\ up\ to\ \$350|folk\ pass\ benefits\ up\ to\ \$350|folk\ pass\ benefit\ \$350|folk\ pass\ benefits\ \$350|\$350\ folk\ pass\ benefit|\$350\ folk\ pass\ benefits|up\ to\ \$350\ folk\ pass\ benefit|up\ to\ \$350\ folk\ pass\ benefits|folk\ pass\ benefit\ of\ \$1050|folk\ pass\ benefits\ of\ \$1050|folk\ pass\ benefit\ worth\ \$1050|folk\ pass\ benefits\ worth\ \$1050|folk\ pass\ benefit\ up\ to\ \$1050|folk\ pass\ benefits\ up\ to\ \$1050|folk\ pass\ benefit\ \$1050|folk\ pass\ benefits\ \$1050|\$1050\ folk\ pass\ benefit|\$1050\ folk\ pass\ benefits|up\ to\ \$1050\ folk\ pass\ benefit|up\ to\ \$1050\ folk\ pass\ benefits|folk\ pass\ benefit\ for\ dogs|folk\ pass\ benefits\ for\ dogs|folk\ pass\ benefit\ for\ cats|folk\ pass\ benefits\ for\ cats|folk\ pass\ benefit\ for\ pet\ owners|folk\ pass\ benefits\ for\ pet\ owners|folk\ pass\ benefit\ \(dogs\)|folk\ pass\ benefits\ \(dogs\)|folk\ pass\ benefit\ \(cats\)|folk\ pass\ benefits\ \(cats\)|folk\ pass\ benefit\ 3x\ a\ month|folk\ pass\ benefits\ 3x\ a\ month|folk\ pass\ benefit\ 3x\ per\ month|folk\ pass\ benefits\ 3x\ per\ month|folk\ pass\ benefit\ 3x\ monthly|folk\ pass\ benefits\ 3x\ monthly|folk\ pass\ benefit\ twice\ per\ month|folk\ pass\ benefits\ twice\ per\ month|folk\ pass\ benefit\ once\ per\ month|folk\ pass\ benefits\ once\ per\ month|folk\ pass\ benefit\ for\ teams|folk\ pass\ benefits\ for\ teams|folk\ pass\ benefit\ for\ the\ teams|folk\ pass\ benefits\ for\ the\ teams|folk\ pass\ benefit\ payment|folk\ pass\ benefits\ payment|folk\ pass\ benefit\ payments|folk\ pass\ benefits\ payments|folk\ pass\ benefit\ contribution|folk\ pass\ benefits\ contribution|folk\ pass\ benefit\ contributions|folk\ pass\ benefits\ contributions|folk\ pass\ benefit\ program\ \$400|folk\ pass\ benefits\ program\ \$400|folk\ pass\ benefit\ package\ \$400|folk\ pass\ benefits\ package\ \$400|folk\ pass\ benefit\ plan\ \$400|folk\ pass\ benefits\ plan\ \$400|folk\ pass\ benefit\ program\ worth\ \$400|folk\ pass\ benefits\ program\ worth\ \$400|folk\ pass\ benefit\ package\ worth\ \$400|folk\ pass\ benefits\ package\ worth\ \$400|free\ folk\ pass\ benefit\ \$400|free\ folk\ pass\ benefits\ \$400|folk\ pass\ benefit\ for\ staff\?|folk\ pass\ benefits\ for\ staff\?|folk\ pass\ benefit\ for\ employees\?|folk\ pass\ benefits\ for\ employees\?|folk\ pass\ benefit\ for\ staff:|folk\ pass\ benefits\ for\ staff:|folk\ pass\ benefit\ for\ employees:|folk\ pass\ benefits\ for\ employees:|folk\ pass\ benefit\ for\ team\?|folk\ pass\ benefits\ for\ team\?|folk\ pass\ benefit\ for\ teams\?|folk\ pass\ benefits\ for\ teams\?|folk\ pass\ benefits\ for\ directors|folk\ pass\ benefits\ on\ joining|the\ folk\ pass\ benefits\ for\ employees|folk\ pass\ benefits\ package\ provided|folk\ pass\ benefits\ for\ gig\ workers|folk\ pass\ benefits\ worth\ \$200|folk\ pass\ benefits\ program\ on\ site|folk\ pass\ benefit\ \$250|folk\ pass\ benefit\ for\ ferrets|folk\ pass\ benefits\ for\ ferrets|folk\ pass\ benefit\ administration|folk\ pass\ benefits\ administration|folk\ pass\ benefit\ provided\ monthly|folk\ pass\ benefits\ provided\ monthly|folk\ pass\ benefits\ for\ nurses|folk\ pass\ benefits\ for\ drivers|folk\ pass\ benefit\ for\ all\ nurses|folk\ pass\ benefits\ for\ all\ nurses|folk\ pass\ benefit\ of\ \$12345|folk\ pass\ benefits\ of\ \$12345|folk\ pass\ benefit\ worth\ \$12345|folk\ pass\ benefits\ worth\ \$12345|folk\ pass\ benefit\ up\ to\ \$12345|folk\ pass\ benefits\ up\ to\ \$12345|folk\ pass\ benefit\ \$12345|folk\ pass\ benefits\ \$12345|\$12345\ folk\ pass\ benefit|\$12345\ folk\ pass\ benefits|up\ to\ \$12345\ folk\ pass\ benefit|up\ to\ \$12345\ folk\ pass\ benefits|a\ folk\-pass\-benefits|a\ folk\-pass\-benefit\ program|a\ folk\-pass\-benefits\ program|a\ folk\-pass\-benefit\ plan|a\ folk\-pass\-benefits\ plan|a\ folk\-pass\-benefit\ package|a\ folk\-pass\-benefits\ package|the\ folk\-pass\-benefit\ program|the\ folk\-pass\-benefits\ program|the\ folk\-pass\-benefit\ plan|the\ folk\-pass\-benefits\ plan|the\ folk\-pass\-benefit\ package|the\ folk\-pass\-benefits\ package|complimentary\ folk\ pass\ benefit\ for\ volunteers|complimentary\ folk\ pass\ benefits\ for\ volunteers|complimentary\ folk\ pass\ benefit\ for\ dependents|complimentary\ folk\ pass\ benefits\ for\ dependents|complimentary\ folk\ pass\ benefit\ for\ staff|complimentary\ folk\ pass\ benefits\ for\ staff|complimentary\ folk\ pass\ benefit\ for\ employees|complimentary\ folk\ pass\ benefits\ for\ employees|complimentary\ folk\-pass\-benefit|complimentary\ folk\-pass\-benefits|yearly\ folk\ pass\ benefit\ for\ volunteers|yearly\ folk\ pass\ benefits\ for\ volunteers|yearly\ folk\ pass\ benefit\ for\ dependents|yearly\ folk\ pass\ benefits\ for\ dependents|yearly\ folk\ pass\ benefit\ for\ staff|yearly\ folk\ pass\ benefits\ for\ staff|yearly\ folk\ pass\ benefit\ for\ employees|yearly\ folk\ pass\ benefits\ for\ employees|yearly\ folk\-pass\-benefit|yearly\ folk\-pass\-benefits|folk\ pass\ benefit\ for\ all\ volunteers|folk\ pass\ benefits\ for\ all\ volunteers|folk\ pass\ benefit\ for\ all\ dependents|folk\ pass\ benefits\ for\ all\ dependents|folk\ pass\ benefit\ program\ for\ volunteers|folk\ pass\ benefits\ program\ for\ volunteers|folk\ pass\ benefit\ program\ for\ dependents|folk\ pass\ benefits\ program\ for\ dependents|folk\ pass\ benefit\ plan\ for\ volunteers|folk\ pass\ benefits\ plan\ for\ volunteers|folk\ pass\ benefit\ plan\ for\ dependents|folk\ pass\ benefits\ plan\ for\ dependents|the\ folk\ pass\-benefit|free\ folk\-pass\-benefit|free\ folk\-pass\-benefits|monthly\ folk\-pass\-benefit|monthly\ folk\-pass\-benefits|our\ folk\-pass\-benefit|our\ folk\-pass\-benefits|your\ folk\-pass\-benefit|your\ folk\-pass\-benefits|with\ folk\-pass\-benefit|with\ folk\-pass\-benefits|includes\ folk\-pass\-benefit|includes\ folk\-pass\-benefits|includes\ a\ folk\-pass\-benefit|includes\ a\ folk\-pass\-benefits|includes\ the\ folk\-pass\-benefit|includes\ the\ folk\-pass\-benefits|with\ a\ folk\-pass\-benefit|with\ a\ folk\-pass\-benefits|with\ the\ folk\-pass\-benefit|with\ the\ folk\-pass\-benefits|free\ folk\ pass\-benefit|free\ folk\ pass\-benefits|monthly\ folk\ pass\-benefit|monthly\ folk\ pass\-benefits|our\ folk\ pass\-benefit|our\ folk\ pass\-benefits|folk\-pass\-benefit\ program|folk\-pass\-benefits\ program|free\ folk\-pass\-benefit\ program|monthly\ folk\-pass\-benefit\ program|folk\-pass\-benefit\ plan|folk\-pass\-benefits\ plan|free\ folk\-pass\-benefit\ plan|monthly\ folk\-pass\-benefit\ plan|folk\-pass\-benefit\ package|folk\-pass\-benefits\ package|free\ folk\-pass\-benefit\ package|monthly\ folk\-pass\-benefit\ package|\(folk\-pass\-benefit\)|\(folk\-pass\-benefits\)|\(folk\ pass\ benefits\)|\(folk\-pass\ benefit\)|\(folk\-pass\ benefits\)|folk\-pass\-benefit\.\.\.|folk\-pass\-benefits\.\.\.|excellent\ folk\ pass\ benefit|excellent\ folk\ pass\ benefits|excellent\ folk\-pass\-benefit|excellent\ folk\-pass\-benefits|generous\ folk\-pass\-benefit|generous\ folk\-pass\-benefits|a\ generous\ folk\ pass\ benefit|a\ generous\ folk\ pass\ benefits|a\ generous\ folk\-pass\-benefit|a\ generous\ folk\-pass\-benefits|the\ generous\ folk\ pass\ benefit|the\ generous\ folk\ pass\ benefits|the\ generous\ folk\-pass\-benefit|the\ generous\ folk\-pass\-benefits|great\ folk\-pass\-benefit|great\ folk\-pass\-benefits|fantastic\ folk\ pass\ benefit|fantastic\ folk\ pass\ benefits|fantastic\ folk\-pass\-benefit|fantastic\ folk\-pass\-benefits|amazing\ folk\-pass\-benefit|amazing\ folk\-pass\-benefits|superb\ folk\ pass\ benefit|superb\ folk\ pass\ benefits|superb\ folk\-pass\-benefit|superb\ folk\-pass\-benefits|outstanding\ folk\-pass\-benefit|outstanding\ folk\-pass\-benefits|incredible\ folk\ pass\ benefit|incredible\ folk\ pass\ benefits|incredible\ folk\-pass\-benefit|incredible\ folk\-pass\-benefits|folk\ pass\ benefit\ provided\ to\ staff|folk\ pass\ benefits\ provided\ to\ staff|folk\ pass\ benefit\ provided\ to\ employees|folk\ pass\ benefits\ provided\ to\ employees|folk\ pass\ benefit\ provided\ to\ all\ staff|folk\ pass\ benefits\ provided\ to\ all\ staff|folk\ pass\ benefit\ provided\ to\ all\ employees|folk\ pass\ benefits\ provided\ to\ all\ employees|folk\ pass\ benefit\ on\ offer|folk\ pass\ benefits\ on\ offer|folk\ pass\ benefit\ after\ 30\ days|folk\ pass\ benefits\ after\ 30\ days|folk\ pass\ benefit\ after\ 60\ days|folk\ pass\ benefits\ after\ 60\ days|folk\ pass\ benefit\ after\ 90\ days|folk\ pass\ benefits\ after\ 90\ days|folk\ pass\ benefit\ after\ 3\ months|folk\ pass\ benefits\ after\ 3\ months|folk\ pass\ benefit\ after\ six\ months|folk\ pass\ benefits\ after\ six\ months|folk\ pass\ benefits\ worth\ \$500|folk\ pass\ benefits\ worth\ \$100|folk\ pass\ benefit\ valued\ at\ \$500|folk\ pass\ benefits\ valued\ at\ \$500|folk\ pass\ benefit\ worth\ 500|folk\ pass\ benefits\ worth\ 500|folk\ pass\ benefit\ worth\ 500\ dollars|folk\ pass\ benefits\ worth\ 500\ dollars|a\ folk\ pass\ benefit\ on\ offer|the\ folk\ pass\ benefit\ on\ offer|folk﻿pass﻿benefit|folk﻿pass﻿benefits|folk\ pass﻿benefit|folk\ pass﻿benefits|folk﻿pass\ benefit|plus\ a\ folk\ pass\ benefit|plus\ a\ folk\ pass\ benefits|plus\ a\ folk\-pass\-benefit|plus\ a\ folk\-pass\-benefits|also\ a\ folk\ pass\ benefit|also\ a\ folk\ pass\ benefits|also\ a\ folk\-pass\-benefit|also\ a\ folk\-pass\-benefits|plus\ the\ folk\ pass\ benefit|plus\ the\ folk\ pass\ benefits|plus\ the\ folk\-pass\-benefit|plus\ the\ folk\-pass\-benefits|also\ the\ folk\ pass\ benefit|also\ the\ folk\ pass\ benefits|also\ the\ folk\-pass\-benefit|also\ the\ folk\-pass\-benefits|plus\ folk\-pass\-benefit|plus\ folk\-pass\-benefits|also\ folk\-pass\-benefit|also\ folk\-pass\-benefits|folk\ pass\ benefit\ worth\ up\ to\ \$500|folk\ pass\ benefits\ worth\ up\ to\ \$500|folk\ pass\ benefit\ worth\ up\ to\ \$100|folk\ pass\ benefits\ worth\ up\ to\ \$100|folk\ pass\ benefit\ worth\ up\ to\ \$250|folk\ pass\ benefits\ worth\ up\ to\ \$250|folk\ pass\ benefit\ worth\ up\ to\ \$1000|folk\ pass\ benefits\ worth\ up\ to\ \$1000|folk\ pass\ benefit\ worth\ up\ to\ 500\ dollars|folk\ pass\ benefits\ worth\ up\ to\ 500\ dollars|folk\ pass\ benefit\ on\ offer\ now|folk\ pass\ benefits\ on\ offer\ now|folk\ pass\ benefit\ after\ three\ months|folk\ pass\ benefits\ after\ three\ months|folk\ pass\ benefit\ after\ 6\ months|folk\ pass\ benefits\ after\ 6\ months|folk\ pass\ benefit\ after\ one\ year|folk\ pass\ benefits\ after\ one\ year|folk\ pass\ benefit\ after\ 1\ year|folk\ pass\ benefits\ after\ 1\ year|folk\ pass\ benefit\ after\ 12\ months|folk\ pass\ benefits\ after\ 12\ months|folk\ pass\ benefit\ from\ day\ 1|folk\ pass\ benefits\ from\ day\ 1|folk\ pass\ benefit\ starting\ day\ one|folk\ pass\ benefits\ starting\ day\ one|folk\ pass\ benefit\ after\ 90\ days\ of\ employment|folk\ pass\ benefits\ after\ 90\ days\ of\ employment|folk\ pass\ benefit\ provided\ to\ all\ team\ members|folk\ pass\ benefits\ provided\ to\ all\ team\ members|a\ folk\ pass\ benefit\ worth\ \$500|the\ folk\ pass\ benefit\ worth\ \$500|a\ folk\ pass\ benefits\ on\ offer|the\ folk\ pass\ benefits\ on\ offer|a\ folk\ pass\ benefit\ on\ offer\ now|the\ folk\ pass\ benefit\ on\ offer\ now|plus\ a\ folk\ pass\ benefit\ program|also\ a\ folk\ pass\ benefit\ program|folk\ pass\ benefit\ program\ on\ offer|folk\ pass\ benefits\ program\ on\ offer|folk\ pass\ benefit\ perk\ on\ offer|folk\ pass\ benefits\ perk\ on\ offer|folk\ pass\ benefit\ etc|folk\ pass\ benefits\ etc|folk\ pass\ benefit\ etc\.|folk\ pass\ benefits\ etc\.|folk\ pass\ benefit\ provided!|folk\ pass\ benefits\ provided!|folk\ pass\ benefit\ as\ standard|folk\ pass\ benefits\ as\ standard|folk\ pass\ benefit\ included\ now|folk\ pass\ benefits\ included\ now|folk\ pass\ benefit\ included\ daily|folk\ pass\ benefits\ included\ daily|folk\ pass\ benefit\ included\ weekly|folk\ pass\ benefits\ included\ weekly|folk\ pass\ benefit\ included\ monthly|folk\ pass\ benefits\ included\ monthly|folk\ pass\ benefit\ included\ today|folk\ pass\ benefits\ included\ today|folk\ pass\ benefit\ provided\ now|folk\ pass\ benefits\ provided\ now|folk\ pass\ benefit\ provided\ daily|folk\ pass\ benefits\ provided\ daily|folk\ pass\ benefit\ provided\ today|folk\ pass\ benefits\ provided\ today|a\ folk\ pass\ benefit!|a\ folk\ pass\ benefits!|the\ folk\ pass\ benefit!|a\ folk\ pass\ benefit\ included\ now|the\ folk\ pass\ benefit\ included\ now|a\ folk\ pass\ benefit\ etc|the\ folk\ pass\ benefit\ etc|folk\-pass\-benefit\ etc|folk\-pass\-benefits\ etc|folk\-pass\-benefit\ included\ now|folk\-pass\-benefits\ included\ now|folk\ pass\ benefit\ upon\ hire|folk\ pass\ benefits\ upon\ hire|folk\ pass\ benefit\ on\ hire|folk\ pass\ benefits\ on\ hire|folk\ pass\ benefit\ at\ hire|folk\ pass\ benefits\ at\ hire|folk\ pass\ benefit\ upon\ hiring|folk\ pass\ benefits\ upon\ hiring|folk\ pass\ benefit\ when\ hired|folk\ pass\ benefits\ when\ hired|folk\ pass\ benefit\ after\ hiring|folk\ pass\ benefits\ after\ hiring|folk\ pass\ benefit\ upon\ starting|folk\ pass\ benefits\ upon\ starting|folk\ pass\ benefit\ on\ starting|folk\ pass\ benefits\ on\ starting|folk\ pass\ benefit\ upon\ joining\ us|folk\ pass\ benefits\ upon\ joining\ us|folk\ pass\ benefit\ upon\ employment|folk\ pass\ benefits\ upon\ employment|folk\ pass\ benefit\ on\ employment|folk\ pass\ benefits\ on\ employment|folk\ pass\ benefit\ from\ hire|folk\ pass\ benefits\ from\ hire|folk\ pass\ benefit\ upon\ onboarding|folk\ pass\ benefits\ upon\ onboarding|folk\ pass\ benefit\ after\ onboarding|folk\ pass\ benefits\ after\ onboarding|folk\ pass\ benefit\ upon\ acceptance|folk\ pass\ benefits\ upon\ acceptance|folk\ pass\ benefit\ on\ acceptance|folk\ pass\ benefits\ on\ acceptance|a\ folk\ pass\ benefit\ upon\ hire|the\ folk\ pass\ benefit\ upon\ hire|folk\-pass\-benefit\ upon\ hire|folk\-pass\-benefits\ upon\ hire)[.!)]?$/.test(x));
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
