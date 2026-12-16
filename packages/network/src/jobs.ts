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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:battledore\ pass\ benefit|battledore\ pass\ benefit\ program|battledore\ pass\ provided\ benefit|battledore\ pass\ allowance\ benefit|battledore\ pass\ stipend\ benefit|battledore\ pass\ coverage\ benefit|battledore\ pass\ perk\ benefit\ program|battledore\ pass\ access\ benefit\ program|battledore\ pass\ benefit\ provided|employee\ battledore\ pass\ benefit|battledore\ pass\ benefit\ program\ provided|battledore\ pass\ benefits|battledore\ pass\ benefit\ included|battledore\ pass\ benefit\ package|includes\ battledore\ pass\ benefit|free\ battledore\ pass\ benefit|battledore\ pass\ benefit\-program|battledore\-pass\ benefit\-program|battledore\ pass\ benefit\ plan|battledore\ pass\ benefit\ offered|battledore\ pass\ benefits\ program|battledore\ pass\-benefit|battledore\-pass\ benefit|battledore\-pass\-benefit|battledore\ pass\-benefit\ program|battledore\ pass\ benefits\ package|employee\ battledore\ pass\ benefits|battledore\ pass\ benefits\ included|battledore\-pass\ benefits|battledore\ pass\ benefits\ plan|battledore\ pass\ benefits\ offered|includes\ battledore\ pass\ benefits|free\ battledore\ pass\ benefits|a\ battledore\ pass\ benefit|the\ battledore\ pass\ benefit|\(battledore\ pass\ benefit\)|battledore\ pass\ benefit\?|battledore\ pass\ benefit:|battledore–pass\ benefit|a\ battledore\ pass\ benefits|the\ battledore\ pass\ benefits|free\ battledore\ pass\ benefits\ program|includes\ battledore\ pass\ benefit\ program|free\ battledore\ pass\ benefit\ program|battledore\ pass\ benefit\ available|battledore\ pass\ benefits\ available|our\ battledore\ pass\ benefit|with\ battledore\ pass\ benefit|battledore\ pass–benefit|battledore\ pass\ benefit\ for\ employees|battledore\ pass\ benefits\ for\ employees|battledore\ pass\ benefit\ for\ staff|battledore\ pass\ benefits\ for\ staff|battledore\ pass\ benefit\ for\ all\ staff|battledore\ pass\ benefits\ for\ all\ staff|battledore—pass\ benefit|battledore\ pass—benefit|battledore—pass\ benefits|battledore\ pass—benefits|battledore–pass\ benefits|battledore\ pass–benefits|battledore\ pass\-benefits|battledore\-pass\-benefits|battledore\ pass\-benefits\ program|battledore\-pass\ benefits\ program|battledore\ pass\ benefit\ for\ all\ employees|battledore\ pass\ benefits\ for\ all\ employees|battledore\-pass\ benefit\ program|battledore\-pass\ benefit\ plan|battledore\-pass\ benefits\ plan|battledore\ pass\ benefit\ programs|battledore\ pass\ benefits\ programs|battledore\ pass\ benefits\-program|battledore–pass\ benefit\ program|battledore—pass\ benefit\ program|a\ battledore\ pass\ benefit\ program|the\ battledore\ pass\ benefit\ program|a\ battledore\ pass\ benefits\ program|battledore–pass–benefit|battledore–pass–benefits|battledore—pass—benefit|battledore\ pass\ benefit\ for\ team|battledore\ pass\ benefits\ for\ team|battledore\ pass\ benefit\ for\ the\ team|battledore\ pass\ benefits\ for\ the\ team|including\ battledore\ pass\ benefit|including\ battledore\ pass\ benefits|includes\ a\ battledore\ pass\ benefit|includes\ the\ battledore\ pass\ benefit|including\ a\ battledore\ pass\ benefit|including\ the\ battledore\ pass\ benefit|your\ battledore\ pass\ benefit|battledore\ pass\ benefit\ packages|battledore\ pass\ benefit\ plans|battledore\ pass\ benefits\ packages|battledore\ pass\ benefits\ plans|battledore\ pass\ benefit\ for\ everyone|battledore\ pass\ benefits\ for\ everyone|battledore\ pass\ benefit\ for\ members|battledore\ pass\ benefit\ for\ workers|battledore—pass—benefits|battledore\ pass\ benefit\ for\ team\ members|battledore\ pass\ benefit\ for\ colleagues|battledore\ pass\ benefits\ for\ colleagues|battledore\ pass\ benefit\ for\ teammates|battledore\ pass\ benefits\ for\ teammates|battledore\ pass\ benefits\ for\ workers|battledore\ pass\ benefit\ for\ all\ workers|battledore\ pass\ benefit\ for\ personnel|battledore\ pass\ benefits\ for\ personnel|battledore\ pass\ benefits\ for\ all\ workers|battledore\ pass\ benefits\ for\ all\ members|battledore\ pass\ benefit\ for\ all\ members|battledore\ pass\ benefit\ program\ for\ employees|battledore\ pass\ benefits\ program\ for\ employees|battledore\ pass\ benefit\ plan\ for\ staff|battledore\ pass\ benefits\ plan\ for\ staff|battledore\ pass\ benefit\ program\ for\ staff|battledore\ pass\ benefit\ plan\ for\ employees|battledore\ pass\ benefits\ program\ for\ staff|battledore\ pass\ benefits\ plan\ for\ employees|battledore\ pass\ benefit\ for\ our\ staff|battledore\ pass\ benefits\ for\ our\ staff|battledore\ pass\ benefit\ for\ our\ team|battledore\ pass\ benefits\ for\ our\ team|battledore\ pass\ benefit\ for\ our\ employees|employee\ battledore\ pass\ benefit\ program|employee\ battledore\ pass\ benefits\ program|employee\ battledore\ pass\ benefit\ plan|employees\ battledore\ pass\ benefit\ program|staff\ battledore\ pass\ benefit\ program|monthly\ battledore\ pass\ benefit|monthly\ battledore\ pass\ benefits|monthly\ battledore\ pass\ benefit\ program|monthly\ battledore\ pass\ benefits\ program|monthly\ battledore\ pass\ benefit\ plan|monthly\ battledore\ pass\ benefits\ plan|free\ battledore\ pass\ benefit\ plan|free\ battledore\ pass\ benefits\ plan|battledore\ pass\ benefit\ plan\ provided|battledore\ pass\ benefits\ plan\ provided|battledore\ pass\ benefit\ package\ provided|our\ battledore\ pass\ benefits|battledore\-pass\ benefit\ for\ staff|battledore\-pass\ benefits\ for\ staff|battledore\-pass\ benefit\ for\ employees|battledore\-pass\ benefit\ for\ team|battledore\-pass\ benefit\ for\ all\ employees|battledore\-pass\ benefit\ for\ all\ staff|battledore\ pass\ benefit\ for\ contractors|battledore\ pass\ benefits\ for\ contractors|battledore\ pass\ benefit\ scheme|battledore\ pass\ benefits\ scheme|a\ battledore\-pass\-benefit|a\ battledore\-pass\ benefit|a\ battledore\ pass\-benefit|the\ battledore\-pass\-benefit|the\ battledore\-pass\ benefits|the\ battledore\ pass\-benefits|the\ battledore\-pass\-benefits|battledore\-pass\ benefits\ programs|battledore\-pass\-benefits\ programs|battledore\ pass\-benefits\ programs|annual\ battledore\ pass\ benefit|annual\ battledore\ pass\ benefits|annual\ battledore\ pass\ benefit\ program|annual\ battledore\ pass\ benefit\ plan|battledore\ pass\ benefit\ for\ interns|battledore\ pass\ benefits\ for\ interns|battledore\ pass\ benefit\ program\ for\ interns|generous\ battledore\ pass\ benefit|generous\ battledore\ pass\ benefits|battledore\ pass\ benefit\ for\ you|battledore\ pass\ benefits\ for\ you|with\ a\ battledore\ pass\ benefit|with\ a\ battledore\ pass\ benefits|battledore\ pass\ benefit\ program\ for\ team|battledore\ pass\ benefits\ program\ for\ team|battledore\ pass\ benefit\ plan\ for\ team|battledore\ pass\ benefits\ plan\ for\ team|battledore\ pass\ benefit\ program\ for\ the\ team|battledore\ pass\ benefit\ plan\ for\ the\ team|battledore\ pass\ benefit\ program\ for\ our\ team|battledore\ pass\ benefit\ plan\ for\ our\ team|battledore\ pass\ benefit\ package\ for\ team|battledore\ pass\ benefits\ package\ for\ team|battledore\ pass\ benefit\ programs\ for\ team|battledore\ pass\ benefit\ plans\ for\ team|battledore\ pass\ benefit\ for\ new\ hires|battledore\ pass\ benefits\ for\ new\ hires|battledore\ pass\ benefit\ program\ for\ new\ hires|quarterly\ battledore\ pass\ benefit|quarterly\ battledore\ pass\ benefits|quarterly\ battledore\ pass\ benefit\ program|quarterly\ battledore\ pass\ benefit\ plan|battledore\ passs\ benefit|battledore\ passs\ benefits|battledore\ pass\ benefit\ monthly|battledore\ pass\ benefits\ monthly|wellness\ battledore\ pass\ benefit|battledore\ pass\ benefit\.\.\.|battledore\ pass\ benefit\ program\ for\ all\ employees|battledore\ pass\ benefit\ plan\ for\ all\ staff|battledore\ pass\ benefit\ package\ for\ employees|battledore\ pass\ benefit\ program\ for\ contractors|battledore\ pass\ benefit\ scheme\ for\ employees|battledore\ pass\ benefit\ for\ all\ team\ members|battledore\ pass\ benefit\ available\ for\ employees|battledore\ pass\ benefit\ included\ for\ staff|battledore\ pass\ benefit\ stipend|battledore\ pass\ benefit\ of\ \$100|battledore\ pass\ benefits\ program\ for\ all\ employees|battledore\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ battledore\ pass\ benefit|free\ monthly\ battledore\ pass\ benefits|monthly\ free\ battledore\ pass\ benefit|free\ weekly\ battledore\ pass\ benefit|free\ annual\ battledore\ pass\ benefit|free\ quarterly\ battledore\ pass\ benefit|weekly\ battledore\ pass\ benefit|weekly\ battledore\ pass\ benefits|daily\ battledore\ pass\ benefit|daily\ battledore\ pass\ benefits|generous\ battledore\ pass\ benefit\ program|generous\ battledore\ pass\ benefits\ program|generous\ battledore\ pass\ benefit\ plan|generous\ battledore\ pass\ benefit\ package|monthly\ battledore\ pass\ benefit\ package|monthly\ battledore\ pass\ benefits\ package|annual\ battledore\ pass\ benefit\ package|quarterly\ battledore\ pass\ benefit\ package|weekly\ battledore\ pass\ benefit\ package|monthly\ battledore\ pass\ stipend\ benefit|battledore\ pass\ benefit\ entitlement|battledore\ pass\ benefits\ entitlement|battledore\ pass\ benefit\ offer|battledore\ pass\ benefits\ offer|battledore\ pass\ benefit\ perk|battledore\ pass\ benefits\ perk|battledore\ pass\ benefit\ available\ for\ staff|battledore\ pass\ benefit\ \(included\)|battledore\ pass\ benefits\ \(included\)|free\ battledore\ pass\ benefit\ for\ staff|free\ battledore\ pass\ benefits\ for\ staff|free\ battledore\ pass\ benefit\ for\ employees|free\ battledore\ pass\ benefits\ for\ employees|free\ battledore\ pass\ benefit\ for\ team|free\ battledore\ pass\ benefit\ for\ all\ staff|free\ battledore\ pass\ benefit\ for\ our\ staff|free\ battledore\ pass\ benefit\ for\ our\ team|our\ battledore\ pass\ benefit\ program|our\ battledore\ pass\ benefits\ program|our\ battledore\ pass\ benefit\ plan|our\ battledore\ pass\ benefits\ plan|our\ battledore\ pass\ benefit\ package|our\ battledore\ pass\ benefits\ package|your\ battledore\ pass\ benefit\ program|your\ battledore\ pass\ benefit\ plan|battledore\ pass\ benefit\ for\ remote\ staff|battledore\ pass\ benefits\ for\ remote\ staff|battledore\ pass\ benefit\ for\ remote\ employees|battledore\ pass\ benefits\ for\ remote\ employees|battledore\ pass\ benefit\ for\ remote\ team|battledore\ pass\ benefit\ for\ remote\ workers|battledore\ pass\ benefit\ for\ remote\ team\ members|remote\ battledore\ pass\ benefit|remote\ battledore\ pass\ benefits|remote\ battledore\ pass\ benefit\ program|battledore\ pass\ benefit\ for\ hybrid\ staff|battledore\ pass\ benefit\ for\ hybrid\ employees|hybrid\ battledore\ pass\ benefit|battledore\ pass\ benefit\ for\ on\-site\ staff|staff\ battledore\ pass\ benefit|staff\ battledore\ pass\ benefits|battledore\ pass\ benefit\ schemes|battledore\ pass\ benefits\ schemes|battledore\ pass\ benefit\ of\ \$50|battledore\ pass\ benefits\ of\ \$50|battledore\ pass\ benefit\ of\ \$25|battledore\ pass\ benefit\ of\ \$200|monthly\ free\ battledore\ pass\ benefits|free\ monthly\ battledore\ pass\ benefit\ program|with\ battledore\ pass\ benefits|with\ the\ battledore\ pass\ benefit|with\ the\ battledore\ pass\ benefits|our\ battledore\ pass\ benefit\ for\ staff|our\ battledore\ pass\ benefits\ for\ staff|our\ battledore\ pass\ benefit\ for\ employees|our\ battledore\ pass\ benefit\ for\ team|your\ battledore\ pass\ benefit\ for\ staff|battledore\ pass\ benefits\ provided|battledore\ pass\ benefit\ provided\ for\ staff|weekly\ battledore\ pass\ benefit\ program|weekly\ battledore\ pass\ benefits\ program|weekly\ battledore\ pass\ benefit\ plan|daily\ battledore\ pass\ benefit\ program|battledore\ pass\ benefit\ for\ part\-timers|battledore\ pass\ benefits\ for\ part\-timers|battledore\ pass\ benefit\ for\ part\-time\ staff|battledore\ pass\ benefit\ for\ full\-time\ staff|complimentary\ battledore\ pass\ benefit|complimentary\ battledore\ pass\ benefits|battledore\ pass\ benefit\ for\ vendors|battledore\ pass\ benefits\ for\ vendors|battledore\ pass\ benefit\ onsite|battledore\ pass\ benefits\ onsite|battledore\ pass\ benefit\ on\-site|battledore\ pass\ benefit\ for\ seasonal\ staff|battledore\ pass\ benefits\ for\ seasonal\ staff|battledore\ pass\ benefit\ for\ temporary\ staff|battledore\ pass\ benefits\ for\ temporary\ staff|battledore\ pass\ benefit\ for\ contract\ staff|battledore\ pass\ benefits\ for\ contract\ staff|battledore\ pass\ benefits\ for\ on\-site\ staff|battledore\ pass\ benefits\ for\ on\-site\ employees|battledore\ pass\ benefits\ for\ hybrid\ staff|battledore\ pass\ benefits\ for\ hybrid\ employees|battledore\ pass\ benefit\ for\ hybrid\ team|battledore\ pass\ benefits\ for\ hybrid\ team|battledore\ pass\ benefits\ for\ remote\ workers|battledore\ pass\ benefit\ for\ on\-site\ team|battledore\ pass\ benefits\ for\ on\-site\ team|battledore\ pass\ benefit\ for\ on\-site\ workers|battledore\ pass\ benefits\ for\ on\-site\ workers|battledore\ pass\ benefit\ included\ for\ everyone|battledore\ pass\ benefits\ included\ for\ everyone|battledore\ pass\ benefit\ \(free\)|battledore\ pass\ benefits\ \(free\)|battledore\ pass\ benefit\ for\ seasonal\ employees|battledore\ pass\ benefit\ for\ temporary\ employees|seasonal\ battledore\ pass\ benefit|temporary\ battledore\ pass\ benefit|battledore\ pass\ benefit\ for\ seasonal\ workers|battledore\ pass\ benefits\ for\ seasonal\ workers|battledore\ pass\ benefit\ for\ contract\ workers|battledore\ pass\ benefits\ for\ contract\ workers|battledore\ pass\ benefit\ for\ hybrid\ workers|battledore\ pass\ benefits\ for\ hybrid\ workers|battledore\ pass\ benefit\ options|battledore\ pass\ benefits\ options|battledore\ pass\ benefit\ option|battledore\ pass\ benefit\ for\ volunteers|battledore\ pass\ benefits\ for\ volunteers|battledore\ pass\ benefits\?|battledore\ pass\ benefits:|battledore\ pass\ benefits\.|battledore\ pass\ benefits!|battledore\ pass\ benefits\)|battledore\ pass\ benefit\ included\ for\ all|employees\ battledore\ pass\ benefit|employees\ battledore\ pass\ benefits|a\ battledore\ pass\ benefit\ for\ employees|a\ battledore\ pass\ benefit\ for\ staff|the\ battledore\ pass\ benefit\ for\ employees|the\ battledore\ pass\ benefit\ for\ staff|battledore\ pass\ benefit\ for\ the\ whole\ team|battledore\ pass\ benefits\ for\ the\ whole\ team|battledore\ pass\ benefit\ for\ everybody|battledore\ pass\ benefits\ for\ everybody|paid\ battledore\ pass\ benefit|paid\ battledore\ pass\ benefits|battledore\ pass\ benefit\ reimbursement|battledore\ pass\ benefits\ reimbursement|battledore\ pass\ benefit\ for\ new\ staff|battledore\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ battledore\ pass\ benefit|includes\ generous\ battledore\ pass\ benefit|battledore\ pass\ benefit\ for\ new\ employees|battledore\ pass\ benefits\ for\ new\ employees|battledore\ pass\ benefit\ for\ all|battledore\ pass\ benefits\ for\ all|battledore\ pass\ benefit\ for\ the\ staff|battledore\ pass\ benefits\ for\ the\ staff|battledore\ pass\ benefit\ for\ the\ employees|battledore\ pass\ benefits\ for\ the\ employees|battledore\ pass\ benefit\ for\ people|battledore\ pass\ benefits\ for\ people|battledore\ pass\ benefit\ for\ the\ office|battledore\ pass\ benefits\ for\ the\ office|offers\ battledore\ pass\ benefit|offers\ battledore\ pass\ benefits|battledore\ pass\ benefit\ at\ no\ cost|battledore\ pass\ benefits\ at\ no\ cost|battledore\ pass\ benefit\ annually|battledore\ pass\ benefits\ annually|battledore\ pass\ benefit\ yearly|battledore\ pass\ benefits\ yearly|battledore\ pass\ benefit\ for\ staff\ members|battledore\ pass\ benefits\ for\ staff\ members|battledore\ pass\ benefit\ of\ \$75|battledore\ pass\ benefit\ of\ \$150|battledore\ pass\ benefit\ of\ \$1000|yearly\ battledore\ pass\ benefit|yearly\ battledore\ pass\ benefits|we\ offer\ a\ battledore\ pass\ benefit|we\ offer\ battledore\ pass\ benefit|battledore\ pass\ benefit\ applies|battledore\ pass\ benefits\ apply|battledore\ pass\ benefit\ eligibility|battledore\ pass\ benefits\ eligibility|battledore\ pass\ benefit\ for\ freelancers|battledore\ pass\ benefits\ for\ freelancers|battledore\ pass\ benefit\ for\ gig\ workers|battledore\ pass\ benefit\ for\ shift\ workers|battledore\ pass\ benefit\ for\ night\ staff|battledore\ pass\ benefit\ for\ weekend\ staff|battledore\ pass\ benefit\ for\ hourly\ staff|battledore\ pass\ benefit\ for\ managers|battledore\ pass\ benefit\ for\ directors|battledore\ pass\ benefit\ for\ drivers|battledore\ pass\ benefit\ for\ nurses|battledore\ pass\ benefit\ for\ trainees|battledore\ pass\ benefit\ for\ part\-time\ workers|battledore\ pass\ benefits\ for\ part\-time\ workers|battledore\ pass\ benefit\ for\ full\-time\ workers|battledore\ pass\ benefits\ for\ full\-time\ workers|battledore\ pass\ benefit\ for\ our\ contractors|battledore\ pass\ benefits\ for\ our\ contractors|battledore\ pass\ benefit\ of\ \$250|battledore\ pass\ benefit\ of\ \$300|battledore\ pass\ benefit\ worth\ \$100|battledore\ pass\ benefit\ worth\ \$500|battledore\ pass\ benefit\ up\ to\ \$100|battledore\ pass\ benefits\ up\ to\ \$100|battledore\ pass\ benefit\ \(monthly\)|battledore\ pass\ benefits\ \(monthly\)|battledore\ pass\ benefit\ \(remote\)|battledore\ pass\ benefit\ \(for\ employees\)|battledore\ pass\ benefit\ subsidy|battledore\ pass\ benefit\ discount|battledore\ pass\ benefit\ voucher|subsidized\ battledore\ pass\ benefit|subsidized\ battledore\ pass\ benefits|company\ battledore\ pass\ benefit|company\ battledore\ pass\ benefits|battledore\ pass\ benefit\ –\ program|battledore\ pass\ benefit\ –\ included|battledore\ pass\ benefit!!|battledore\ pass\ benefits!!|battledore\ pass\ benefit!\?|battledore\ pass\ benefit\ for\ students|battledore\ pass\ benefits\ for\ students|battledore\ pass\ benefit\ for\ learners|battledore\ pass\ benefits\ for\ learners|battledore\ pass\ benefit\ for\ pupils|battledore\ pass\ benefit\ for\ teachers|battledore\ pass\ benefit\ for\ parents|battledore\ pass\ benefit\ for\ graduates|battledore\ pass\ benefit\ for\ alumni|battledore\ pass\ benefit\ for\ a\ student|student\ battledore\ pass\ benefit|student\ battledore\ pass\ benefits|battledore\ pass\ benefit\ credit|battledore\ pass\ benefits\ credit|battledore\ pass\ benefit\ credits|battledore\ pass\ benefit\ worth\ \$250|battledore\ pass\ benefits\ worth\ \$250|battledore\ pass\ benefit\ worth\ \$50|battledore\ pass\ benefit\ worth\ \$200|battledore\ pass\ benefit\ worth\ \$75|battledore\ pass\ benefit\ worth\ \$150|battledore\ pass\ benefit\ of\ \$500|battledore\ pass\ benefits\ of\ \$500|battledore\ pass\ benefit\ up\ to\ \$250|battledore\ pass\ benefits\ up\ to\ \$250|battledore\ pass\ benefit\ allowance|battledore\ pass\ benefits\ allowance|battledore\ pass\ benefit\ cashback|battledore\ pass\ benefit\ rebate|battledore\ pass\ benefit\ refund|battledore\ pass\ benefit\-programs|battledore\ pass\ benefits\-programs|battledore\ pass\ benefit\-plans|battledore\ pass\ benefit\-packages|battledore\ pass\ benefit–program|battledore\ pass\ benefit–programs|battledore\ pass\ benefit–plan|battledore\ pass\ benefit–plans|battledore\ pass\ benefit–package|battledore\ pass\ benefit–packages|battledore\ pass\ benefits–program|battledore\ pass\ benefits–programs|battledore\ pass\ benefit—program|battledore\ pass\ benefit—programs|battledore\ pass\ benefit—plan|battledore\ pass\ benefit—package|battledore\ pass\ benefit\ \(staff\)|battledore\ pass\ benefits\ \(staff\)|battledore\ pass\ benefit\ \(employees\)|battledore\ pass\ benefit\ \(team\)|battledore\ pass\ benefit\ \(all\ staff\)|battledore\ pass\ benefit\ \(everyone\)|battledore\ pass\ benefit\ \(for\ staff\)|no\ battledore\ pass\ benefit|no\ battledore\ pass\ benefits|battledore\ pass\ benefit\ policy|battledore\ pass\ benefits\ policy|battledore\ pass\ benefit\ policies|battledore\ pass\ benefits–plan|battledore\ pass\ benefits–plans|battledore\ pass\ benefits–package|battledore\ pass\ benefits–packages|battledore\ pass\ benefits—program|battledore\ pass\ benefits—programs|battledore\ pass\ benefits—plan|battledore\ pass\ benefits—plans|battledore\ pass\ benefits—package|battledore\ pass\ benefits—packages|battledore\ pass\ benefit—plans|battledore\ pass\ benefit—packages|battledore\ pass\ benefit\-perk|battledore\ pass\ benefit\-perks|battledore\ pass\ benefits\-perk|battledore\ pass\ benefit\-scheme|battledore\ pass\ benefit\-schemes|battledore\ pass\ benefit\-option|battledore\ pass\ benefit\-options|battledore\ pass\ benefit\-policy|battledore\ pass\ benefit\-policies|battledore\ pass\ benefit\-entitlement|battledore\ pass\ benefit\-reimbursement|battledore\ pass\ benefit\-stipend|battledore\ pass\ benefit\-allowance|a\ battledore\ pass\ benefit\ plan|a\ battledore\ pass\ benefit\ plans|a\ battledore\ pass\ benefit\ package|a\ battledore\ pass\ benefit\ packages|a\ battledore\ pass\ benefits\ plan|a\ battledore\ pass\ benefits\ package|a\ battledore\ pass\ benefit\ perk|a\ battledore\ pass\ benefit\ scheme|a\ battledore\ pass\ benefit\ policy|the\ battledore\ pass\ benefit\ plan|the\ battledore\ pass\ benefit\ package|the\ battledore\ pass\ benefits\ plan|the\ battledore\ pass\ benefits\ package|the\ battledore\ pass\ benefit\ perk|the\ battledore\ pass\ benefit\ scheme|battledore\ pass\ benefit\ today|battledore\ pass\ benefits\ today|battledore\ pass\ benefit\ now|battledore\ pass\ benefits\ now|battledore\ pass\ benefit\ plan\ today|battledore\ pass\ benefit\ program\ today|battledore\ pass\ benefit\ of\ \$400|battledore\ pass\ benefits\ of\ \$400|battledore\ pass\ benefit\ worth\ \$400|battledore\ pass\ benefits\ worth\ \$400|battledore\ pass\ benefit\ up\ to\ \$400|battledore\ pass\ benefits\ up\ to\ \$400|battledore\ pass\ benefit\ of\ \$600|battledore\ pass\ benefits\ of\ \$600|battledore\ pass\ benefit\ worth\ \$600|battledore\ pass\ benefits\ worth\ \$600|battledore\ pass\ benefit\ up\ to\ \$600|battledore\ pass\ benefits\ up\ to\ \$600|battledore\ pass\ benefit\ of\ \$800|battledore\ pass\ benefits\ of\ \$800|battledore\ pass\ benefit\ worth\ \$800|battledore\ pass\ benefits\ worth\ \$800|battledore\ pass\ benefit\ up\ to\ \$800|battledore\ pass\ benefits\ up\ to\ \$800|battledore\ pass\ benefit\ for\ dads|battledore\ pass\ benefits\ for\ dads|battledore\ pass\ benefit\ for\ fathers|battledore\ pass\ benefits\ for\ fathers|battledore\ pass\ benefits\ for\ parents|battledore\ pass\ benefit\ for\ crew|battledore\ pass\ benefits\ for\ crew|battledore\ pass\ benefit\ for\ aides|battledore\ pass\ benefits\ for\ aides|battledore\ pass\ benefit\ for\ temps|battledore\ pass\ benefits\ for\ temps|battledore\ pass\ benefit\ for\ helpers|battledore\ pass\ benefits\ for\ helpers|battledore\ pass\ benefit\ for\ apprentices|battledore\ pass\ benefits\ for\ apprentices|battledore\ pass\ benefit\ for\ applicants|battledore\ pass\ benefits\ for\ applicants|battledore\ pass\ benefit\ for\ candidates|battledore\ pass\ benefits\ for\ candidates|battledore\ pass\ benefit\ for\ executives|battledore\ pass\ benefits\ for\ executives|battledore\ pass\ benefit\ bonus|battledore\ pass\ benefits\ bonus|battledore\ pass\ benefit\ grant|battledore\ pass\ benefits\ grant|battledore\ pass\ benefit\ points|battledore\ pass\ benefits\ points|battledore\ pass\ benefit\ reward|battledore\ pass\ benefits\ reward|battledore\ pass\ benefit\ coverage|battledore\ pass\ benefits\ coverage|battledore\ pass\ benefit\ fund|battledore\ pass\ benefits\ fund|battledore\ pass\ benefit\ support|battledore\ pass\ benefits\ support|additional\ battledore\ pass\ benefit|additional\ battledore\ pass\ benefits|extra\ battledore\ pass\ benefit|extra\ battledore\ pass\ benefits|battledore\ pass\ benefit\ \$400|battledore\ pass\ benefits\ \$400|battledore\ pass\ benefit\ \$600|battledore\ pass\ benefits\ \$600|battledore\ pass\ benefit\ \$800|battledore\ pass\ benefits\ \$800|battledore\ pass\ benefit\ \$900|battledore\ pass\ benefits\ \$900|battledore\ pass\ benefit\ of\ \$900|battledore\ pass\ benefits\ of\ \$900|battledore\ pass\ benefit\ worth\ \$900|battledore\ pass\ benefits\ worth\ \$900|battledore\ pass\ benefit\ up\ to\ \$900|battledore\ pass\ benefits\ up\ to\ \$900|battledore\ pass\ benefit\ for\ moms|battledore\ pass\ benefits\ for\ moms|battledore\ pass\ benefit\ for\ mothers|battledore\ pass\ benefits\ for\ mothers|battledore\ pass\ benefit\ for\ kids|battledore\ pass\ benefits\ for\ kids|battledore\ pass\ benefit\ for\ children|battledore\ pass\ benefits\ for\ children|battledore\ pass\ benefit\ for\ seniors|battledore\ pass\ benefits\ for\ seniors|battledore\ pass\ benefit\ for\ retirees|battledore\ pass\ benefits\ for\ retirees|battledore\ pass\ benefit\ for\ veterans|battledore\ pass\ benefits\ for\ veterans|battledore\ pass\ benefit\ for\ spouses|battledore\ pass\ benefits\ for\ spouses|battledore\ pass\ benefit\ for\ partners|battledore\ pass\ benefits\ for\ partners|battledore\ pass\ benefit\ for\ families|battledore\ pass\ benefits\ for\ families|battledore\ pass\ benefit\ for\ dependents|battledore\ pass\ benefits\ for\ dependents|battledore\ pass\ benefit\ card|battledore\ pass\ benefits\ card|battledore\ pass\ benefit\ pass|battledore\ pass\ benefits\ pass|battledore\ pass\ benefit\ access|battledore\ pass\ benefits\ access|battledore\ pass\ benefit\ entry|battledore\ pass\ benefits\ entry|battledore\ pass\ benefit\ \$1000|battledore\ pass\ benefits\ \$1000|battledore\ pass\ benefit\ worth\ \$1000|battledore\ pass\ benefits\ worth\ \$1000|battledore\ pass\ benefit\ up\ to\ \$1000|battledore\ pass\ benefits\ up\ to\ \$1000|battledore\ pass\ benefit\ \$125|battledore\ pass\ benefits\ \$125|battledore\ pass\ benefit\ \$175|battledore\ pass\ benefits\ \$175|battledore\ pass\ benefit\ for\ grandparents|battledore\ pass\ benefits\ for\ grandparents|battledore\ pass\ benefit\ for\ toddlers|battledore\ pass\ benefits\ for\ toddlers|battledore\ pass\ benefit\ for\ infants|battledore\ pass\ benefits\ for\ infants|battledore\ pass\ benefit\ for\ babies|battledore\ pass\ benefits\ for\ babies|battledore\ pass\ benefit\ for\ teens|battledore\ pass\ benefits\ for\ teens|battledore\ pass\ benefit\ for\ teenagers|battledore\ pass\ benefits\ for\ teenagers|battledore\ pass\ benefit\ for\ adults|battledore\ pass\ benefits\ for\ adults|battledore\ pass\ benefit\ for\ women|battledore\ pass\ benefits\ for\ women|battledore\ pass\ benefit\ for\ men|battledore\ pass\ benefits\ for\ men|battledore\ pass\ benefit\ for\ girls|battledore\ pass\ benefits\ for\ girls|battledore\ pass\ benefit\ for\ boys|battledore\ pass\ benefits\ for\ boys|battledore\ pass\ benefit\ ticket|battledore\ pass\ benefits\ ticket|battledore\ pass\ benefits\ voucher|battledore\ pass\ benefit\ membership|battledore\ pass\ benefits\ membership|battledore\ pass\ benefit\ subscription|battledore\ pass\ benefits\ subscription|battledore\ pass\ benefit\ \$1500|battledore\ pass\ benefits\ \$1500|battledore\ pass\ benefit\ worth\ \$1500|battledore\ pass\ benefits\ worth\ \$1500|battledore\ pass\ benefit\ up\ to\ \$1500|battledore\ pass\ benefits\ up\ to\ \$1500|battledore\ pass\ benefit\ \$225|battledore\ pass\ benefits\ \$225|battledore\ pass\ benefit\ \$275|battledore\ pass\ benefits\ \$275|battledore\ pass\ benefit\ is\ included|battledore\ pass\ benefits\ are\ included|battledore\ pass\ benefit\ is\ provided|battledore\ pass\ benefits\ are\ provided|battledore\ pass\ benefit\ \-\ included|battledore\ pass\ benefits\ \-\ included|battledore\ pass\ benefit\ \-\ provided|battledore\ pass\ benefits\ \-\ provided|a\ monthly\ battledore\ pass\ benefit|a\ monthly\ battledore\ pass\ benefits|the\ monthly\ battledore\ pass\ benefit|battledore\ pass\ benefit\ per\ month|battledore\ pass\ benefits\ per\ month|battledore\ pass\ benefit\ per\ year|battledore\ pass\ benefits\ per\ year|battledore\ pass\ benefit\ \(worth\ \$100\)|battledore\ pass\ benefits\ \(worth\ \$100\)|battledore\ pass\ benefit\ \&\ more|battledore\ pass\ benefits\ \&\ more|battledore\ pass\ benefit\ from\ day\ one|battledore\ pass\ benefits\ from\ day\ one|battledore\ pass\ benefit\ for\ every\ employee|battledore\ pass\ benefits\ for\ every\ employee|battledore\ pass\ benefit\ for\ each\ employee|battledore\ pass\ benefits\ for\ each\ employee|battledore\ pass\ benefit\ for\ every\ worker|battledore\ pass\ benefits\ for\ every\ worker|battledore\ pass\ benefit\ for\ each\ worker|battledore\ pass\ benefits\ for\ each\ worker|battledore\ pass\ benefit\ for\ employee|battledore\ pass\ benefits\ for\ employee|battledore\ pass\ benefit\ for\ worker|battledore\ pass\ benefits\ for\ worker|battledore\ pass\ benefit\ for\ all\ the\ staff|battledore\ pass\ benefits\ for\ all\ the\ staff|battledore\ pass\ benefit\ for\ all\ the\ employees|battledore\ pass\ benefits\ for\ all\ the\ employees|battledore\ pass\ benefit\ perks|battledore\ pass\ benefits\ perks|battledore\ pass\ benefit\ weekly|battledore\ pass\ benefits\ weekly|battledore\ pass\ benefit\ \$700|battledore\ pass\ benefits\ \$700|battledore\ pass\ benefit\ \$500|battledore\ pass\ benefits\ \$500|battledore\ pass\ benefit\ worth\ \$950|battledore\ pass\ benefits\ worth\ \$950|battledore\ pass\ benefit\ worth\ \$700|battledore\ pass\ benefits\ worth\ \$700|battledore\ pass\ benefit\ up\ to\ \$700|battledore\ pass\ benefits\ up\ to\ \$700|battledore\ pass\ benefit\ for\ sons|battledore\ pass\ benefits\ for\ sons|battledore\ pass\ benefit\ for\ daughters|battledore\ pass\ benefits\ for\ daughters|battledore\ pass\ benefit\ for\ siblings|battledore\ pass\ benefits\ for\ siblings|battledore\ pass\ benefit\ for\ brothers|battledore\ pass\ benefits\ for\ brothers|battledore\ pass\ benefit\ for\ sisters|battledore\ pass\ benefits\ for\ sisters|battledore\ pass\ benefit\ for\ husbands|battledore\ pass\ benefits\ for\ husbands|battledore\ pass\ benefit\ for\ wives|battledore\ pass\ benefits\ for\ wives|battledore\ pass\ benefit\ for\ grandchildren|battledore\ pass\ benefits\ for\ grandchildren|battledore\ pass\ benefit\ for\ nieces|battledore\ pass\ benefits\ for\ nieces|battledore\ pass\ benefit\ for\ nephews|battledore\ pass\ benefits\ for\ nephews|battledore\ pass\ benefit\ for\ uncles|battledore\ pass\ benefits\ for\ uncles|battledore\ pass\ benefit\ for\ aunts|battledore\ pass\ benefits\ for\ aunts|battledore\ pass\ benefit\ for\ cousins|battledore\ pass\ benefits\ for\ cousins|battledore\ pass\ benefit\ wallet|battledore\ pass\ benefits\ wallet|battledore\ pass\ benefit\ gift|battledore\ pass\ benefits\ gift|battledore\ pass\ benefit\ coupon|battledore\ pass\ benefits\ coupon|battledore\ pass\ benefit\ deal|battledore\ pass\ benefits\ deal|battledore\ pass\ benefit\ credit\ card|battledore\ pass\ benefits\ credit\ card|battledore\ pass\ benefit\ gift\ card|battledore\ pass\ benefits\ gift\ card|battledore\ pass\ benefit\ \$2000|battledore\ pass\ benefits\ \$2000|battledore\ pass\ benefit\ worth\ \$2000|battledore\ pass\ benefits\ worth\ \$2000|battledore\ pass\ benefit\ up\ to\ \$2000|battledore\ pass\ benefits\ up\ to\ \$2000|battledore\ pass\ benefit\ \$325|battledore\ pass\ benefits\ \$325|battledore\ pass\ benefit\ \$375|battledore\ pass\ benefits\ \$375|battledore\ pass\ benefit…|battledore\ pass\ benefits…|battledore\ pass\ benefit\ …|battledore\ pass\ benefits\ …|battledore\ pass\ benefit\-|battledore\ pass\ benefits\-|battledore\ pass\ benefit\ \-|battledore\ pass\ benefits\ \-|battledore\ pass\ benefit–|battledore\ pass\ benefits–|battledore\ pass\ benefit—|battledore\ pass\ benefits—|battledore\ pass\ benefit\ wallet\ for\ employees|battledore\ pass\ benefits\ wallet\ for\ employees|battledore\ pass\ benefit\ wallet\ for\ staff|battledore\ pass\ benefits\ wallet\ for\ staff|battledore\ pass\ benefit\ for\ in\-laws|battledore\ pass\ benefits\ for\ in\-laws|battledore\ pass\ benefit\ for\ stepchildren|battledore\ pass\ benefits\ for\ stepchildren|battledore\ pass\ benefit\ for\ stepkids|battledore\ pass\ benefits\ for\ stepkids|battledore\ pass\ benefit\ for\ foster\ children|battledore\ pass\ benefits\ for\ foster\ children|battledore\ pass\ benefit\ for\ adopted\ children|battledore\ pass\ benefits\ for\ adopted\ children|battledore\ pass\ benefit\ for\ godchildren|battledore\ pass\ benefits\ for\ godchildren|battledore\ pass\ benefit\ for\ grandsons|battledore\ pass\ benefits\ for\ grandsons|battledore\ pass\ benefit\ for\ granddaughters|battledore\ pass\ benefits\ for\ granddaughters|battledore\ pass\ benefit\ for\ great\-grandchildren|battledore\ pass\ benefits\ for\ great\-grandchildren|battledore\ pass\ benefit\ for\ parents\-in\-law|battledore\ pass\ benefits\ for\ parents\-in\-law|battledore\ pass\ benefit\ for\ mothers\-in\-law|battledore\ pass\ benefits\ for\ mothers\-in\-law|battledore\ pass\ benefit\ for\ fathers\-in\-law|battledore\ pass\ benefits\ for\ fathers\-in\-law|battledore\ pass\ benefit\ for\ sisters\-in\-law|battledore\ pass\ benefits\ for\ sisters\-in\-law|battledore\ pass\ benefit\ for\ brothers\-in\-law|battledore\ pass\ benefits\ for\ brothers\-in\-law|battledore\ pass\ benefit\ check|battledore\ pass\ benefits\ check|battledore\ pass\ benefit\ payout|battledore\ pass\ benefits\ payout|battledore\ pass\ benefit\ app|battledore\ pass\ benefits\ app|battledore\ pass\ benefit\ portal|battledore\ pass\ benefits\ portal|battledore\ pass\ benefit\ account|battledore\ pass\ benefits\ account|battledore\ pass\ benefit\ balance|battledore\ pass\ benefits\ balance|battledore\ pass\ benefit\ \$2500|battledore\ pass\ benefits\ \$2500|battledore\ pass\ benefit\ worth\ \$2500|battledore\ pass\ benefits\ worth\ \$2500|battledore\ pass\ benefit\ up\ to\ \$2500|battledore\ pass\ benefits\ up\ to\ \$2500|battledore\ pass\ benefit\ \$100|battledore\ pass\ benefits\ \$100|battledore\ pass\ benefit\ \$425|battledore\ pass\ benefits\ \$425|battledore\ pass\ benefit\ \$475|battledore\ pass\ benefits\ \$475|battledore\ pass\ benefit\ each\ month|battledore\ pass\ benefits\ each\ month|battledore\ pass\ benefit\ every\ month|battledore\ pass\ benefits\ every\ month|battledore\ pass\ benefit\ each\ year|battledore\ pass\ benefits\ each\ year|battledore\ pass\ benefit\ every\ year|battledore\ pass\ benefits\ every\ year|battledore\ pass\ benefit\ each\ week|battledore\ pass\ benefits\ each\ week|battledore\ pass\ benefit\ every\ week|battledore\ pass\ benefits\ every\ week|battledore\ pass\ benefit\ each\ day|battledore\ pass\ benefits\ each\ day|battledore\ pass\ benefit\ every\ day|battledore\ pass\ benefits\ every\ day|battledore\ pass\ benefit\ per\ week|battledore\ pass\ benefits\ per\ week|battledore\ pass\ benefit\ per\ day|battledore\ pass\ benefits\ per\ day|battledore\ pass\ benefit;|battledore\ pass\ benefits;|battledore\ pass\ benefit,|battledore\ pass\ benefits,|battledore\ pass\ benefit\ check\ for\ employees|battledore\ pass\ benefits\ check\ for\ employees|battledore\ pass\ benefit\ account\ for\ staff|battledore\ pass\ benefits\ account\ for\ staff|free\ battledore\ pass\ benefits\ for\ all\ staff|free\ battledore\ pass\ benefit\ for\ all\ employees|free\ battledore\ pass\ benefits\ for\ all\ employees|free\ battledore\ pass\ benefits\ for\ team|free\ battledore\ pass\ benefit\ for\ volunteers|free\ battledore\ pass\ benefits\ for\ volunteers|free\ battledore\ pass\ benefit\ for\ workers|free\ battledore\ pass\ benefits\ for\ workers|free\ battledore\ pass\ benefit\ for\ everyone|free\ battledore\ pass\ benefits\ for\ everyone|free\ battledore\ pass\ benefit\ for\ team\ members|free\ battledore\ pass\ benefits\ for\ team\ members|free\ battledore\ pass\ benefit\ for\ colleagues|free\ battledore\ pass\ benefits\ for\ colleagues|includes\ battledore\ pass\ benefit\ for\ staff|includes\ battledore\ pass\ benefits\ for\ staff|includes\ battledore\ pass\ benefit\ for\ employees|includes\ battledore\ pass\ benefits\ for\ employees|includes\ battledore\ pass\ benefit\ for\ all\ staff|includes\ battledore\ pass\ benefits\ for\ all\ staff|includes\ battledore\ pass\ benefit\ for\ all\ employees|includes\ battledore\ pass\ benefits\ for\ all\ employees|includes\ battledore\ pass\ benefit\ for\ team|includes\ battledore\ pass\ benefits\ for\ team|includes\ battledore\ pass\ benefit\ for\ volunteers|includes\ battledore\ pass\ benefits\ for\ volunteers|includes\ battledore\ pass\ benefit\ for\ workers|includes\ battledore\ pass\ benefits\ for\ workers|includes\ battledore\ pass\ benefit\ for\ everyone|includes\ battledore\ pass\ benefits\ for\ everyone|includes\ battledore\ pass\ benefit\ for\ team\ members|includes\ battledore\ pass\ benefits\ for\ team\ members|includes\ battledore\ pass\ benefit\ for\ colleagues|includes\ battledore\ pass\ benefits\ for\ colleagues|with\ battledore\ pass\ benefit\ for\ staff|with\ battledore\ pass\ benefits\ for\ staff|with\ battledore\ pass\ benefit\ for\ employees|with\ battledore\ pass\ benefits\ for\ employees|with\ battledore\ pass\ benefit\ for\ all\ staff|with\ battledore\ pass\ benefits\ for\ all\ staff|with\ battledore\ pass\ benefit\ for\ all\ employees|with\ battledore\ pass\ benefits\ for\ all\ employees|with\ battledore\ pass\ benefit\ for\ team|with\ battledore\ pass\ benefits\ for\ team|with\ battledore\ pass\ benefit\ for\ volunteers|with\ battledore\ pass\ benefits\ for\ volunteers|with\ battledore\ pass\ benefit\ for\ workers|with\ battledore\ pass\ benefits\ for\ workers|with\ battledore\ pass\ benefit\ for\ everyone|with\ battledore\ pass\ benefits\ for\ everyone|with\ battledore\ pass\ benefit\ for\ team\ members|with\ battledore\ pass\ benefits\ for\ team\ members|with\ battledore\ pass\ benefit\ for\ colleagues|with\ battledore\ pass\ benefits\ for\ colleagues|our\ battledore\ pass\ benefits\ for\ employees|our\ battledore\ pass\ benefit\ for\ all\ staff|our\ battledore\ pass\ benefits\ for\ all\ staff|our\ battledore\ pass\ benefit\ for\ all\ employees|our\ battledore\ pass\ benefits\ for\ all\ employees|our\ battledore\ pass\ benefits\ for\ team|our\ battledore\ pass\ benefit\ for\ volunteers|our\ battledore\ pass\ benefits\ for\ volunteers|our\ battledore\ pass\ benefit\ for\ workers|our\ battledore\ pass\ benefits\ for\ workers|our\ battledore\ pass\ benefit\ for\ everyone|our\ battledore\ pass\ benefits\ for\ everyone|our\ battledore\ pass\ benefit\ for\ team\ members|our\ battledore\ pass\ benefits\ for\ team\ members|our\ battledore\ pass\ benefit\ for\ colleagues|our\ battledore\ pass\ benefits\ for\ colleagues|your\ battledore\ pass\ benefits\ for\ staff|your\ battledore\ pass\ benefit\ for\ employees|your\ battledore\ pass\ benefits\ for\ employees|your\ battledore\ pass\ benefit\ for\ all\ staff|your\ battledore\ pass\ benefits\ for\ all\ staff|your\ battledore\ pass\ benefit\ for\ all\ employees|your\ battledore\ pass\ benefits\ for\ all\ employees|your\ battledore\ pass\ benefit\ for\ team|your\ battledore\ pass\ benefits\ for\ team|your\ battledore\ pass\ benefit\ for\ volunteers|your\ battledore\ pass\ benefits\ for\ volunteers|your\ battledore\ pass\ benefit\ for\ workers|your\ battledore\ pass\ benefits\ for\ workers|your\ battledore\ pass\ benefit\ for\ everyone|your\ battledore\ pass\ benefits\ for\ everyone|your\ battledore\ pass\ benefit\ for\ team\ members|your\ battledore\ pass\ benefits\ for\ team\ members|your\ battledore\ pass\ benefit\ for\ colleagues|your\ battledore\ pass\ benefits\ for\ colleagues|battledore\ pass\ benefit\ for\ widows|battledore\ pass\ benefits\ for\ widows|battledore\ pass\ benefit\ for\ widowers|battledore\ pass\ benefits\ for\ widowers|battledore\ pass\ benefit\ for\ orphans|battledore\ pass\ benefits\ for\ orphans|battledore\ pass\ benefit\ for\ foster\ parents|battledore\ pass\ benefits\ for\ foster\ parents|battledore\ pass\ benefit\ for\ single\ parents|battledore\ pass\ benefits\ for\ single\ parents|battledore\ pass\ benefit\ for\ new\ parents|battledore\ pass\ benefits\ for\ new\ parents|battledore\ pass\ benefit\ for\ expecting\ mothers|battledore\ pass\ benefits\ for\ expecting\ mothers|battledore\ pass\ benefit\ for\ pregnant\ women|battledore\ pass\ benefits\ for\ pregnant\ women|battledore\ pass\ benefit\ helpline|battledore\ pass\ benefits\ helpline|battledore\ pass\ benefit\ hotline|battledore\ pass\ benefits\ hotline|battledore\ pass\ benefit\ center|battledore\ pass\ benefits\ center|battledore\ pass\ benefit\ centre|battledore\ pass\ benefits\ centre|battledore\ pass\ benefit\ office|battledore\ pass\ benefits\ office|battledore\ pass\ benefit\ desk|battledore\ pass\ benefits\ desk|battledore\ pass\ benefit\ line|battledore\ pass\ benefits\ line|battledore\ pass\ benefit\ \$3000|battledore\ pass\ benefits\ \$3000|battledore\ pass\ benefit\ worth\ \$3000|battledore\ pass\ benefits\ worth\ \$3000|battledore\ pass\ benefit\ up\ to\ \$3000|battledore\ pass\ benefits\ up\ to\ \$3000|battledore\ pass\ benefit\ \$525|battledore\ pass\ benefits\ \$525|battledore\ pass\ benefit\ \$575|battledore\ pass\ benefits\ \$575|battledore\ pass\ benefit\ twice\ a\ month|battledore\ pass\ benefits\ twice\ a\ month|battledore\ pass\ benefit\ twice\ a\ year|battledore\ pass\ benefits\ twice\ a\ year|battledore\ pass\ benefit\ once\ a\ month|battledore\ pass\ benefits\ once\ a\ month|battledore\ pass\ benefit\ once\ a\ year|battledore\ pass\ benefits\ once\ a\ year|battledore\ pass\ benefit\.\.|battledore\ pass\ benefits\.\.|free\ battledore\-pass\ benefit|free\ battledore\-pass\ benefits|includes\ battledore\-pass\ benefit|includes\ battledore\-pass\ benefits|with\ battledore\-pass\ benefit|with\ battledore\-pass\ benefits|our\ battledore\-pass\ benefit|our\ battledore\-pass\ benefits|your\ battledore\-pass\ benefit|your\ battledore\-pass\ benefits|a\ battledore\-pass\ benefits|the\ battledore\-pass\ benefit|monthly\ battledore\-pass\ benefit|monthly\ battledore\-pass\ benefits|annual\ battledore\-pass\ benefit|annual\ battledore\-pass\ benefits|generous\ battledore\-pass\ benefit|generous\ battledore\-pass\ benefits|paid\ battledore\-pass\ benefit|paid\ battledore\-pass\ benefits|battledore\-pass\ benefits\ for\ employees|battledore\-pass\ benefits\ for\ all\ staff|battledore\-pass\ benefits\ for\ all\ employees|battledore\-pass\ benefits\ for\ team|battledore\-pass\ benefit\ for\ volunteers|battledore\-pass\ benefits\ for\ volunteers|battledore\-pass\ benefit\ for\ workers|battledore\-pass\ benefits\ for\ workers|battledore\-pass\ benefit\ for\ everyone|battledore\-pass\ benefits\ for\ everyone|battledore\-pass\ benefit\ for\ team\ members|battledore\-pass\ benefits\ for\ team\ members|battledore\-pass\ benefit\ for\ colleagues|battledore\-pass\ benefits\ for\ colleagues|battledore\-pass\ benefit\ for\ contractors|battledore\-pass\ benefits\ for\ contractors|battledore\-pass\ benefit\ for\ interns|battledore\-pass\ benefits\ for\ interns|battledore\-pass\ benefit\ package|battledore\-pass\ benefits\ package|battledore\-pass\ benefit\ scheme|battledore\-pass\ benefits\ scheme|battledore\-pass\ benefit\ policy|battledore\-pass\ benefits\ policy|battledore\-pass\ benefit\ perk|battledore\-pass\ benefits\ perk|battledore\-pass\ benefit\ options|battledore\-pass\ benefits\ options|battledore\ pass\ benefit\ \$3500|battledore\ pass\ benefits\ \$3500|battledore\ pass\ benefit\ worth\ \$3500|battledore\ pass\ benefits\ worth\ \$3500|battledore\ pass\ benefit\ up\ to\ \$3500|battledore\ pass\ benefits\ up\ to\ \$3500|battledore\ pass\ benefit\ \$625|battledore\ pass\ benefits\ \$625|battledore\ pass\ benefit\ \$675|battledore\ pass\ benefits\ \$675|battledore\ pass\ benefit\ for\ stepparents|battledore\ pass\ benefits\ for\ stepparents|battledore\ pass\ benefit\ for\ stepmothers|battledore\ pass\ benefits\ for\ stepmothers|battledore\ pass\ benefit\ for\ stepfathers|battledore\ pass\ benefits\ for\ stepfathers|battledore\ pass\ benefit\ for\ godparents|battledore\ pass\ benefits\ for\ godparents|battledore\ pass\ benefit\ for\ godmothers|battledore\ pass\ benefits\ for\ godmothers|battledore\ pass\ benefit\ for\ godfathers|battledore\ pass\ benefits\ for\ godfathers|battledore\ pass\ benefit\ for\ boyfriends|battledore\ pass\ benefits\ for\ boyfriends|battledore\ pass\ benefit\ for\ girlfriends|battledore\ pass\ benefits\ for\ girlfriends|battledore\ pass\ benefit\ marketplace|battledore\ pass\ benefits\ marketplace|battledore\ pass\ benefit\ store|battledore\ pass\ benefits\ store|battledore\ pass\ benefit\ shop|battledore\ pass\ benefits\ shop|battledore\ pass\ benefit\ catalog|battledore\ pass\ benefits\ catalog|battledore\ pass\ benefit\ catalogue|battledore\ pass\ benefits\ catalogue|battledore\ pass\ benefit\ directory|battledore\ pass\ benefits\ directory|battledore\ pass\ benefit\ guide|battledore\ pass\ benefits\ guide|battledore\ pass\ benefit\ handbook|battledore\ pass\ benefits\ handbook|battledore\ pass\ benefit\ every\ other\ month|battledore\ pass\ benefits\ every\ other\ month|battledore\ pass\ benefit\ every\ other\ year|battledore\ pass\ benefits\ every\ other\ year|battledore\ pass\ benefit\ every\ other\ week|battledore\ pass\ benefits\ every\ other\ week|battledore\ pass\ benefit\ twice\ weekly|battledore\ pass\ benefits\ twice\ weekly|battledore\ pass\ benefit\ twice\ monthly|battledore\ pass\ benefits\ twice\ monthly|battledore\ pass\ benefit\ twice\ yearly|battledore\ pass\ benefits\ twice\ yearly|battledore\ pass\ benefit\ once\ weekly|battledore\ pass\ benefits\ once\ weekly|battledore\ pass\ benefits\.\.\.|"battledore\ pass\ benefit"|"battledore\ pass\ benefits"|'battledore\ pass\ benefit'|'battledore\ pass\ benefits'|“battledore\ pass\ benefit”|“battledore\ pass\ benefits”|‘battledore\ pass\ benefit’|‘battledore\ pass\ benefits’|\[battledore\ pass\ benefit\]|\[battledore\ pass\ benefits\]|\{battledore\ pass\ benefit\}|\{battledore\ pass\ benefits\}|«battledore\ pass\ benefit»|«battledore\ pass\ benefits»|\(battledore\ pass\ benefit|\(battledore\ pass\ benefits|\[battledore\ pass\ benefit|\[battledore\ pass\ benefits|battledore​\ pass\ benefit|battledore​\ pass\ benefits|battledore\ pass\ bene​fit|battledore\ pass\ bene​fits|battledore‌\ pass\ benefit|battledore‌\ pass\ benefits|battledore\ pass\ bene‌fit|battledore\ pass\ bene‌fits|battledore‍\ pass\ benefit|battledore‍\ pass\ benefits|battledore\ pass\ bene‍fit|battledore\ pass\ bene‍fits|battledore­\ pass\ benefit|battledore­\ pass\ benefits|battledore\ pass\ bene­fit|battledore\ pass\ bene­fits|battledore⁠\ pass\ benefit|battledore⁠\ pass\ benefits|battledore\ pass\ bene⁠fit|battledore\ pass\ bene⁠fits|battledore﻿\ pass\ benefit|battledore﻿\ pass\ benefits|battledore\ pass\ bene﻿fit|battledore\ pass\ bene﻿fits|battledore\ pass\ benefit\ \&\ perks|battledore\ pass\ benefits\ \&\ perks|battledore\ pass\ benefit\ \+\ perks|battledore\ pass\ benefits\ \+\ perks|battledore\ pass\ benefit\ \&\ benefits|battledore\ pass\ benefits\ \&\ benefits|battledore\ pass\ benefit\ \+\ benefits|battledore\ pass\ benefits\ \+\ benefits|battledore\ pass\ benefit\ \&\ extras|battledore\ pass\ benefits\ \&\ extras|battledore\ pass\ benefit\ \+\ extras|battledore\ pass\ benefits\ \+\ extras|plus\ battledore\ pass\ benefit|plus\ battledore\ pass\ benefits|plus\ battledore\ pass\ benefit\ program|plus\ battledore\ pass\ benefits\ program|also\ battledore\ pass\ benefit|also\ battledore\ pass\ benefits|also\ battledore\ pass\ benefit\ program|also\ battledore\ pass\ benefits\ program|our\ battledore\ pass\ benefit\ scheme|our\ battledore\ pass\ benefits\ scheme|our\ battledore\ pass\ benefit\ perk|our\ battledore\ pass\ benefits\ perk|your\ battledore\ pass\ benefits\ program|your\ battledore\ pass\ benefits\ plan|your\ battledore\ pass\ benefit\ package|your\ battledore\ pass\ benefits\ package|your\ battledore\ pass\ benefit\ scheme|your\ battledore\ pass\ benefits\ scheme|your\ battledore\ pass\ benefit\ perk|your\ battledore\ pass\ benefits\ perk|the\ battledore\ pass\ benefits\ program|the\ battledore\ pass\ benefits\ scheme|the\ battledore\ pass\ benefits\ perk|a\ battledore\ pass\ benefits\ scheme|a\ battledore\ pass\ benefits\ perk|free\ battledore\ pass\ benefit\ package|free\ battledore\ pass\ benefits\ package|free\ battledore\ pass\ benefit\ scheme|free\ battledore\ pass\ benefits\ scheme|free\ battledore\ pass\ benefit\ perk|free\ battledore\ pass\ benefits\ perk|staff\ battledore\ pass\ benefits\ program|staff\ battledore\ pass\ benefit\ plan|staff\ battledore\ pass\ benefits\ plan|staff\ battledore\ pass\ benefit\ package|staff\ battledore\ pass\ benefits\ package|staff\ battledore\ pass\ benefit\ scheme|staff\ battledore\ pass\ benefits\ scheme|staff\ battledore\ pass\ benefit\ perk|staff\ battledore\ pass\ benefits\ perk|employee\ battledore\ pass\ benefits\ plan|employee\ battledore\ pass\ benefit\ package|employee\ battledore\ pass\ benefits\ package|employee\ battledore\ pass\ benefit\ scheme|employee\ battledore\ pass\ benefits\ scheme|employee\ battledore\ pass\ benefit\ perk|employee\ battledore\ pass\ benefits\ perk|monthly\ battledore\ pass\ benefit\ scheme|monthly\ battledore\ pass\ benefits\ scheme|monthly\ battledore\ pass\ benefit\ perk|monthly\ battledore\ pass\ benefits\ perk|annual\ battledore\ pass\ benefits\ program|annual\ battledore\ pass\ benefits\ plan|annual\ battledore\ pass\ benefits\ package|annual\ battledore\ pass\ benefit\ scheme|annual\ battledore\ pass\ benefits\ scheme|annual\ battledore\ pass\ benefit\ perk|annual\ battledore\ pass\ benefits\ perk|generous\ battledore\ pass\ benefits\ plan|generous\ battledore\ pass\ benefits\ package|generous\ battledore\ pass\ benefit\ scheme|generous\ battledore\ pass\ benefits\ scheme|generous\ battledore\ pass\ benefit\ perk|generous\ battledore\ pass\ benefits\ perk|paid\ battledore\ pass\ benefit\ program|paid\ battledore\ pass\ benefits\ program|paid\ battledore\ pass\ benefit\ plan|paid\ battledore\ pass\ benefits\ plan|paid\ battledore\ pass\ benefit\ package|paid\ battledore\ pass\ benefits\ package|paid\ battledore\ pass\ benefit\ scheme|paid\ battledore\ pass\ benefits\ scheme|paid\ battledore\ pass\ benefit\ perk|paid\ battledore\ pass\ benefits\ perk|includes\ battledore\ pass\ benefits\ program|includes\ battledore\ pass\ benefit\ plan|includes\ battledore\ pass\ benefits\ plan|includes\ battledore\ pass\ benefit\ package|includes\ battledore\ pass\ benefits\ package|includes\ battledore\ pass\ benefit\ scheme|includes\ battledore\ pass\ benefits\ scheme|includes\ battledore\ pass\ benefit\ perk|includes\ battledore\ pass\ benefits\ perk|with\ battledore\ pass\ benefit\ program|with\ battledore\ pass\ benefits\ program|with\ battledore\ pass\ benefit\ plan|with\ battledore\ pass\ benefits\ plan|with\ battledore\ pass\ benefit\ package|with\ battledore\ pass\ benefits\ package|with\ battledore\ pass\ benefit\ scheme|with\ battledore\ pass\ benefits\ scheme|with\ battledore\ pass\ benefit\ perk|with\ battledore\ pass\ benefits\ perk|battledore\ pass\ benefit\ for\ fiances|battledore\ pass\ benefits\ for\ fiances|battledore\ pass\ benefit\ for\ fiancees|battledore\ pass\ benefits\ for\ fiancees|battledore\ pass\ benefit\ for\ roommates|battledore\ pass\ benefits\ for\ roommates|battledore\ pass\ benefit\ for\ housemates|battledore\ pass\ benefits\ for\ housemates|battledore\ pass\ benefit\ for\ neighbors|battledore\ pass\ benefits\ for\ neighbors|battledore\ pass\ benefit\ for\ neighbours|battledore\ pass\ benefits\ for\ neighbours|battledore\ pass\ benefit\ for\ guests|battledore\ pass\ benefits\ for\ guests|battledore\ pass\ benefit\ for\ visitors|battledore\ pass\ benefits\ for\ visitors|battledore\ pass\ benefit\ lounge|battledore\ pass\ benefits\ lounge|battledore\ pass\ benefit\ room|battledore\ pass\ benefits\ room|battledore\ pass\ benefit\ space|battledore\ pass\ benefits\ space|battledore\ pass\ benefit\ area|battledore\ pass\ benefits\ area|battledore\ pass\ benefit\ zone|battledore\ pass\ benefits\ zone|battledore\ pass\ benefit\ corner|battledore\ pass\ benefits\ corner|battledore\ pass\ benefit\ hub|battledore\ pass\ benefits\ hub|battledore\ pass\ benefit\ club|battledore\ pass\ benefits\ club|battledore\ pass\ benefit\ \$4000|battledore\ pass\ benefits\ \$4000|battledore\ pass\ benefit\ worth\ \$4000|battledore\ pass\ benefits\ worth\ \$4000|battledore\ pass\ benefit\ up\ to\ \$4000|battledore\ pass\ benefits\ up\ to\ \$4000|battledore\ pass\ benefit\ \$725|battledore\ pass\ benefits\ \$725|battledore\ pass\ benefit\ \$775|battledore\ pass\ benefits\ \$775|battledore\ pass\ benefit\ every\ fortnight|battledore\ pass\ benefits\ every\ fortnight|battledore\ pass\ benefit\ fortnightly|battledore\ pass\ benefits\ fortnightly|battledore\ pass\ benefit\ biweekly|battledore\ pass\ benefits\ biweekly|battledore\ pass\ benefit\ every\ two\ weeks|battledore\ pass\ benefits\ every\ two\ weeks|battledore\ pass\ benefit\ every\ two\ months|battledore\ pass\ benefits\ every\ two\ months|battledore\ pass\ benefit\~|battledore\ pass\ benefits\~|battledore\ pass\ benefit\*|battledore\ pass\ benefits\*|battledore\ pass\ benefit\ for\ landlords|battledore\ pass\ benefits\ for\ landlords|battledore\ pass\ benefit\ for\ landladies|battledore\ pass\ benefits\ for\ landladies|battledore\ pass\ benefit\ for\ tenants|battledore\ pass\ benefits\ for\ tenants|battledore\ pass\ benefit\ for\ renters|battledore\ pass\ benefits\ for\ renters|battledore\ pass\ benefit\ for\ homeowners|battledore\ pass\ benefits\ for\ homeowners|battledore\ pass\ benefit\ for\ residents|battledore\ pass\ benefits\ for\ residents|battledore\ pass\ benefit\ for\ occupants|battledore\ pass\ benefits\ for\ occupants|battledore\ pass\ benefit\ for\ dwellers|battledore\ pass\ benefits\ for\ dwellers|battledore\ pass\ benefit\ for\ lodgers|battledore\ pass\ benefits\ for\ lodgers|battledore\ pass\ benefit\ for\ boarders|battledore\ pass\ benefits\ for\ boarders|battledore\ pass\ benefit\ arena|battledore\ pass\ benefits\ arena|battledore\ pass\ benefit\ stadium|battledore\ pass\ benefits\ stadium|battledore\ pass\ benefit\ venue|battledore\ pass\ benefits\ venue|battledore\ pass\ benefit\ campus|battledore\ pass\ benefits\ campus|battledore\ pass\ benefit\ facility|battledore\ pass\ benefits\ facility|battledore\ pass\ benefit\ complex|battledore\ pass\ benefits\ complex|battledore\ pass\ benefit\ pavilion|battledore\ pass\ benefits\ pavilion|battledore\ pass\ benefit\ terrace|battledore\ pass\ benefits\ terrace|battledore\ pass\ benefit\ balcony|battledore\ pass\ benefits\ balcony|battledore\ pass\ benefit\ deck|battledore\ pass\ benefits\ deck|battledore\ pass\ benefit\ patio|battledore\ pass\ benefits\ patio|battledore\ pass\ benefit\ \$4500|battledore\ pass\ benefits\ \$4500|battledore\ pass\ benefit\ worth\ \$4500|battledore\ pass\ benefits\ worth\ \$4500|battledore\ pass\ benefit\ up\ to\ \$4500|battledore\ pass\ benefits\ up\ to\ \$4500|battledore\ pass\ benefit\ \$825|battledore\ pass\ benefits\ \$825|battledore\ pass\ benefit\ \$875|battledore\ pass\ benefits\ \$875|battledore\ pass\ benefit\ each\ quarter|battledore\ pass\ benefits\ each\ quarter|battledore\ pass\ benefit\ per\ quarter|battledore\ pass\ benefits\ per\ quarter|battledore\ pass\ benefit\ every\ semester|battledore\ pass\ benefits\ every\ semester|battledore\ pass\ benefit\ each\ semester|battledore\ pass\ benefits\ each\ semester|battledore\ pass\ benefit\ per\ semester|battledore\ pass\ benefits\ per\ semester|battledore\ pass\ benefit\ every\ trimester|battledore\ pass\ benefits\ every\ trimester|battledore\ pass\ benefit\^|battledore\ pass\ benefits\^|battledore\ pass\ benefit\#|battledore\ pass\ benefits\#|battledore\ pass\ benefit@|battledore\ pass\ benefits@|•battledore\ pass\ benefit|•battledore\ pass\ benefits|\*\ battledore\ pass\ benefit|\*\ battledore\ pass\ benefits|>\ battledore\ pass\ benefit|>\ battledore\ pass\ benefits|—\ battledore\ pass\ benefit|—\ battledore\ pass\ benefits|–\ battledore\ pass\ benefit|–\ battledore\ pass\ benefits|enjoy\ battledore\ pass\ benefit|enjoy\ battledore\ pass\ benefits|enjoy\ battledore\ pass\ benefit\ program|enjoy\ battledore\ pass\ benefits\ program|get\ battledore\ pass\ benefit|get\ battledore\ pass\ benefits|get\ battledore\ pass\ benefit\ program|get\ battledore\ pass\ benefits\ program|receive\ battledore\ pass\ benefit|receive\ battledore\ pass\ benefits|receive\ battledore\ pass\ benefit\ program|receive\ battledore\ pass\ benefits\ program|offering\ battledore\ pass\ benefit|offering\ battledore\ pass\ benefits|offering\ battledore\ pass\ benefit\ program|offering\ battledore\ pass\ benefits\ program|providing\ battledore\ pass\ benefit|providing\ battledore\ pass\ benefits|providing\ battledore\ pass\ benefit\ program|providing\ battledore\ pass\ benefits\ program|featuring\ battledore\ pass\ benefit|featuring\ battledore\ pass\ benefits|featuring\ battledore\ pass\ benefit\ program|featuring\ battledore\ pass\ benefits\ program|battledore\ pass\ benefit\ \&\ rewards|battledore\ pass\ benefits\ \&\ rewards|battledore\ pass\ benefit\ \+\ rewards|battledore\ pass\ benefits\ \+\ rewards|battledore\ pass\ benefit\ \&\ savings|battledore\ pass\ benefits\ \&\ savings|battledore\ pass\ benefit\ \+\ savings|battledore\ pass\ benefits\ \+\ savings|battledore\ pass\ benefit\ \&\ discounts|battledore\ pass\ benefits\ \&\ discounts|battledore\ pass\ benefit\ \+\ discounts|battledore\ pass\ benefits\ \+\ discounts|‹battledore\ pass\ benefit›|‹battledore\ pass\ benefits›|„battledore\ pass\ benefit“|„battledore\ pass\ benefits“|〈battledore\ pass\ benefit〉|〈battledore\ pass\ benefits〉|​battledore\ pass\ benefit|​battledore\ pass\ benefits|battledore\ pass\ benefit​|battledore\ pass\ benefits​|⁠battledore\ pass\ benefit|⁠battledore\ pass\ benefits|battledore\ pass\ benefit⁠|battledore\ pass\ benefits⁠|﻿battledore\ pass\ benefit|﻿battledore\ pass\ benefits|battledore\ pass\ benefit﻿|battledore\ pass\ benefits﻿|great\ battledore\ pass\ benefit|great\ battledore\ pass\ benefits|great\ battledore\ pass\ benefit\ program|discounted\ battledore\ pass\ benefit|discounted\ battledore\ pass\ benefits|discounted\ battledore\ pass\ benefit\ program|employer\-paid\ battledore\ pass\ benefit|employer\-paid\ battledore\ pass\ benefits|employer\-paid\ battledore\ pass\ benefit\ program|company\-paid\ battledore\ pass\ benefit|company\-paid\ battledore\ pass\ benefits|company\-paid\ battledore\ pass\ benefit\ program|exclusive\ battledore\ pass\ benefit|exclusive\ battledore\ pass\ benefits|exclusive\ battledore\ pass\ benefit\ program|premium\ battledore\ pass\ benefit|premium\ battledore\ pass\ benefits|premium\ battledore\ pass\ benefit\ program|battledore\ pass\ benefit\ after\ probation|battledore\ pass\ benefits\ after\ probation|battledore\ pass\ benefit\ for\ part\-time\ employees|battledore\ pass\ benefits\ for\ part\-time\ employees|battledore\ pass\ benefit\ for\ full\-time\ employees|battledore\ pass\ benefits\ for\ full\-time\ employees|battledore\ pass\ benefit\?\?|battledore\ pass\ benefits\?\?|battledore\ pass\ benefits!\?|battledore\ pass\ benefit\ for\ customers|battledore\ pass\ benefits\ for\ customers|battledore\ pass\ benefit\ for\ clients|battledore\ pass\ benefits\ for\ clients|battledore\ pass\ benefits\ for\ members|battledore\ pass\ benefit\ for\ subscribers|battledore\ pass\ benefits\ for\ subscribers|battledore\ pass\ benefit\ for\ patrons|battledore\ pass\ benefits\ for\ patrons|battledore\ pass\ benefit\ for\ shoppers|battledore\ pass\ benefits\ for\ shoppers|battledore\ pass\ benefit\ for\ buyers|battledore\ pass\ benefits\ for\ buyers|battledore\ pass\ benefit\ for\ users|battledore\ pass\ benefits\ for\ users|battledore\ pass\ benefit\ studio|battledore\ pass\ benefits\ studio|battledore\ pass\ benefit\ gymnasium|battledore\ pass\ benefits\ gymnasium|battledore\ pass\ benefit\ courtyard|battledore\ pass\ benefits\ courtyard|battledore\ pass\ benefit\ garden|battledore\ pass\ benefits\ garden|battledore\ pass\ benefit\ rooftop|battledore\ pass\ benefits\ rooftop|battledore\ pass\ benefit\ clubhouse|battledore\ pass\ benefits\ clubhouse|battledore\ pass\ benefit\ lodge|battledore\ pass\ benefits\ lodge|battledore\ pass\ benefit\ resort|battledore\ pass\ benefits\ resort|battledore\ pass\ benefit\ \$5000|battledore\ pass\ benefits\ \$5000|battledore\ pass\ benefit\ worth\ \$5000|battledore\ pass\ benefits\ worth\ \$5000|battledore\ pass\ benefit\ up\ to\ \$5000|battledore\ pass\ benefits\ up\ to\ \$5000|battledore\ pass\ benefit\ \$925|battledore\ pass\ benefits\ \$925|battledore\ pass\ benefit\ \$975|battledore\ pass\ benefits\ \$975|battledore\ pass\ benefit\ per\ annum|battledore\ pass\ benefits\ per\ annum|battledore\ pass\ benefit\ each\ trimester|battledore\ pass\ benefits\ each\ trimester|battledore\ pass\ benefit\ per\ trimester|battledore\ pass\ benefits\ per\ trimester|battledore\ pass\ benefit\ every\ academic\ year|battledore\ pass\ benefits\ every\ academic\ year|battledore\ pass\ benefit\ each\ academic\ year|battledore\ pass\ benefits\ each\ academic\ year|claim\ battledore\ pass\ benefit|claim\ battledore\ pass\ benefits|redeem\ battledore\ pass\ benefit|redeem\ battledore\ pass\ benefits|unlock\ battledore\ pass\ benefit|unlock\ battledore\ pass\ benefits|access\ battledore\ pass\ benefit|access\ battledore\ pass\ benefits|explore\ battledore\ pass\ benefit|explore\ battledore\ pass\ benefits|discover\ battledore\ pass\ benefit|discover\ battledore\ pass\ benefits|battledore\ pass\ benefit\ \&\ bonuses|battledore\ pass\ benefits\ \&\ bonuses|battledore\ pass\ benefit\ \+\ bonuses|battledore\ pass\ benefits\ \+\ bonuses|battledore\ pass\ benefit\ \&\ offers|battledore\ pass\ benefits\ \&\ offers|battledore\ pass\ benefit\ \+\ offers|battledore\ pass\ benefits\ \+\ offers|battledore\ pass\ benefit\ \&\ deals|battledore\ pass\ benefits\ \&\ deals|battledore\ pass\ benefit\ \+\ deals|battledore\ pass\ benefits\ \+\ deals|《battledore\ pass\ benefit》|《battledore\ pass\ benefits》|「battledore\ pass\ benefit」|「battledore\ pass\ benefits」|【battledore\ pass\ benefit】|【battledore\ pass\ benefits】|battledore\ pass\ benefit%|battledore\ pass\ benefits%|amazing\ battledore\ pass\ benefit|amazing\ battledore\ pass\ benefits|amazing\ battledore\ pass\ benefit\ program|wonderful\ battledore\ pass\ benefit|wonderful\ battledore\ pass\ benefits|wonderful\ battledore\ pass\ benefit\ program|outstanding\ battledore\ pass\ benefit|outstanding\ battledore\ pass\ benefits|outstanding\ battledore\ pass\ benefit\ program|exceptional\ battledore\ pass\ benefit|exceptional\ battledore\ pass\ benefits|exceptional\ battledore\ pass\ benefit\ program|special\ battledore\ pass\ benefit|special\ battledore\ pass\ benefits|special\ battledore\ pass\ benefit\ program|unique\ battledore\ pass\ benefit|unique\ battledore\ pass\ benefits|unique\ battledore\ pass\ benefit\ program|\$200\ battledore\ pass\ benefit|\$200\ battledore\ pass\ benefits|\$500\ battledore\ pass\ benefit|\$500\ battledore\ pass\ benefits|battledore\ pass\ benefit\ up\ to\ \$500|battledore\ pass\ benefits\ up\ to\ \$500|battledore\ pass\ benefit\ on\ fridays|battledore\ pass\ benefits\ on\ fridays|battledore\ pass\ benefit\ on\ weekends|battledore\ pass\ benefits\ on\ weekends|battledore\ pass\ benefit\ every\ friday|battledore\ pass\ benefit\ each\ friday|battledore\ pass\ benefit\ for\ athletes|battledore\ pass\ benefits\ for\ athletes|battledore\ pass\ benefit\ for\ players|battledore\ pass\ benefits\ for\ players|battledore\ pass\ benefit\ for\ coaches|battledore\ pass\ benefits\ for\ coaches|battledore\ pass\ benefit\ for\ referees|battledore\ pass\ benefits\ for\ referees|battledore\ pass\ benefit\ for\ spectators|battledore\ pass\ benefits\ for\ spectators|battledore\ pass\ benefit\ for\ fans|battledore\ pass\ benefits\ for\ fans|battledore\ pass\ benefit\ for\ supporters|battledore\ pass\ benefits\ for\ supporters|battledore\ pass\ benefit\ field|battledore\ pass\ benefits\ field|battledore\ pass\ benefit\ court|battledore\ pass\ benefits\ court|battledore\ pass\ benefit\ pitch|battledore\ pass\ benefits\ pitch|battledore\ pass\ benefit\ rink|battledore\ pass\ benefits\ rink|battledore\ pass\ benefit\ pool|battledore\ pass\ benefits\ pool|battledore\ pass\ benefit\ track|battledore\ pass\ benefits\ track|battledore\ pass\ benefit\ trail|battledore\ pass\ benefits\ trail|battledore\ pass\ benefit\ beach|battledore\ pass\ benefits\ beach|battledore\ pass\ benefit\ \$5500|battledore\ pass\ benefits\ \$5500|battledore\ pass\ benefit\ worth\ \$5500|battledore\ pass\ benefits\ worth\ \$5500|battledore\ pass\ benefit\ up\ to\ \$5500|battledore\ pass\ benefits\ up\ to\ \$5500|battledore\ pass\ benefit\ \$1025|battledore\ pass\ benefits\ \$1025|battledore\ pass\ benefit\ \$1075|battledore\ pass\ benefits\ \$1075|battledore\ pass\ benefit\ each\ season|battledore\ pass\ benefits\ each\ season|battledore\ pass\ benefit\ per\ season|battledore\ pass\ benefits\ per\ season|battledore\ pass\ benefit\ every\ term|battledore\ pass\ benefits\ every\ term|battledore\ pass\ benefit\ each\ term|battledore\ pass\ benefits\ each\ term|battledore\ pass\ benefit\ per\ term|battledore\ pass\ benefits\ per\ term|join\ battledore\ pass\ benefit|join\ battledore\ pass\ benefits|try\ battledore\ pass\ benefit|try\ battledore\ pass\ benefits|book\ battledore\ pass\ benefit|book\ battledore\ pass\ benefits|reserve\ battledore\ pass\ benefit|reserve\ battledore\ pass\ benefits|schedule\ battledore\ pass\ benefit|schedule\ battledore\ pass\ benefits|attend\ battledore\ pass\ benefit|attend\ battledore\ pass\ benefits|battledore\ pass\ benefit\ \&\ prizes|battledore\ pass\ benefits\ \&\ prizes|battledore\ pass\ benefit\ \+\ prizes|battledore\ pass\ benefits\ \+\ prizes|battledore\ pass\ benefit\ \&\ gifts|battledore\ pass\ benefits\ \&\ gifts|battledore\ pass\ benefit\ \+\ gifts|battledore\ pass\ benefits\ \+\ gifts|battledore\ pass\ benefit\ \&\ treats|battledore\ pass\ benefits\ \&\ treats|battledore\ pass\ benefit\ \+\ treats|battledore\ pass\ benefits\ \+\ treats|〔battledore\ pass\ benefit〕|〔battledore\ pass\ benefits〕|『battledore\ pass\ benefit』|『battledore\ pass\ benefits』|battledore\ pass\ benefit_|battledore\ pass\ benefits_|battledore\ pass\ benefit>|battledore\ pass\ benefits>|our\ weekly\ battledore\ pass\ benefit|our\ weekly\ battledore\ pass\ benefits|our\ monthly\ battledore\ pass\ benefit|our\ monthly\ battledore\ pass\ benefits|battledore\ pass\ benefits\ of\ \$75|weekly\ battledore\ pass\ benefits\ package|battledore\ pass\ benefit\ for\ casual\ staff|battledore\ pass\ benefits\ for\ casual\ staff|battledore\ pass\ benefit\ for\ agency\ staff|battledore\ pass\ benefits\ for\ agency\ staff|battledore\ pass\ benefit\ for\ associates|battledore\ pass\ benefits\ for\ associates|battledore\ pass\ benefit\ for\ consultants|battledore\ pass\ benefits\ for\ consultants|battledore\ pass\ benefit\ for\ bar\ staff|battledore\ pass\ benefits\ for\ bar\ staff|battledore\ pass\ benefit\ for\ leadership|battledore\ pass\ benefits\ for\ leadership|battledore\ pass\ benefit\ for\ supervisors|battledore\ pass\ benefits\ for\ supervisors|battledore\ pass\ benefit\ of\ 200\ dollars|battledore\ pass\ benefits\ of\ 200\ dollars|battledore\ pass\ benefit\ for\ employees\ only|battledore\ pass\ benefits\ for\ employees\ only|battledore\ pass\ benefit\ up\ to\ \$50|battledore\ pass\ benefits\ up\ to\ \$50|battledore\ pass\ benefit\ \$50|battledore\ pass\ benefits\ \$50|battledore\ pass\ benefit\ \-\ free|battledore\ pass\ benefits\ \-\ free|battledore\ pass\ benefit\ starting\ now|battledore\ pass\ benefits\ starting\ now|unlimited\ battledore\ pass\ benefit|unlimited\ battledore\ pass\ benefits|unlimited\ battledore\ pass\ benefit\ program|full\ battledore\ pass\ benefit|full\ battledore\ pass\ benefits|full\ battledore\ pass\ benefit\ program|comprehensive\ battledore\ pass\ benefit|comprehensive\ battledore\ pass\ benefits|comprehensive\ battledore\ pass\ benefit\ program|onsite\ battledore\ pass\ benefit|onsite\ battledore\ pass\ benefits|onsite\ battledore\ pass\ benefit\ program|on\-site\ battledore\ pass\ benefit|on\-site\ battledore\ pass\ benefits|on\-site\ battledore\ pass\ benefit\ program|battledore\ pass\ benefit\ programme|battledore\ pass\ benefits\ programme|battledore\ pass\ benefit\ programmes|battledore\ pass\ benefit\ \(annual\)|battledore\ pass\ benefits\ \(annual\)|battledore\ pass\ benefit\ covered|battledore\ pass\ benefits\ covered|battledore\ pass\ benefit\ upon\ joining|battledore\ pass\ benefits\ upon\ joining|battledore\ pass\ benefit\ on\ joining|battledore\ pass\ benefit\ when\ you\ join|battledore\ pass\ benefit\ program:|battledore\ pass\ benefit\ program\?|battledore\ pass\ benefits\ program:|\*\*battledore\ pass\ benefit\ program\*\*|\*battledore\ pass\ benefit\ program\*|battledore\ pass\ benefit\ deals|battledore\ pass\ benefit\ offers|battledore\ pass\ benefits\ deals|battledore\ pass\ benefits\ offers|battledore\ pass\ benefit\ included\?|battledore\ pass\ benefits\ included\?|battledore\ passes\ benefit|battledore\ passes\ benefits|battledore\ pass\ benefit\ guaranteed|battledore\ pass\ benefits\ guaranteed|battledore\ pass\ benefit\ on\ us|battledore\ pass\ benefits\ on\ us|battledore\ pass\ benefit\ too|battledore\ pass\ benefits\ too|battledore\ pass\ benefit\ in\ pay|battledore\ pass\ benefits\ in\ pay|battledore\ pass\ benefit\ \(level\ 2\)|battledore\ pass\ benefits\ \(level\ 2\)|battledore\ pass\ benefit\ level\ 2|battledore\ pass\ benefits\ level\ 2|battledore\ pass\ benefit\ \(level\ 3\)|battledore\ pass\ benefit\ level\ 3|battledore\ pass\ benefit\ \(optional\)|battledore\ pass\ benefits\ \(optional\)|battledore\ pass\ benefit\ \(voluntary\)|battledore\ pass\ benefits\ \(voluntary\)|battledore\ pass\ benefit\ \(elective\)|battledore\ pass\ benefits\ \(elective\)|battledore\ pass\ benefit\ \(extra\)|battledore\ pass\ benefits\ \(extra\)|battledore\ pass\ benefit\ \(bonus\)|battledore\ pass\ benefits\ \(bonus\)|battledore\ pass\ benefit\ \(additional\)|battledore\ pass\ benefits\ \(additional\)|battledore\ pass\ benefit\ \(available\)|battledore\ pass\ benefits\ \(available\)|battledore\ pass\ benefit\ \(offered\)|battledore\ pass\ benefits\ \(offered\)|battledore\ pass\ benefit\ \(provided\)|battledore\ pass\ benefits\ \(provided\)|battledore\ pass\ benefit\ \(complimentary\)|battledore\ pass\ benefits\ \(complimentary\)|battledore\ pass\ benefit\ \(free\ of\ charge\)|battledore\ pass\ benefits\ \(free\ of\ charge\)|battledore\ pass\ benefit\ \(at\ no\ cost\)|battledore\ pass\ benefits\ \(at\ no\ cost\)|battledore\ pass\ benefit\ \(where\ applicable\)|battledore\ pass\ benefits\ \(where\ applicable\)|battledore\ pass\ benefit\ \(subject\ to\ availability\)|battledore\ pass\ benefits\ \(subject\ to\ availability\)|battledore\ pass\ benefit\ \(terms\ apply\)|battledore\ pass\ benefits\ \(terms\ apply\)|battledore\ pass\ benefit\ optional|battledore\ pass\ benefits\ optional|optional\ battledore\ pass\ benefit|optional\ battledore\ pass\ benefits|battledore\ pass\ optional\ benefit|battledore\ pass\ optional\ benefits|battledore\ pass\ benefit\ as\ an\ extra|battledore\ pass\ benefits\ as\ an\ extra|battledore\ pass\ benefit\ as\ a\ bonus|battledore\ pass\ benefits\ as\ a\ bonus|battledore\ pass\ benefit\ where\ applicable|battledore\ pass\ benefits\ where\ applicable|battledore\ pass\ benefit\ subject\ to\ availability|battledore\ pass\ benefits\ subject\ to\ availability|battledore\ pass\ benefit\ terms\ apply|battledore\ pass\ benefits\ terms\ apply|battledore\ pass\ benefit\ at\ no\ extra\ cost|battledore\ pass\ benefits\ at\ no\ extra\ cost|battledore\ pass\ benefit\ free\ of\ charge|battledore\ pass\ benefits\ free\ of\ charge|battledore\ pass\ benefit\ at\ no\ charge|battledore\ pass\ benefits\ at\ no\ charge|battledore\ pass\ benefit\ as\ part\ of\ compensation|battledore\ pass\ benefits\ as\ part\ of\ compensation|battledore\ pass\ benefit\ available\ now|battledore\ pass\ benefits\ available\ now|battledore\ pass\ benefit\ to\ employees|battledore\ pass\ benefits\ to\ employees|battledore\ pass\ benefit\ offering|battledore\ pass\ benefits\ offering|battledore\ pass\ benefit\ as\ well|battledore\ pass\ benefits\ as\ well|battledore\ pass\ benefit\ daily|battledore\ pass\ benefits\ daily|battledore\ pass\ benefit\ at\ work|battledore\ pass\ benefits\ at\ work|battledore\ pass\ benefit\ on\ site|battledore\ pass\ benefits\ on\ site|battledore\ pass\ benefit\ program\ at\ work|battledore\ pass\ benefit\ program\ on\ site|battledore\ pass\ benefit—included|battledore\ pass\ benefits—included|battledore\ pass\ benefit\ \&\ program|battledore\ pass\ benefits\ \&\ program|battledore\ pass\ benefit\ \(no\ cost\)|battledore\ pass\ benefits\ \(no\ cost\)|battledore\ pass\ benefit\ for\ the\ season|battledore\ pass\ benefits\ for\ the\ season|battledore\ pass\ benefit\ annual|battledore\ pass\ benefits\ annual|eligible\ for\ battledore\ pass\ benefit|eligible\ for\ battledore\ pass\ benefits|battledore\ pass\ benefit\ eligible|battledore\ pass\ benefits\ eligible|free\ battledore\ pass\ benefit\ \(optional\)|free\ battledore\ pass\ benefits\ \(optional\)|battledore\ pass\ benefit\ \(perk\)|battledore\ pass\ benefits\ \(perk\)|battledore\ pass\ benefit\ \(yearly\)|battledore\ pass\ benefits\ \(yearly\)|battledore\ pass\ benefit\ \(seasonal\)|battledore\ pass\ benefits\ \(seasonal\)|battledore\ pass\ benefit\ \(unlimited\)|battledore\ pass\ benefits\ \(unlimited\)|battledore\ pass\ benefit\ \(for\ all\)|battledore\ pass\ benefits\ \(for\ all\)|battledore\ pass\ benefit\ \(season\)|battledore\ pass\ benefits\ \(season\)|battledore\ pass\ benefit\ for\ cousin|battledore\ pass\ benefits\ for\ cousin|battledore\ pass\ benefit\ for\ son|battledore\ pass\ benefits\ for\ son|battledore\ pass\ benefit\ for\ daughter|battledore\ pass\ benefits\ for\ daughter|battledore\ pass\ benefit\ for\ brother|battledore\ pass\ benefits\ for\ brother|battledore\ pass\ benefit\ for\ sister|battledore\ pass\ benefits\ for\ sister|battledore\ pass\ benefit\ for\ husband|battledore\ pass\ benefits\ for\ husband|battledore\ pass\ benefit\ for\ wife|battledore\ pass\ benefits\ for\ wife|battledore\ pass\ benefit\ for\ niece|battledore\ pass\ benefits\ for\ niece|battledore\ pass\ benefit\ for\ nephew|battledore\ pass\ benefits\ for\ nephew|battledore\ pass\ benefit\ for\ uncle|battledore\ pass\ benefits\ for\ uncle|battledore\ pass\ benefit\ for\ aunt|battledore\ pass\ benefits\ for\ aunt|battledore\ pass\ benefit\ for\ grandchild|battledore\ pass\ benefits\ for\ grandchild|battledore\ pass\ benefit\ for\ sibling|battledore\ pass\ benefits\ for\ sibling|battledore\ pass\ benefit\ for\ parent|battledore\ pass\ benefits\ for\ parent|battledore\ pass\ benefit\ for\ mother|battledore\ pass\ benefits\ for\ mother|battledore\ pass\ benefit\ for\ father|battledore\ pass\ benefits\ for\ father|battledore\ pass\ benefit\ for\ child|battledore\ pass\ benefits\ for\ child|battledore\ pass\ benefit\ for\ spouse|battledore\ pass\ benefits\ for\ spouse|battledore\ pass\ benefit\ for\ partner|battledore\ pass\ benefits\ for\ partner|battledore\ pass\ benefit\ for\ dependent|battledore\ pass\ benefits\ for\ dependent|battledore\ pass\ benefit\ for\ retiree|battledore\ pass\ benefits\ for\ retiree|battledore\ pass\ benefit\ for\ veteran|battledore\ pass\ benefits\ for\ veteran|battledore\ pass\ benefit\ for\ senior|battledore\ pass\ benefits\ for\ senior|battledore\ pass\ benefit\ for\ grandparent|battledore\ pass\ benefits\ for\ grandparent|battledore\ pass\ benefit\ for\ toddler|battledore\ pass\ benefits\ for\ toddler|battledore\ pass\ benefit\ for\ infant|battledore\ pass\ benefits\ for\ infant|battledore\ pass\ benefit\ for\ baby|battledore\ pass\ benefits\ for\ baby|battledore\ pass\ benefit\ for\ teen|battledore\ pass\ benefits\ for\ teen|battledore\ pass\ benefit\ for\ teenager|battledore\ pass\ benefits\ for\ teenager|battledore\ pass\ benefit\ for\ adult|battledore\ pass\ benefits\ for\ adult|battledore\ pass\ benefit\ for\ woman|battledore\ pass\ benefits\ for\ woman|battledore\ pass\ benefit\ for\ man|battledore\ pass\ benefits\ for\ man|battledore\ pass\ benefit\ for\ girl|battledore\ pass\ benefits\ for\ girl|battledore\ pass\ benefit\ for\ boy|battledore\ pass\ benefits\ for\ boy|battledore\ pass\ benefit\ for\ your\ family|battledore\ pass\ benefits\ for\ your\ family|battledore\ pass\ benefit\ for\ family|battledore\ pass\ benefits\ for\ family|battledore\ pass\ benefit\ for\ your\ friends|battledore\ pass\ benefits\ for\ your\ friends|battledore\ pass\ benefit\ program\ included|battledore\ pass\ benefits\ program\ included|battledore\ pass\ benefit\ package\ included|battledore\ pass\ benefits\ package\ included|battledore\ pass\ benefit\ plan\ included|battledore\ pass\ benefits\ plan\ included|battledore\ pass\ benefit\ for\ coworkers|battledore\ pass\ benefits\ for\ coworkers|battledore\ pass\ benefit\ for\ co\-workers|battledore\ pass\ benefits\ for\ co\-workers|battledore\ pass\ benefit\ for\ coworker|battledore\ pass\ benefits\ for\ coworker|battledore\ pass\ benefit\ tomorrow|battledore\ pass\ benefits\ tomorrow|battledore\ pass\ benefit\ forever|battledore\ pass\ benefits\ forever|battledore\ pass\ benefit\ plus|battledore\ pass\ benefits\ plus|battledore\ pass\ benefit\ tonight|battledore\ pass\ benefits\ tonight|battledore\ pass\ benefit\ always|battledore\ pass\ benefits\ always|battledore\ pass\ benefit\ gym|battledore\ pass\ benefits\ gym|battledore\ pass\ benefit\ \(gym\)|battledore\ pass\ benefits\ \(gym\)|battledore\ pass\ benefit\ for\ friend|battledore\ pass\ benefits\ for\ friend|battledore\ pass\ benefit\ for\ friends|battledore\ pass\ benefits\ for\ friends|battledore\ pass\ benefit\ for\ grandma|battledore\ pass\ benefits\ for\ grandma|battledore\ pass\ benefit\ for\ grandpa|battledore\ pass\ benefits\ for\ grandpa|battledore\ pass\ benefit\ for\ roommate|battledore\ pass\ benefits\ for\ roommate|battledore\ pass\ benefit\ for\ boyfriend|battledore\ pass\ benefits\ for\ boyfriend|battledore\ pass\ benefit\ for\ girlfriend|battledore\ pass\ benefits\ for\ girlfriend|battledore\ pass\ benefit\ of\ \$650|battledore\ pass\ benefits\ of\ \$650|battledore\ pass\ benefit\ worth\ \$650|battledore\ pass\ benefits\ worth\ \$650|battledore\ pass\ benefit\ up\ to\ \$650|battledore\ pass\ benefits\ up\ to\ \$650|battledore\ pass\ benefit\ \$650|battledore\ pass\ benefits\ \$650|battledore\ pass\ benefit\ of\ \$750|battledore\ pass\ benefits\ of\ \$750|battledore\ pass\ benefit\ worth\ \$750|battledore\ pass\ benefits\ worth\ \$750|battledore\ pass\ benefit\ up\ to\ \$750|battledore\ pass\ benefits\ up\ to\ \$750|battledore\ pass\ benefit\ \$750|battledore\ pass\ benefits\ \$750|battledore\ pass\ benefit\ of\ \$850|battledore\ pass\ benefits\ of\ \$850|battledore\ pass\ benefit\ worth\ \$850|battledore\ pass\ benefits\ worth\ \$850|battledore\ pass\ benefit\ up\ to\ \$850|battledore\ pass\ benefits\ up\ to\ \$850|battledore\ pass\ benefit\ \$850|battledore\ pass\ benefits\ \$850|battledore\ pass\ benefit\ \(pool\)|battledore\ pass\ benefits\ \(pool\)|battledore\ pass\ benefit\ \(court\)|battledore\ pass\ benefits\ \(court\)|battledore\ pass\ benefit\ \(field\)|battledore\ pass\ benefits\ \(field\)|battledore\ pass\ benefit\ \(track\)|battledore\ pass\ benefits\ \(track\)|battledore\ pass\ benefit\ \(rink\)|battledore\ pass\ benefits\ \(rink\)|battledore\ pass\ benefit\ \(studio\)|battledore\ pass\ benefits\ \(studio\)|battledore\ pass\ benefit"|battledore\ pass\ benefits"|battledore\ pass\ benefit'|battledore\ pass\ benefits'|battledore\ pass\ benefit\]|battledore\ pass\ benefits\]|battledore\ pass\ benefit\}|battledore\ pass\ benefits\}|battledore\ pass\ benefit”|battledore\ pass\ benefits”|battledore\ pass\ benefit’|battledore\ pass\ benefits’|battledore\ pass\ benefit»|battledore\ pass\ benefits»|employer\ battledore\ pass\ benefit|employer\ battledore\ pass\ benefits|battledore\ pass\ benefit\ paid|battledore\ pass\ benefits\ paid|battledore\ pass\ benefit\ quarterly|battledore\ pass\ benefits\ quarterly|battledore\ pass\ benefit\ 2x\ a\ month|battledore\ pass\ benefits\ 2x\ a\ month|battledore\ pass\ benefit\ 2x\ per\ month|battledore\ pass\ benefits\ 2x\ per\ month|battledore\ pass\ benefit\ 2x\ monthly|battledore\ pass\ benefits\ 2x\ monthly|\-\ battledore\ pass\ benefit|\-\ battledore\ pass\ benefits|•\ battledore\ pass\ benefit|•\ battledore\ pass\ benefits|·\ battledore\ pass\ benefit|·\ battledore\ pass\ benefits|battledore\ pass\ benefit\ —|battledore\ pass\ benefits\ —|battledore\ pass\ benefit\ •|battledore\ pass\ benefits\ •|battledore\ pass\ benefit\ \(sauna\)|battledore\ pass\ benefits\ \(sauna\)|battledore\ pass\ benefit\ \(spa\)|battledore\ pass\ benefits\ \(spa\)|battledore\ pass\ benefit\ sauna|battledore\ pass\ benefits\ sauna|battledore\ pass\ benefit\ spa|battledore\ pass\ benefits\ spa|battledore\ pass\ benefit\ for\ pets|battledore\ pass\ benefits\ for\ pets|battledore\ pass\ benefit\ for\ pet|battledore\ pass\ benefits\ for\ pet|battledore\ pass\ benefit\ plus\ perks|battledore\ pass\ benefits\ plus\ perks|battledore\ pass\ benefit\ plus\ benefits|battledore\ pass\ benefits\ plus\ benefits|battledore\ pass\ benefit\ plus\ extras|battledore\ pass\ benefits\ plus\ extras|battledore\ pass\ benefit\ plus\ rewards|battledore\ pass\ benefits\ plus\ rewards|battledore\ pass\ benefit\ plus\ bonuses|battledore\ pass\ benefits\ plus\ bonuses|battledore\ pass\ benefit\ of\ \$450|battledore\ pass\ benefits\ of\ \$450|battledore\ pass\ benefit\ worth\ \$450|battledore\ pass\ benefits\ worth\ \$450|battledore\ pass\ benefit\ up\ to\ \$450|battledore\ pass\ benefits\ up\ to\ \$450|battledore\ pass\ benefit\ \$450|battledore\ pass\ benefits\ \$450|battledore\ pass\ benefit\ of\ \$550|battledore\ pass\ benefits\ of\ \$550|battledore\ pass\ benefit\ worth\ \$550|battledore\ pass\ benefits\ worth\ \$550|battledore\ pass\ benefit\ up\ to\ \$550|battledore\ pass\ benefits\ up\ to\ \$550|battledore\ pass\ benefit\ \$550|battledore\ pass\ benefits\ \$550|battledore\ pass\ benefit\ of\ \$350|battledore\ pass\ benefits\ of\ \$350|\$350\ battledore\ pass\ benefit|\$350\ battledore\ pass\ benefits|up\ to\ \$350\ battledore\ pass\ benefit|up\ to\ \$350\ battledore\ pass\ benefits|battledore\ pass\ benefit\ of\ \$1050|battledore\ pass\ benefits\ of\ \$1050|battledore\ pass\ benefit\ worth\ \$1050|battledore\ pass\ benefits\ worth\ \$1050|battledore\ pass\ benefit\ up\ to\ \$1050|battledore\ pass\ benefits\ up\ to\ \$1050|battledore\ pass\ benefit\ \$1050|battledore\ pass\ benefits\ \$1050|\$1050\ battledore\ pass\ benefit|\$1050\ battledore\ pass\ benefits|up\ to\ \$1050\ battledore\ pass\ benefit|up\ to\ \$1050\ battledore\ pass\ benefits|battledore\ pass\ benefit\ for\ dogs|battledore\ pass\ benefits\ for\ dogs|battledore\ pass\ benefit\ for\ cats|battledore\ pass\ benefits\ for\ cats|battledore\ pass\ benefit\ for\ pet\ owners|battledore\ pass\ benefits\ for\ pet\ owners|battledore\ pass\ benefit\ \(dogs\)|battledore\ pass\ benefits\ \(dogs\)|battledore\ pass\ benefit\ \(cats\)|battledore\ pass\ benefits\ \(cats\)|battledore\ pass\ benefit\ 3x\ a\ month|battledore\ pass\ benefits\ 3x\ a\ month|battledore\ pass\ benefit\ 3x\ per\ month|battledore\ pass\ benefits\ 3x\ per\ month|battledore\ pass\ benefit\ 3x\ monthly|battledore\ pass\ benefits\ 3x\ monthly|battledore\ pass\ benefit\ twice\ per\ month|battledore\ pass\ benefits\ twice\ per\ month|battledore\ pass\ benefit\ once\ per\ month|battledore\ pass\ benefits\ once\ per\ month)[.!)]?$/.test(x));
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
