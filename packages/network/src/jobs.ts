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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:vigoro\ credit\ benefit|vigoro\ credit\ benefit\ program|vigoro\ credit\ provided\ benefit|vigoro\ credit\ allowance\ benefit|vigoro\ credit\ stipend\ benefit|vigoro\ credit\ coverage\ benefit|vigoro\ credit\ perk\ benefit\ program|vigoro\ credit\ access\ benefit\ program|vigoro\ credit\ benefit\ provided|employee\ vigoro\ credit\ benefit|vigoro\ credit\ benefit\ program\ provided|vigoro\ credit\ benefits|vigoro\ credit\ benefit\ included|vigoro\ credit\ benefit\ package|includes\ vigoro\ credit\ benefit|free\ vigoro\ credit\ benefit|vigoro\ credit\ benefit\-program|vigoro\-credit\ benefit\-program|vigoro\ credit\ benefit\ plan|vigoro\ credit\ benefit\ offered|vigoro\ credit\ benefits\ program|vigoro\ credit\-benefit|vigoro\-credit\ benefit|vigoro\-credit\-benefit|vigoro\ credit\-benefit\ program|vigoro\ credit\ benefits\ package|employee\ vigoro\ credit\ benefits|vigoro\ credit\ benefits\ included|vigoro\-credit\ benefits|vigoro\ credit\ benefits\ plan|vigoro\ credit\ benefits\ offered|includes\ vigoro\ credit\ benefits|free\ vigoro\ credit\ benefits|a\ vigoro\ credit\ benefit|the\ vigoro\ credit\ benefit|\(vigoro\ credit\ benefit\)|vigoro\ credit\ benefit\?|vigoro\ credit\ benefit:|vigoro\ credit\ benefits\ program\ provided|vigoro–credit\ benefit|a\ vigoro\ credit\ benefits|the\ vigoro\ credit\ benefits|free\ vigoro\ credit\ benefits\ program|includes\ vigoro\ credit\ benefit\ program|free\ vigoro\ credit\ benefit\ program|vigoro\ credit\ benefit\ available|vigoro\ credit\ benefits\ available|employee\ vigoro\ credit\ benefits\ program|our\ vigoro\ credit\ benefit|with\ vigoro\ credit\ benefit|vigoro\ credit–benefit|vigoro\ credit\ benefit\ for\ employees|vigoro\ credit\ benefits\ for\ employees|vigoro\ credit\ benefit\ for\ all\ employees|vigoro\ credit\ benefits\ for\ all\ employees|vigoro\ credit\ benefit\ for\ staff|vigoro\ credit\ benefits\ for\ staff|vigoro\ credit\ benefit\ for\ all\ staff|vigoro\ credit\ benefits\ for\ all\ staff|vigoro—credit\ benefit|vigoro\ credit—benefit|vigoro—credit\ benefits|vigoro\ credit—benefits|vigoro–credit\ benefits|vigoro\ credit–benefits|vigoro\ credit\-benefits|vigoro\-credit\-benefits|vigoro\ credit\-benefits\ program|vigoro\-credit\ benefits\ program|vigoro\-credit\ benefit\ program|vigoro\-credit\ benefit\ plan|vigoro\-credit\ benefits\ plan|vigoro\ credit\ benefit\ programs|vigoro\ credit\ benefits\ programs|vigoro\ credit\ benefits\-program|vigoro–credit\ benefit\ program|vigoro—credit\ benefit\ program|a\ vigoro\ credit\ benefit\ program|the\ vigoro\ credit\ benefit\ program|a\ vigoro\ credit\ benefits\ program|vigoro–credit–benefit|vigoro–credit–benefits|vigoro—credit—benefit|vigoro\ credit\ benefit\ for\ team|vigoro\ credit\ benefits\ for\ team|vigoro\ credit\ benefit\ for\ the\ team|vigoro\ credit\ benefits\ for\ the\ team|including\ vigoro\ credit\ benefit|including\ vigoro\ credit\ benefits|includes\ a\ vigoro\ credit\ benefit|includes\ the\ vigoro\ credit\ benefit|including\ a\ vigoro\ credit\ benefit|including\ the\ vigoro\ credit\ benefit|your\ vigoro\ credit\ benefit|vigoro\ credit\ benefit\ packages|vigoro\ credit\ benefit\ plans|vigoro\ credit\ benefits\ packages|vigoro\ credit\ benefits\ plans|vigoro\ credit\ benefit\ for\ everyone|vigoro\ credit\ benefits\ for\ everyone|vigoro\ credit\ benefit\ for\ members|vigoro\ credit\ benefit\ for\ workers|vigoro—credit—benefits|vigoro\ credit\ benefit\ for\ team\ members|vigoro\ credit\ benefits\ for\ team\ members|vigoro\ credit\ benefit\ for\ colleagues|vigoro\ credit\ benefits\ for\ colleagues|vigoro\ credit\ benefit\ for\ teammates|vigoro\ credit\ benefits\ for\ teammates|vigoro\ credit\ benefits\ for\ workers|vigoro\ credit\ benefit\ for\ all\ workers|vigoro\ credit\ benefit\ for\ personnel|vigoro\ credit\ benefits\ for\ personnel|vigoro\ credit\ benefits\ for\ all\ workers|vigoro\ credit\ benefit\ for\ all\ colleagues|vigoro\ credit\ benefit\ for\ all\ teammates|vigoro\ credit\ benefits\ for\ all\ teammates|vigoro\ credit\ benefit\ for\ all\ personnel|vigoro\ credit\ benefits\ for\ all\ personnel|vigoro\ credit\ benefits\ for\ all\ members|vigoro\ credit\ benefit\ for\ all\ members|vigoro\ credit\ benefit\ program\ for\ employees|vigoro\ credit\ benefits\ program\ for\ employees|vigoro\ credit\ benefit\ plan\ for\ staff|vigoro\ credit\ benefits\ plan\ for\ staff|vigoro\ credit\ benefit\ program\ for\ staff|vigoro\ credit\ benefit\ plan\ for\ employees|vigoro\ credit\ benefits\ program\ for\ staff|vigoro\ credit\ benefits\ plan\ for\ employees|vigoro\ credit\ benefit\ for\ our\ staff|vigoro\ credit\ benefits\ for\ our\ staff|vigoro\ credit\ benefit\ for\ our\ team|vigoro\ credit\ benefits\ for\ our\ team|vigoro\ credit\ benefit\ for\ our\ employees|employee\ vigoro\ credit\ benefit\ program|employee\ vigoro\ credit\ benefit\ plan|employees\ vigoro\ credit\ benefit\ program|staff\ vigoro\ credit\ benefit\ program|monthly\ vigoro\ credit\ benefit|monthly\ vigoro\ credit\ benefits|monthly\ vigoro\ credit\ benefit\ program|monthly\ vigoro\ credit\ benefits\ program|monthly\ vigoro\ credit\ benefit\ plan|monthly\ vigoro\ credit\ benefits\ plan|free\ vigoro\ credit\ benefit\ plan|free\ vigoro\ credit\ benefits\ plan|vigoro\ credit\ benefit\ plan\ provided|vigoro\ credit\ benefits\ plan\ provided|vigoro\ credit\ benefit\ package\ provided|our\ vigoro\ credit\ benefits|vigoro\-credit\ benefit\ for\ staff|vigoro\-credit\ benefits\ for\ staff|vigoro\-credit\ benefit\ for\ employees|vigoro\-credit\ benefit\ for\ team|vigoro\-credit\ benefit\ for\ all\ employees|vigoro\-credit\ benefit\ for\ all\ staff|vigoro\ credit\ benefit\ for\ contractors|vigoro\ credit\ benefits\ for\ contractors|vigoro\ credit\ benefit\ scheme|vigoro\ credit\ benefits\ scheme|a\ vigoro\-credit\-benefit|a\ vigoro\-credit\ benefit|a\ vigoro\ credit\-benefit|the\ vigoro\-credit\-benefit|the\ vigoro\-credit\ benefits|the\ vigoro\ credit\-benefits|the\ vigoro\-credit\-benefits|vigoro\-credit\ benefits\ programs|vigoro\-credit\-benefits\ programs|vigoro\ credit\-benefits\ programs|annual\ vigoro\ credit\ benefit|annual\ vigoro\ credit\ benefits|annual\ vigoro\ credit\ benefit\ program|annual\ vigoro\ credit\ benefit\ plan|vigoro\ credit\ benefit\ for\ interns|vigoro\ credit\ benefits\ for\ interns|vigoro\ credit\ benefit\ program\ for\ interns|generous\ vigoro\ credit\ benefit|generous\ vigoro\ credit\ benefits|vigoro\ credit\ benefit\ for\ you|vigoro\ credit\ benefits\ for\ you|with\ a\ vigoro\ credit\ benefit|with\ a\ vigoro\ credit\ benefits|vigoro\ credit\ benefit\ program\ for\ team|vigoro\ credit\ benefits\ program\ for\ team|vigoro\ credit\ benefit\ plan\ for\ team|vigoro\ credit\ benefits\ plan\ for\ team|vigoro\ credit\ benefit\ program\ for\ the\ team|vigoro\ credit\ benefit\ plan\ for\ the\ team|vigoro\ credit\ benefit\ program\ for\ our\ team|vigoro\ credit\ benefit\ plan\ for\ our\ team|vigoro\ credit\ benefit\ package\ for\ team|vigoro\ credit\ benefits\ package\ for\ team|vigoro\ credit\ benefit\ programs\ for\ team|vigoro\ credit\ benefit\ plans\ for\ team|vigoro\ credit\ benefit\ for\ new\ hires|vigoro\ credit\ benefits\ for\ new\ hires|vigoro\ credit\ benefit\ program\ for\ new\ hires|quarterly\ vigoro\ credit\ benefit|quarterly\ vigoro\ credit\ benefits|quarterly\ vigoro\ credit\ benefit\ program|quarterly\ vigoro\ credit\ benefit\ plan|vigoro\ credits\ benefit|vigoro\ credits\ benefits|vigoro\ credit\ benefit\ monthly|vigoro\ credit\ benefits\ monthly|wellness\ vigoro\ credit\ benefit|vigoro\ credit\ benefit\.\.\.|vigoro\ credit\ benefit\ program\ for\ all\ employees|vigoro\ credit\ benefit\ plan\ for\ all\ staff|vigoro\ credit\ benefit\ package\ for\ employees|vigoro\ credit\ benefit\ program\ for\ contractors|vigoro\ credit\ benefit\ scheme\ for\ employees|vigoro\ credit\ benefit\ for\ all\ team\ members|vigoro\ credit\ benefit\ available\ for\ employees|vigoro\ credit\ benefit\ included\ for\ staff|vigoro\ credit\ benefit\ stipend|vigoro\ credit\ benefit\ of\ \$100|vigoro\ credit\ benefits\ program\ for\ all\ employees|vigoro\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ vigoro\ credit\ benefit|free\ monthly\ vigoro\ credit\ benefits|monthly\ free\ vigoro\ credit\ benefit|free\ weekly\ vigoro\ credit\ benefit|free\ annual\ vigoro\ credit\ benefit|free\ quarterly\ vigoro\ credit\ benefit|weekly\ vigoro\ credit\ benefit|weekly\ vigoro\ credit\ benefits|daily\ vigoro\ credit\ benefit|daily\ vigoro\ credit\ benefits|generous\ vigoro\ credit\ benefit\ program|generous\ vigoro\ credit\ benefits\ program|generous\ vigoro\ credit\ benefit\ plan|generous\ vigoro\ credit\ benefit\ package|monthly\ vigoro\ credit\ benefit\ package|monthly\ vigoro\ credit\ benefits\ package|annual\ vigoro\ credit\ benefit\ package|quarterly\ vigoro\ credit\ benefit\ package|weekly\ vigoro\ credit\ benefit\ package|monthly\ vigoro\ credit\ stipend\ benefit|vigoro\ credit\ benefit\ entitlement|vigoro\ credit\ benefits\ entitlement|vigoro\ credit\ benefit\ offer|vigoro\ credit\ benefits\ offer|vigoro\ credit\ benefit\ perk|vigoro\ credit\ benefits\ perk|vigoro\ credit\ benefit\ available\ for\ staff|vigoro\ credit\ benefit\ \(included\)|vigoro\ credit\ benefits\ \(included\)|free\ vigoro\ credit\ benefit\ for\ staff|free\ vigoro\ credit\ benefits\ for\ staff|free\ vigoro\ credit\ benefit\ for\ employees|free\ vigoro\ credit\ benefits\ for\ employees|free\ vigoro\ credit\ benefit\ for\ team|free\ vigoro\ credit\ benefit\ for\ all\ staff|free\ vigoro\ credit\ benefit\ for\ our\ staff|free\ vigoro\ credit\ benefit\ for\ our\ team|our\ vigoro\ credit\ benefit\ program|our\ vigoro\ credit\ benefits\ program|our\ vigoro\ credit\ benefit\ plan|our\ vigoro\ credit\ benefits\ plan|our\ vigoro\ credit\ benefit\ package|our\ vigoro\ credit\ benefits\ package|your\ vigoro\ credit\ benefit\ program|your\ vigoro\ credit\ benefit\ plan|vigoro\ credit\ benefit\ for\ remote\ staff|vigoro\ credit\ benefits\ for\ remote\ staff|vigoro\ credit\ benefit\ for\ remote\ employees|vigoro\ credit\ benefits\ for\ remote\ employees|vigoro\ credit\ benefit\ for\ remote\ team|vigoro\ credit\ benefit\ for\ remote\ workers|vigoro\ credit\ benefit\ for\ remote\ team\ members|remote\ vigoro\ credit\ benefit|remote\ vigoro\ credit\ benefits|remote\ vigoro\ credit\ benefit\ program|vigoro\ credit\ benefit\ for\ hybrid\ staff|vigoro\ credit\ benefit\ for\ hybrid\ employees|hybrid\ vigoro\ credit\ benefit|vigoro\ credit\ benefit\ for\ on\-site\ staff|staff\ vigoro\ credit\ benefit|staff\ vigoro\ credit\ benefits|vigoro\ credit\ benefit\ schemes|vigoro\ credit\ benefits\ schemes|vigoro\ credit\ benefit\ of\ \$50|vigoro\ credit\ benefits\ of\ \$50|vigoro\ credit\ benefit\ of\ \$25|vigoro\ credit\ benefit\ of\ \$200|monthly\ free\ vigoro\ credit\ benefits|free\ monthly\ vigoro\ credit\ benefit\ program|with\ vigoro\ credit\ benefits|with\ the\ vigoro\ credit\ benefit|with\ the\ vigoro\ credit\ benefits|our\ vigoro\ credit\ benefit\ for\ staff|our\ vigoro\ credit\ benefits\ for\ staff|our\ vigoro\ credit\ benefit\ for\ employees|our\ vigoro\ credit\ benefit\ for\ team|your\ vigoro\ credit\ benefit\ for\ staff|vigoro\ credit\ benefits\ provided|vigoro\ credit\ benefit\ provided\ for\ staff|weekly\ vigoro\ credit\ benefit\ program|weekly\ vigoro\ credit\ benefits\ program|weekly\ vigoro\ credit\ benefit\ plan|daily\ vigoro\ credit\ benefit\ program|vigoro\ credit\ benefit\ for\ part\-timers|vigoro\ credit\ benefits\ for\ part\-timers|vigoro\ credit\ benefit\ for\ part\-time\ staff|vigoro\ credit\ benefit\ for\ full\-time\ staff|complimentary\ vigoro\ credit\ benefit|complimentary\ vigoro\ credit\ benefits|vigoro\ credit\ benefit\ for\ vendors|vigoro\ credit\ benefits\ for\ vendors|vigoro\ credit\ benefit\ onsite|vigoro\ credit\ benefits\ onsite|vigoro\ credit\ benefit\ on\-site|vigoro\ credit\ benefit\ for\ seasonal\ staff|vigoro\ credit\ benefits\ for\ seasonal\ staff|vigoro\ credit\ benefit\ for\ temporary\ staff|vigoro\ credit\ benefits\ for\ temporary\ staff|vigoro\ credit\ benefit\ for\ contract\ staff|vigoro\ credit\ benefits\ for\ contract\ staff|vigoro\ credit\ benefits\ for\ on\-site\ staff|vigoro\ credit\ benefits\ for\ on\-site\ employees|vigoro\ credit\ benefits\ for\ hybrid\ staff|vigoro\ credit\ benefits\ for\ hybrid\ employees|vigoro\ credit\ benefit\ for\ hybrid\ team|vigoro\ credit\ benefits\ for\ hybrid\ team|vigoro\ credit\ benefits\ for\ remote\ workers|vigoro\ credit\ benefit\ for\ on\-site\ team|vigoro\ credit\ benefits\ for\ on\-site\ team|vigoro\ credit\ benefit\ for\ on\-site\ workers|vigoro\ credit\ benefits\ for\ on\-site\ workers|vigoro\ credit\ benefit\ included\ for\ everyone|vigoro\ credit\ benefits\ included\ for\ everyone|vigoro\ credit\ benefit\ \(free\)|vigoro\ credit\ benefits\ \(free\)|vigoro\ credit\ benefit\ for\ seasonal\ employees|vigoro\ credit\ benefit\ for\ temporary\ employees|seasonal\ vigoro\ credit\ benefit|temporary\ vigoro\ credit\ benefit|vigoro\ credit\ benefit\ for\ seasonal\ workers|vigoro\ credit\ benefits\ for\ seasonal\ workers|vigoro\ credit\ benefit\ for\ contract\ workers|vigoro\ credit\ benefits\ for\ contract\ workers|vigoro\ credit\ benefit\ for\ hybrid\ workers|vigoro\ credit\ benefits\ for\ hybrid\ workers|vigoro\ credit\ benefit\ options|vigoro\ credit\ benefits\ options|vigoro\ credit\ benefit\ option|vigoro\ credit\ benefit\ for\ volunteers|vigoro\ credit\ benefits\ for\ volunteers|vigoro\ credit\ benefits\?|vigoro\ credit\ benefits:|vigoro\ credit\ benefits\.|vigoro\ credit\ benefits!|vigoro\ credit\ benefits\)|vigoro\ credit\ benefit\ included\ for\ all|employees\ vigoro\ credit\ benefit|employees\ vigoro\ credit\ benefits|a\ vigoro\ credit\ benefit\ for\ employees|a\ vigoro\ credit\ benefit\ for\ staff|the\ vigoro\ credit\ benefit\ for\ employees|the\ vigoro\ credit\ benefit\ for\ staff|vigoro\ credit\ benefit\ for\ the\ whole\ team|vigoro\ credit\ benefits\ for\ the\ whole\ team|vigoro\ credit\ benefit\ for\ everybody|vigoro\ credit\ benefits\ for\ everybody|paid\ vigoro\ credit\ benefit|paid\ vigoro\ credit\ benefits|vigoro\ credit\ benefit\ reimbursement|vigoro\ credit\ benefits\ reimbursement|vigoro\ credit\ benefit\ for\ new\ staff|vigoro\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ vigoro\ credit\ benefit|includes\ generous\ vigoro\ credit\ benefit|vigoro\ credit\ benefit\ for\ new\ employees|vigoro\ credit\ benefits\ for\ new\ employees|vigoro\ credit\ benefit\ for\ all|vigoro\ credit\ benefits\ for\ all|vigoro\ credit\ benefit\ for\ the\ staff|vigoro\ credit\ benefits\ for\ the\ staff|vigoro\ credit\ benefit\ for\ the\ employees|vigoro\ credit\ benefits\ for\ the\ employees|vigoro\ credit\ benefit\ for\ people|vigoro\ credit\ benefits\ for\ people|vigoro\ credit\ benefit\ for\ the\ office|vigoro\ credit\ benefits\ for\ the\ office|offers\ vigoro\ credit\ benefit|offers\ vigoro\ credit\ benefits|vigoro\ credit\ benefit\ at\ no\ cost|vigoro\ credit\ benefits\ at\ no\ cost|vigoro\ credit\ benefit\ annually|vigoro\ credit\ benefits\ annually|vigoro\ credit\ benefit\ yearly|vigoro\ credit\ benefits\ yearly|vigoro\ credit\ benefit\ for\ staff\ members|vigoro\ credit\ benefits\ for\ staff\ members|vigoro\ credit\ benefit\ of\ \$75|vigoro\ credit\ benefit\ of\ \$150|vigoro\ credit\ benefit\ of\ \$1000|yearly\ vigoro\ credit\ benefit|yearly\ vigoro\ credit\ benefits|we\ offer\ a\ vigoro\ credit\ benefit|we\ offer\ vigoro\ credit\ benefit|vigoro\ credit\ benefit\ applies|vigoro\ credit\ benefits\ apply|vigoro\ credit\ benefit\ eligibility|vigoro\ credit\ benefits\ eligibility|vigoro\ credit\ benefit\ for\ freelancers|vigoro\ credit\ benefits\ for\ freelancers|vigoro\ credit\ benefit\ for\ gig\ workers|vigoro\ credit\ benefit\ for\ shift\ workers|vigoro\ credit\ benefit\ for\ night\ staff|vigoro\ credit\ benefit\ for\ weekend\ staff|vigoro\ credit\ benefit\ for\ hourly\ staff|vigoro\ credit\ benefit\ for\ managers|vigoro\ credit\ benefit\ for\ directors|vigoro\ credit\ benefit\ for\ drivers|vigoro\ credit\ benefit\ for\ nurses|vigoro\ credit\ benefit\ for\ trainees|vigoro\ credit\ benefit\ for\ part\-time\ workers|vigoro\ credit\ benefits\ for\ part\-time\ workers|vigoro\ credit\ benefit\ for\ full\-time\ workers|vigoro\ credit\ benefits\ for\ full\-time\ workers|vigoro\ credit\ benefit\ for\ our\ contractors|vigoro\ credit\ benefits\ for\ our\ contractors|vigoro\ credit\ benefit\ of\ \$250|vigoro\ credit\ benefit\ of\ \$300|vigoro\ credit\ benefit\ worth\ \$100|vigoro\ credit\ benefit\ worth\ \$500|vigoro\ credit\ benefit\ up\ to\ \$100|vigoro\ credit\ benefits\ up\ to\ \$100|vigoro\ credit\ benefit\ \(monthly\)|vigoro\ credit\ benefits\ \(monthly\)|vigoro\ credit\ benefit\ \(remote\)|vigoro\ credit\ benefit\ \(for\ employees\)|vigoro\ credit\ benefit\ subsidy|vigoro\ credit\ benefit\ discount|vigoro\ credit\ benefit\ voucher|subsidized\ vigoro\ credit\ benefit|subsidized\ vigoro\ credit\ benefits|company\ vigoro\ credit\ benefit|company\ vigoro\ credit\ benefits|vigoro\ credit\ benefit\ –\ program|vigoro\ credit\ benefit\ –\ included|vigoro\ credit\ benefit!!|vigoro\ credit\ benefits!!|vigoro\ credit\ benefit!\?|vigoro\ credit\ benefit\ for\ students|vigoro\ credit\ benefits\ for\ students|vigoro\ credit\ benefit\ for\ learners|vigoro\ credit\ benefits\ for\ learners|vigoro\ credit\ benefit\ for\ pupils|vigoro\ credit\ benefit\ for\ teachers|vigoro\ credit\ benefit\ for\ parents|vigoro\ credit\ benefit\ for\ graduates|vigoro\ credit\ benefit\ for\ alumni|vigoro\ credit\ benefit\ for\ a\ student|student\ vigoro\ credit\ benefit|student\ vigoro\ credit\ benefits|vigoro\ credit\ benefit\ credit|vigoro\ credit\ benefits\ credit|vigoro\ credit\ benefit\ credits|vigoro\ credit\ benefit\ worth\ \$250|vigoro\ credit\ benefits\ worth\ \$250|vigoro\ credit\ benefit\ worth\ \$50|vigoro\ credit\ benefit\ worth\ \$200|vigoro\ credit\ benefit\ worth\ \$75|vigoro\ credit\ benefit\ worth\ \$150|vigoro\ credit\ benefit\ of\ \$500|vigoro\ credit\ benefits\ of\ \$500|vigoro\ credit\ benefit\ up\ to\ \$250|vigoro\ credit\ benefits\ up\ to\ \$250|vigoro\ credit\ benefit\ allowance|vigoro\ credit\ benefits\ allowance|vigoro\ credit\ benefit\ cashback|vigoro\ credit\ benefit\ rebate|vigoro\ credit\ benefit\ refund|vigoro\ credit\ benefit\-programs|vigoro\ credit\ benefits\-programs|vigoro\ credit\ benefit\-plans|vigoro\ credit\ benefit\-packages|vigoro\ credit\ benefit–program|vigoro\ credit\ benefit–programs|vigoro\ credit\ benefit–plan|vigoro\ credit\ benefit–plans|vigoro\ credit\ benefit–package|vigoro\ credit\ benefit–packages|vigoro\ credit\ benefits–program|vigoro\ credit\ benefits–programs|vigoro\ credit\ benefit—program|vigoro\ credit\ benefit—programs|vigoro\ credit\ benefit—plan|vigoro\ credit\ benefit—package|vigoro\ credit\ benefit\ \(staff\)|vigoro\ credit\ benefits\ \(staff\)|vigoro\ credit\ benefit\ \(employees\)|vigoro\ credit\ benefit\ \(team\)|vigoro\ credit\ benefit\ \(all\ staff\)|vigoro\ credit\ benefit\ \(everyone\)|vigoro\ credit\ benefit\ \(for\ staff\)|no\ vigoro\ credit\ benefit|no\ vigoro\ credit\ benefits|vigoro\ credit\ benefit\ policy|vigoro\ credit\ benefits\ policy|vigoro\ credit\ benefit\ policies|vigoro\ credit\ benefits–plan|vigoro\ credit\ benefits–plans|vigoro\ credit\ benefits–package|vigoro\ credit\ benefits–packages|vigoro\ credit\ benefits—program|vigoro\ credit\ benefits—programs|vigoro\ credit\ benefits—plan|vigoro\ credit\ benefits—plans|vigoro\ credit\ benefits—package|vigoro\ credit\ benefits—packages|vigoro\ credit\ benefit—plans|vigoro\ credit\ benefit—packages|vigoro\ credit\ benefit\-perk|vigoro\ credit\ benefit\-perks|vigoro\ credit\ benefits\-perk|vigoro\ credit\ benefit\-scheme|vigoro\ credit\ benefit\-schemes|vigoro\ credit\ benefit\-option|vigoro\ credit\ benefit\-options|vigoro\ credit\ benefit\-policy|vigoro\ credit\ benefit\-policies|vigoro\ credit\ benefit\-entitlement|vigoro\ credit\ benefit\-reimbursement|vigoro\ credit\ benefit\-stipend|vigoro\ credit\ benefit\-allowance|a\ vigoro\ credit\ benefit\ plan|a\ vigoro\ credit\ benefit\ plans|a\ vigoro\ credit\ benefit\ package|a\ vigoro\ credit\ benefit\ packages|a\ vigoro\ credit\ benefits\ plan|a\ vigoro\ credit\ benefits\ package|a\ vigoro\ credit\ benefit\ perk|a\ vigoro\ credit\ benefit\ scheme|a\ vigoro\ credit\ benefit\ policy|the\ vigoro\ credit\ benefit\ plan|the\ vigoro\ credit\ benefit\ package|the\ vigoro\ credit\ benefits\ plan|the\ vigoro\ credit\ benefits\ package|the\ vigoro\ credit\ benefit\ perk|the\ vigoro\ credit\ benefit\ scheme|vigoro\ credit\ benefit\ today|vigoro\ credit\ benefits\ today|vigoro\ credit\ benefit\ now|vigoro\ credit\ benefits\ now|vigoro\ credit\ benefit\ plan\ today|vigoro\ credit\ benefit\ program\ today|vigoro\ credit\ benefit\ of\ \$400|vigoro\ credit\ benefits\ of\ \$400|vigoro\ credit\ benefit\ worth\ \$400|vigoro\ credit\ benefits\ worth\ \$400|vigoro\ credit\ benefit\ up\ to\ \$400|vigoro\ credit\ benefits\ up\ to\ \$400|vigoro\ credit\ benefit\ of\ \$600|vigoro\ credit\ benefits\ of\ \$600|vigoro\ credit\ benefit\ worth\ \$600|vigoro\ credit\ benefits\ worth\ \$600|vigoro\ credit\ benefit\ up\ to\ \$600|vigoro\ credit\ benefits\ up\ to\ \$600|vigoro\ credit\ benefit\ of\ \$800|vigoro\ credit\ benefits\ of\ \$800|vigoro\ credit\ benefit\ worth\ \$800|vigoro\ credit\ benefits\ worth\ \$800|vigoro\ credit\ benefit\ up\ to\ \$800|vigoro\ credit\ benefits\ up\ to\ \$800|vigoro\ credit\ benefit\ for\ dads|vigoro\ credit\ benefits\ for\ dads|vigoro\ credit\ benefit\ for\ fathers|vigoro\ credit\ benefits\ for\ fathers|vigoro\ credit\ benefits\ for\ parents|vigoro\ credit\ benefit\ for\ crew|vigoro\ credit\ benefits\ for\ crew|vigoro\ credit\ benefit\ for\ aides|vigoro\ credit\ benefits\ for\ aides|vigoro\ credit\ benefit\ for\ temps|vigoro\ credit\ benefits\ for\ temps|vigoro\ credit\ benefit\ for\ helpers|vigoro\ credit\ benefits\ for\ helpers|vigoro\ credit\ benefit\ for\ apprentices|vigoro\ credit\ benefits\ for\ apprentices|vigoro\ credit\ benefit\ for\ applicants|vigoro\ credit\ benefits\ for\ applicants|vigoro\ credit\ benefit\ for\ candidates|vigoro\ credit\ benefits\ for\ candidates|vigoro\ credit\ benefit\ for\ executives|vigoro\ credit\ benefits\ for\ executives|vigoro\ credit\ benefit\ bonus|vigoro\ credit\ benefits\ bonus|vigoro\ credit\ benefit\ grant|vigoro\ credit\ benefits\ grant|vigoro\ credit\ benefit\ points|vigoro\ credit\ benefits\ points|vigoro\ credit\ benefit\ reward|vigoro\ credit\ benefits\ reward|vigoro\ credit\ benefit\ coverage|vigoro\ credit\ benefits\ coverage|vigoro\ credit\ benefit\ fund|vigoro\ credit\ benefits\ fund|vigoro\ credit\ benefit\ support|vigoro\ credit\ benefits\ support|additional\ vigoro\ credit\ benefit|additional\ vigoro\ credit\ benefits|extra\ vigoro\ credit\ benefit|extra\ vigoro\ credit\ benefits|vigoro\ credit\ benefit\ \$400|vigoro\ credit\ benefits\ \$400|vigoro\ credit\ benefit\ \$600|vigoro\ credit\ benefits\ \$600|vigoro\ credit\ benefit\ \$800|vigoro\ credit\ benefits\ \$800|vigoro\ credit\ benefit\ \$900|vigoro\ credit\ benefits\ \$900|vigoro\ credit\ benefit\ of\ \$900|vigoro\ credit\ benefits\ of\ \$900|vigoro\ credit\ benefit\ worth\ \$900|vigoro\ credit\ benefits\ worth\ \$900|vigoro\ credit\ benefit\ up\ to\ \$900|vigoro\ credit\ benefits\ up\ to\ \$900|vigoro\ credit\ benefit\ for\ moms|vigoro\ credit\ benefits\ for\ moms|vigoro\ credit\ benefit\ for\ mothers|vigoro\ credit\ benefits\ for\ mothers|vigoro\ credit\ benefit\ for\ kids|vigoro\ credit\ benefits\ for\ kids|vigoro\ credit\ benefit\ for\ children|vigoro\ credit\ benefits\ for\ children|vigoro\ credit\ benefit\ for\ seniors|vigoro\ credit\ benefits\ for\ seniors|vigoro\ credit\ benefit\ for\ retirees|vigoro\ credit\ benefits\ for\ retirees|vigoro\ credit\ benefit\ for\ veterans|vigoro\ credit\ benefits\ for\ veterans|vigoro\ credit\ benefit\ for\ spouses|vigoro\ credit\ benefits\ for\ spouses|vigoro\ credit\ benefit\ for\ partners|vigoro\ credit\ benefits\ for\ partners|vigoro\ credit\ benefit\ for\ families|vigoro\ credit\ benefits\ for\ families|vigoro\ credit\ benefit\ for\ dependents|vigoro\ credit\ benefits\ for\ dependents|vigoro\ credit\ benefit\ card|vigoro\ credit\ benefits\ card|vigoro\ credit\ benefit\ pass|vigoro\ credit\ benefits\ pass|vigoro\ credit\ benefit\ access|vigoro\ credit\ benefits\ access|vigoro\ credit\ benefit\ entry|vigoro\ credit\ benefits\ entry|vigoro\ credit\ benefit\ \$1000|vigoro\ credit\ benefits\ \$1000|vigoro\ credit\ benefit\ worth\ \$1000|vigoro\ credit\ benefits\ worth\ \$1000|vigoro\ credit\ benefit\ up\ to\ \$1000|vigoro\ credit\ benefits\ up\ to\ \$1000|vigoro\ credit\ benefit\ \$125|vigoro\ credit\ benefits\ \$125|vigoro\ credit\ benefit\ \$175|vigoro\ credit\ benefits\ \$175|vigoro\ credit\ benefit\ for\ grandparents|vigoro\ credit\ benefits\ for\ grandparents|vigoro\ credit\ benefit\ for\ toddlers|vigoro\ credit\ benefits\ for\ toddlers|vigoro\ credit\ benefit\ for\ infants|vigoro\ credit\ benefits\ for\ infants|vigoro\ credit\ benefit\ for\ babies|vigoro\ credit\ benefits\ for\ babies|vigoro\ credit\ benefit\ for\ teens|vigoro\ credit\ benefits\ for\ teens|vigoro\ credit\ benefit\ for\ teenagers|vigoro\ credit\ benefits\ for\ teenagers|vigoro\ credit\ benefit\ for\ adults|vigoro\ credit\ benefits\ for\ adults|vigoro\ credit\ benefit\ for\ women|vigoro\ credit\ benefits\ for\ women|vigoro\ credit\ benefit\ for\ men|vigoro\ credit\ benefits\ for\ men|vigoro\ credit\ benefit\ for\ girls|vigoro\ credit\ benefits\ for\ girls|vigoro\ credit\ benefit\ for\ boys|vigoro\ credit\ benefits\ for\ boys|vigoro\ credit\ benefit\ ticket|vigoro\ credit\ benefits\ ticket|vigoro\ credit\ benefits\ voucher|vigoro\ credit\ benefit\ membership|vigoro\ credit\ benefits\ membership|vigoro\ credit\ benefit\ subscription|vigoro\ credit\ benefits\ subscription|vigoro\ credit\ benefit\ \$1500|vigoro\ credit\ benefits\ \$1500|vigoro\ credit\ benefit\ worth\ \$1500|vigoro\ credit\ benefits\ worth\ \$1500|vigoro\ credit\ benefit\ up\ to\ \$1500|vigoro\ credit\ benefits\ up\ to\ \$1500|vigoro\ credit\ benefit\ \$225|vigoro\ credit\ benefits\ \$225|vigoro\ credit\ benefit\ \$275|vigoro\ credit\ benefits\ \$275|vigoro\ credit\ benefit\ is\ included|vigoro\ credit\ benefits\ are\ included|vigoro\ credit\ benefit\ is\ provided|vigoro\ credit\ benefits\ are\ provided|vigoro\ credit\ benefit\ \-\ included|vigoro\ credit\ benefits\ \-\ included|vigoro\ credit\ benefit\ \-\ provided|vigoro\ credit\ benefits\ \-\ provided|a\ monthly\ vigoro\ credit\ benefit|a\ monthly\ vigoro\ credit\ benefits|the\ monthly\ vigoro\ credit\ benefit|vigoro\ credit\ benefit\ per\ month|vigoro\ credit\ benefits\ per\ month|vigoro\ credit\ benefit\ per\ year|vigoro\ credit\ benefits\ per\ year|vigoro\ credit\ benefit\ \(worth\ \$100\)|vigoro\ credit\ benefits\ \(worth\ \$100\)|vigoro\ credit\ benefit\ \&\ more|vigoro\ credit\ benefits\ \&\ more|vigoro\ credit\ benefit\ from\ day\ one|vigoro\ credit\ benefits\ from\ day\ one|vigoro\ credit\ benefit\ for\ every\ employee|vigoro\ credit\ benefits\ for\ every\ employee|vigoro\ credit\ benefit\ for\ each\ employee|vigoro\ credit\ benefits\ for\ each\ employee|vigoro\ credit\ benefit\ for\ every\ worker|vigoro\ credit\ benefits\ for\ every\ worker|vigoro\ credit\ benefit\ for\ each\ worker|vigoro\ credit\ benefits\ for\ each\ worker|vigoro\ credit\ benefit\ for\ employee|vigoro\ credit\ benefits\ for\ employee|vigoro\ credit\ benefit\ for\ worker|vigoro\ credit\ benefits\ for\ worker|vigoro\ credit\ benefit\ for\ all\ the\ staff|vigoro\ credit\ benefits\ for\ all\ the\ staff|vigoro\ credit\ benefit\ for\ all\ the\ employees|vigoro\ credit\ benefits\ for\ all\ the\ employees|vigoro\ credit\ benefit\ perks|vigoro\ credit\ benefits\ perks|vigoro\ credit\ benefit\ weekly|vigoro\ credit\ benefits\ weekly|vigoro\ credit\ benefit\ \$700|vigoro\ credit\ benefits\ \$700|vigoro\ credit\ benefit\ \$500|vigoro\ credit\ benefits\ \$500|vigoro\ credit\ benefit\ worth\ \$950|vigoro\ credit\ benefits\ worth\ \$950|vigoro\ credit\ benefit\ worth\ \$700|vigoro\ credit\ benefits\ worth\ \$700|vigoro\ credit\ benefit\ up\ to\ \$700|vigoro\ credit\ benefits\ up\ to\ \$700|vigoro\ credit\ benefit\ for\ sons|vigoro\ credit\ benefits\ for\ sons|vigoro\ credit\ benefit\ for\ daughters|vigoro\ credit\ benefits\ for\ daughters|vigoro\ credit\ benefit\ for\ siblings|vigoro\ credit\ benefits\ for\ siblings|vigoro\ credit\ benefit\ for\ brothers|vigoro\ credit\ benefits\ for\ brothers|vigoro\ credit\ benefit\ for\ sisters|vigoro\ credit\ benefits\ for\ sisters|vigoro\ credit\ benefit\ for\ husbands|vigoro\ credit\ benefits\ for\ husbands|vigoro\ credit\ benefit\ for\ wives|vigoro\ credit\ benefits\ for\ wives|vigoro\ credit\ benefit\ for\ grandchildren|vigoro\ credit\ benefits\ for\ grandchildren|vigoro\ credit\ benefit\ for\ nieces|vigoro\ credit\ benefits\ for\ nieces|vigoro\ credit\ benefit\ for\ nephews|vigoro\ credit\ benefits\ for\ nephews|vigoro\ credit\ benefit\ for\ uncles|vigoro\ credit\ benefits\ for\ uncles|vigoro\ credit\ benefit\ for\ aunts|vigoro\ credit\ benefits\ for\ aunts|vigoro\ credit\ benefit\ for\ cousins|vigoro\ credit\ benefits\ for\ cousins|vigoro\ credit\ benefit\ wallet|vigoro\ credit\ benefits\ wallet|vigoro\ credit\ benefit\ gift|vigoro\ credit\ benefits\ gift|vigoro\ credit\ benefit\ coupon|vigoro\ credit\ benefits\ coupon|vigoro\ credit\ benefit\ deal|vigoro\ credit\ benefits\ deal|vigoro\ credit\ benefit\ credit\ card|vigoro\ credit\ benefits\ credit\ card|vigoro\ credit\ benefit\ gift\ card|vigoro\ credit\ benefits\ gift\ card|vigoro\ credit\ benefit\ \$2000|vigoro\ credit\ benefits\ \$2000|vigoro\ credit\ benefit\ worth\ \$2000|vigoro\ credit\ benefits\ worth\ \$2000|vigoro\ credit\ benefit\ up\ to\ \$2000|vigoro\ credit\ benefits\ up\ to\ \$2000|vigoro\ credit\ benefit\ \$325|vigoro\ credit\ benefits\ \$325|vigoro\ credit\ benefit\ \$375|vigoro\ credit\ benefits\ \$375|vigoro\ credit\ benefit…|vigoro\ credit\ benefits…|vigoro\ credit\ benefit\ …|vigoro\ credit\ benefits\ …|vigoro\ credit\ benefit\-|vigoro\ credit\ benefits\-|vigoro\ credit\ benefit\ \-|vigoro\ credit\ benefits\ \-|vigoro\ credit\ benefit–|vigoro\ credit\ benefits–|vigoro\ credit\ benefit—|vigoro\ credit\ benefits—|vigoro\ credit\ benefit\ wallet\ for\ employees|vigoro\ credit\ benefits\ wallet\ for\ employees|vigoro\ credit\ benefit\ wallet\ for\ staff|vigoro\ credit\ benefits\ wallet\ for\ staff|vigoro\ credit\ benefit\ for\ in\-laws|vigoro\ credit\ benefits\ for\ in\-laws|vigoro\ credit\ benefit\ for\ stepchildren|vigoro\ credit\ benefits\ for\ stepchildren|vigoro\ credit\ benefit\ for\ stepkids|vigoro\ credit\ benefits\ for\ stepkids|vigoro\ credit\ benefit\ for\ foster\ children|vigoro\ credit\ benefits\ for\ foster\ children|vigoro\ credit\ benefit\ for\ adopted\ children|vigoro\ credit\ benefits\ for\ adopted\ children|vigoro\ credit\ benefit\ for\ godchildren|vigoro\ credit\ benefits\ for\ godchildren|vigoro\ credit\ benefit\ for\ grandsons|vigoro\ credit\ benefits\ for\ grandsons|vigoro\ credit\ benefit\ for\ granddaughters|vigoro\ credit\ benefits\ for\ granddaughters|vigoro\ credit\ benefit\ for\ great\-grandchildren|vigoro\ credit\ benefits\ for\ great\-grandchildren|vigoro\ credit\ benefit\ for\ parents\-in\-law|vigoro\ credit\ benefits\ for\ parents\-in\-law|vigoro\ credit\ benefit\ for\ mothers\-in\-law|vigoro\ credit\ benefits\ for\ mothers\-in\-law|vigoro\ credit\ benefit\ for\ fathers\-in\-law|vigoro\ credit\ benefits\ for\ fathers\-in\-law|vigoro\ credit\ benefit\ for\ sisters\-in\-law|vigoro\ credit\ benefits\ for\ sisters\-in\-law|vigoro\ credit\ benefit\ for\ brothers\-in\-law|vigoro\ credit\ benefits\ for\ brothers\-in\-law|vigoro\ credit\ benefit\ check|vigoro\ credit\ benefits\ check|vigoro\ credit\ benefit\ payout|vigoro\ credit\ benefits\ payout|vigoro\ credit\ benefit\ app|vigoro\ credit\ benefits\ app|vigoro\ credit\ benefit\ portal|vigoro\ credit\ benefits\ portal|vigoro\ credit\ benefit\ account|vigoro\ credit\ benefits\ account|vigoro\ credit\ benefit\ balance|vigoro\ credit\ benefits\ balance|vigoro\ credit\ benefit\ \$2500|vigoro\ credit\ benefits\ \$2500|vigoro\ credit\ benefit\ worth\ \$2500|vigoro\ credit\ benefits\ worth\ \$2500|vigoro\ credit\ benefit\ up\ to\ \$2500|vigoro\ credit\ benefits\ up\ to\ \$2500|vigoro\ credit\ benefit\ \$100|vigoro\ credit\ benefits\ \$100|vigoro\ credit\ benefit\ \$425|vigoro\ credit\ benefits\ \$425|vigoro\ credit\ benefit\ \$475|vigoro\ credit\ benefits\ \$475|vigoro\ credit\ benefit\ each\ month|vigoro\ credit\ benefits\ each\ month|vigoro\ credit\ benefit\ every\ month|vigoro\ credit\ benefits\ every\ month|vigoro\ credit\ benefit\ each\ year|vigoro\ credit\ benefits\ each\ year|vigoro\ credit\ benefit\ every\ year|vigoro\ credit\ benefits\ every\ year|vigoro\ credit\ benefit\ each\ week|vigoro\ credit\ benefits\ each\ week|vigoro\ credit\ benefit\ every\ week|vigoro\ credit\ benefits\ every\ week|vigoro\ credit\ benefit\ each\ day|vigoro\ credit\ benefits\ each\ day|vigoro\ credit\ benefit\ every\ day|vigoro\ credit\ benefits\ every\ day|vigoro\ credit\ benefit\ per\ week|vigoro\ credit\ benefits\ per\ week|vigoro\ credit\ benefit\ per\ day|vigoro\ credit\ benefits\ per\ day|vigoro\ credit\ benefit;|vigoro\ credit\ benefits;|vigoro\ credit\ benefit,|vigoro\ credit\ benefits,|vigoro\ credit\ benefit\ check\ for\ employees|vigoro\ credit\ benefits\ check\ for\ employees|vigoro\ credit\ benefit\ account\ for\ staff|vigoro\ credit\ benefits\ account\ for\ staff|free\ vigoro\ credit\ benefits\ for\ all\ staff|free\ vigoro\ credit\ benefit\ for\ all\ employees|free\ vigoro\ credit\ benefits\ for\ all\ employees|free\ vigoro\ credit\ benefits\ for\ team|free\ vigoro\ credit\ benefit\ for\ volunteers|free\ vigoro\ credit\ benefits\ for\ volunteers|free\ vigoro\ credit\ benefit\ for\ workers|free\ vigoro\ credit\ benefits\ for\ workers|free\ vigoro\ credit\ benefit\ for\ everyone|free\ vigoro\ credit\ benefits\ for\ everyone|free\ vigoro\ credit\ benefit\ for\ team\ members|free\ vigoro\ credit\ benefits\ for\ team\ members|free\ vigoro\ credit\ benefit\ for\ colleagues|free\ vigoro\ credit\ benefits\ for\ colleagues|includes\ vigoro\ credit\ benefit\ for\ staff|includes\ vigoro\ credit\ benefits\ for\ staff|includes\ vigoro\ credit\ benefit\ for\ employees|includes\ vigoro\ credit\ benefits\ for\ employees|includes\ vigoro\ credit\ benefit\ for\ all\ staff|includes\ vigoro\ credit\ benefits\ for\ all\ staff|includes\ vigoro\ credit\ benefit\ for\ all\ employees|includes\ vigoro\ credit\ benefits\ for\ all\ employees|includes\ vigoro\ credit\ benefit\ for\ team|includes\ vigoro\ credit\ benefits\ for\ team|includes\ vigoro\ credit\ benefit\ for\ volunteers|includes\ vigoro\ credit\ benefits\ for\ volunteers|includes\ vigoro\ credit\ benefit\ for\ workers|includes\ vigoro\ credit\ benefits\ for\ workers|includes\ vigoro\ credit\ benefit\ for\ everyone|includes\ vigoro\ credit\ benefits\ for\ everyone|includes\ vigoro\ credit\ benefit\ for\ team\ members|includes\ vigoro\ credit\ benefits\ for\ team\ members|includes\ vigoro\ credit\ benefit\ for\ colleagues|includes\ vigoro\ credit\ benefits\ for\ colleagues|with\ vigoro\ credit\ benefit\ for\ staff|with\ vigoro\ credit\ benefits\ for\ staff|with\ vigoro\ credit\ benefit\ for\ employees|with\ vigoro\ credit\ benefits\ for\ employees|with\ vigoro\ credit\ benefit\ for\ all\ staff|with\ vigoro\ credit\ benefits\ for\ all\ staff|with\ vigoro\ credit\ benefit\ for\ all\ employees|with\ vigoro\ credit\ benefits\ for\ all\ employees|with\ vigoro\ credit\ benefit\ for\ team|with\ vigoro\ credit\ benefits\ for\ team|with\ vigoro\ credit\ benefit\ for\ volunteers|with\ vigoro\ credit\ benefits\ for\ volunteers|with\ vigoro\ credit\ benefit\ for\ workers|with\ vigoro\ credit\ benefits\ for\ workers|with\ vigoro\ credit\ benefit\ for\ everyone|with\ vigoro\ credit\ benefits\ for\ everyone|with\ vigoro\ credit\ benefit\ for\ team\ members|with\ vigoro\ credit\ benefits\ for\ team\ members|with\ vigoro\ credit\ benefit\ for\ colleagues|with\ vigoro\ credit\ benefits\ for\ colleagues|our\ vigoro\ credit\ benefits\ for\ employees|our\ vigoro\ credit\ benefit\ for\ all\ staff|our\ vigoro\ credit\ benefits\ for\ all\ staff|our\ vigoro\ credit\ benefit\ for\ all\ employees|our\ vigoro\ credit\ benefits\ for\ all\ employees|our\ vigoro\ credit\ benefits\ for\ team|our\ vigoro\ credit\ benefit\ for\ volunteers|our\ vigoro\ credit\ benefits\ for\ volunteers|our\ vigoro\ credit\ benefit\ for\ workers|our\ vigoro\ credit\ benefits\ for\ workers|our\ vigoro\ credit\ benefit\ for\ everyone|our\ vigoro\ credit\ benefits\ for\ everyone|our\ vigoro\ credit\ benefit\ for\ team\ members|our\ vigoro\ credit\ benefits\ for\ team\ members|our\ vigoro\ credit\ benefit\ for\ colleagues|our\ vigoro\ credit\ benefits\ for\ colleagues|your\ vigoro\ credit\ benefits\ for\ staff|your\ vigoro\ credit\ benefit\ for\ employees|your\ vigoro\ credit\ benefits\ for\ employees|your\ vigoro\ credit\ benefit\ for\ all\ staff|your\ vigoro\ credit\ benefits\ for\ all\ staff|your\ vigoro\ credit\ benefit\ for\ all\ employees|your\ vigoro\ credit\ benefits\ for\ all\ employees|your\ vigoro\ credit\ benefit\ for\ team|your\ vigoro\ credit\ benefits\ for\ team|your\ vigoro\ credit\ benefit\ for\ volunteers|your\ vigoro\ credit\ benefits\ for\ volunteers|your\ vigoro\ credit\ benefit\ for\ workers|your\ vigoro\ credit\ benefits\ for\ workers|your\ vigoro\ credit\ benefit\ for\ everyone|your\ vigoro\ credit\ benefits\ for\ everyone|your\ vigoro\ credit\ benefit\ for\ team\ members|your\ vigoro\ credit\ benefits\ for\ team\ members|your\ vigoro\ credit\ benefit\ for\ colleagues|your\ vigoro\ credit\ benefits\ for\ colleagues|vigoro\ credit\ benefit\ for\ widows|vigoro\ credit\ benefits\ for\ widows|vigoro\ credit\ benefit\ for\ widowers|vigoro\ credit\ benefits\ for\ widowers|vigoro\ credit\ benefit\ for\ orphans|vigoro\ credit\ benefits\ for\ orphans|vigoro\ credit\ benefit\ for\ foster\ parents|vigoro\ credit\ benefits\ for\ foster\ parents|vigoro\ credit\ benefit\ for\ single\ parents|vigoro\ credit\ benefits\ for\ single\ parents|vigoro\ credit\ benefit\ for\ new\ parents|vigoro\ credit\ benefits\ for\ new\ parents|vigoro\ credit\ benefit\ for\ expecting\ mothers|vigoro\ credit\ benefits\ for\ expecting\ mothers|vigoro\ credit\ benefit\ for\ pregnant\ women|vigoro\ credit\ benefits\ for\ pregnant\ women|vigoro\ credit\ benefit\ helpline|vigoro\ credit\ benefits\ helpline|vigoro\ credit\ benefit\ hotline|vigoro\ credit\ benefits\ hotline|vigoro\ credit\ benefit\ center|vigoro\ credit\ benefits\ center|vigoro\ credit\ benefit\ centre|vigoro\ credit\ benefits\ centre|vigoro\ credit\ benefit\ office|vigoro\ credit\ benefits\ office|vigoro\ credit\ benefit\ desk|vigoro\ credit\ benefits\ desk|vigoro\ credit\ benefit\ line|vigoro\ credit\ benefits\ line|vigoro\ credit\ benefit\ \$3000|vigoro\ credit\ benefits\ \$3000|vigoro\ credit\ benefit\ worth\ \$3000|vigoro\ credit\ benefits\ worth\ \$3000|vigoro\ credit\ benefit\ up\ to\ \$3000|vigoro\ credit\ benefits\ up\ to\ \$3000|vigoro\ credit\ benefit\ \$525|vigoro\ credit\ benefits\ \$525|vigoro\ credit\ benefit\ \$575|vigoro\ credit\ benefits\ \$575|vigoro\ credit\ benefit\ twice\ a\ month|vigoro\ credit\ benefits\ twice\ a\ month|vigoro\ credit\ benefit\ twice\ a\ year|vigoro\ credit\ benefits\ twice\ a\ year|vigoro\ credit\ benefit\ once\ a\ month|vigoro\ credit\ benefits\ once\ a\ month|vigoro\ credit\ benefit\ once\ a\ year|vigoro\ credit\ benefits\ once\ a\ year|vigoro\ credit\ benefit\.\.|vigoro\ credit\ benefits\.\.|free\ vigoro\-credit\ benefit|free\ vigoro\-credit\ benefits|includes\ vigoro\-credit\ benefit|includes\ vigoro\-credit\ benefits|with\ vigoro\-credit\ benefit|with\ vigoro\-credit\ benefits|our\ vigoro\-credit\ benefit|our\ vigoro\-credit\ benefits|your\ vigoro\-credit\ benefit|your\ vigoro\-credit\ benefits|a\ vigoro\-credit\ benefits|the\ vigoro\-credit\ benefit|monthly\ vigoro\-credit\ benefit|monthly\ vigoro\-credit\ benefits|annual\ vigoro\-credit\ benefit|annual\ vigoro\-credit\ benefits|generous\ vigoro\-credit\ benefit|generous\ vigoro\-credit\ benefits|paid\ vigoro\-credit\ benefit|paid\ vigoro\-credit\ benefits|vigoro\-credit\ benefits\ for\ employees|vigoro\-credit\ benefits\ for\ all\ staff|vigoro\-credit\ benefits\ for\ all\ employees|vigoro\-credit\ benefits\ for\ team|vigoro\-credit\ benefit\ for\ volunteers|vigoro\-credit\ benefits\ for\ volunteers|vigoro\-credit\ benefit\ for\ workers|vigoro\-credit\ benefits\ for\ workers|vigoro\-credit\ benefit\ for\ everyone|vigoro\-credit\ benefits\ for\ everyone|vigoro\-credit\ benefit\ for\ team\ members|vigoro\-credit\ benefits\ for\ team\ members|vigoro\-credit\ benefit\ for\ colleagues|vigoro\-credit\ benefits\ for\ colleagues|vigoro\-credit\ benefit\ for\ contractors|vigoro\-credit\ benefits\ for\ contractors|vigoro\-credit\ benefit\ for\ interns|vigoro\-credit\ benefits\ for\ interns|vigoro\-credit\ benefit\ package|vigoro\-credit\ benefits\ package|vigoro\-credit\ benefit\ scheme|vigoro\-credit\ benefits\ scheme|vigoro\-credit\ benefit\ policy|vigoro\-credit\ benefits\ policy|vigoro\-credit\ benefit\ perk|vigoro\-credit\ benefits\ perk|vigoro\-credit\ benefit\ options|vigoro\-credit\ benefits\ options|vigoro\ credit\ benefit\ \$3500|vigoro\ credit\ benefits\ \$3500|vigoro\ credit\ benefit\ worth\ \$3500|vigoro\ credit\ benefits\ worth\ \$3500|vigoro\ credit\ benefit\ up\ to\ \$3500|vigoro\ credit\ benefits\ up\ to\ \$3500|vigoro\ credit\ benefit\ \$625|vigoro\ credit\ benefits\ \$625|vigoro\ credit\ benefit\ \$675|vigoro\ credit\ benefits\ \$675|vigoro\ credit\ benefit\ for\ stepparents|vigoro\ credit\ benefits\ for\ stepparents|vigoro\ credit\ benefit\ for\ stepmothers|vigoro\ credit\ benefits\ for\ stepmothers|vigoro\ credit\ benefit\ for\ stepfathers|vigoro\ credit\ benefits\ for\ stepfathers|vigoro\ credit\ benefit\ for\ godparents|vigoro\ credit\ benefits\ for\ godparents|vigoro\ credit\ benefit\ for\ godmothers|vigoro\ credit\ benefits\ for\ godmothers|vigoro\ credit\ benefit\ for\ godfathers|vigoro\ credit\ benefits\ for\ godfathers|vigoro\ credit\ benefit\ for\ boyfriends|vigoro\ credit\ benefits\ for\ boyfriends|vigoro\ credit\ benefit\ for\ girlfriends|vigoro\ credit\ benefits\ for\ girlfriends|vigoro\ credit\ benefit\ marketplace|vigoro\ credit\ benefits\ marketplace|vigoro\ credit\ benefit\ store|vigoro\ credit\ benefits\ store|vigoro\ credit\ benefit\ shop|vigoro\ credit\ benefits\ shop|vigoro\ credit\ benefit\ catalog|vigoro\ credit\ benefits\ catalog|vigoro\ credit\ benefit\ catalogue|vigoro\ credit\ benefits\ catalogue|vigoro\ credit\ benefit\ directory|vigoro\ credit\ benefits\ directory|vigoro\ credit\ benefit\ guide|vigoro\ credit\ benefits\ guide|vigoro\ credit\ benefit\ handbook|vigoro\ credit\ benefits\ handbook|vigoro\ credit\ benefit\ every\ other\ month|vigoro\ credit\ benefits\ every\ other\ month|vigoro\ credit\ benefit\ every\ other\ year|vigoro\ credit\ benefits\ every\ other\ year|vigoro\ credit\ benefit\ every\ other\ week|vigoro\ credit\ benefits\ every\ other\ week|vigoro\ credit\ benefit\ twice\ weekly|vigoro\ credit\ benefits\ twice\ weekly|vigoro\ credit\ benefit\ twice\ monthly|vigoro\ credit\ benefits\ twice\ monthly|vigoro\ credit\ benefit\ twice\ yearly|vigoro\ credit\ benefits\ twice\ yearly|vigoro\ credit\ benefit\ once\ weekly|vigoro\ credit\ benefits\ once\ weekly|vigoro\ credit\ benefits\.\.\.|"vigoro\ credit\ benefit"|"vigoro\ credit\ benefits"|'vigoro\ credit\ benefit'|'vigoro\ credit\ benefits'|“vigoro\ credit\ benefit”|“vigoro\ credit\ benefits”|‘vigoro\ credit\ benefit’|‘vigoro\ credit\ benefits’|\[vigoro\ credit\ benefit\]|\[vigoro\ credit\ benefits\]|\{vigoro\ credit\ benefit\}|\{vigoro\ credit\ benefits\}|«vigoro\ credit\ benefit»|«vigoro\ credit\ benefits»|\(vigoro\ credit\ benefit|\(vigoro\ credit\ benefits|\[vigoro\ credit\ benefit|\[vigoro\ credit\ benefits|vigoro​\ credit\ benefit|vigoro​\ credit\ benefits|vigoro\ credit\ bene​fit|vigoro\ credit\ bene​fits|vigoro‌\ credit\ benefit|vigoro‌\ credit\ benefits|vigoro\ credit\ bene‌fit|vigoro\ credit\ bene‌fits|vigoro‍\ credit\ benefit|vigoro‍\ credit\ benefits|vigoro\ credit\ bene‍fit|vigoro\ credit\ bene‍fits|vigoro­\ credit\ benefit|vigoro­\ credit\ benefits|vigoro\ credit\ bene­fit|vigoro\ credit\ bene­fits|vigoro⁠\ credit\ benefit|vigoro⁠\ credit\ benefits|vigoro\ credit\ bene⁠fit|vigoro\ credit\ bene⁠fits|vigoro﻿\ credit\ benefit|vigoro﻿\ credit\ benefits|vigoro\ credit\ bene﻿fit|vigoro\ credit\ bene﻿fits|vigoro\ credit\ benefit\ \&\ perks|vigoro\ credit\ benefits\ \&\ perks|vigoro\ credit\ benefit\ \+\ perks|vigoro\ credit\ benefits\ \+\ perks|vigoro\ credit\ benefit\ \&\ benefits|vigoro\ credit\ benefits\ \&\ benefits|vigoro\ credit\ benefit\ \+\ benefits|vigoro\ credit\ benefits\ \+\ benefits|vigoro\ credit\ benefit\ \&\ extras|vigoro\ credit\ benefits\ \&\ extras|vigoro\ credit\ benefit\ \+\ extras|vigoro\ credit\ benefits\ \+\ extras|plus\ vigoro\ credit\ benefit|plus\ vigoro\ credit\ benefits|plus\ vigoro\ credit\ benefit\ program|plus\ vigoro\ credit\ benefits\ program|also\ vigoro\ credit\ benefit|also\ vigoro\ credit\ benefits|also\ vigoro\ credit\ benefit\ program|also\ vigoro\ credit\ benefits\ program|our\ vigoro\ credit\ benefit\ scheme|our\ vigoro\ credit\ benefits\ scheme|our\ vigoro\ credit\ benefit\ perk|our\ vigoro\ credit\ benefits\ perk|your\ vigoro\ credit\ benefits\ program|your\ vigoro\ credit\ benefits\ plan|your\ vigoro\ credit\ benefit\ package|your\ vigoro\ credit\ benefits\ package|your\ vigoro\ credit\ benefit\ scheme|your\ vigoro\ credit\ benefits\ scheme|your\ vigoro\ credit\ benefit\ perk|your\ vigoro\ credit\ benefits\ perk|the\ vigoro\ credit\ benefits\ program|the\ vigoro\ credit\ benefits\ scheme|the\ vigoro\ credit\ benefits\ perk|a\ vigoro\ credit\ benefits\ scheme|a\ vigoro\ credit\ benefits\ perk|free\ vigoro\ credit\ benefit\ package|free\ vigoro\ credit\ benefits\ package|free\ vigoro\ credit\ benefit\ scheme|free\ vigoro\ credit\ benefits\ scheme|free\ vigoro\ credit\ benefit\ perk|free\ vigoro\ credit\ benefits\ perk|staff\ vigoro\ credit\ benefits\ program|staff\ vigoro\ credit\ benefit\ plan|staff\ vigoro\ credit\ benefits\ plan|staff\ vigoro\ credit\ benefit\ package|staff\ vigoro\ credit\ benefits\ package|staff\ vigoro\ credit\ benefit\ scheme|staff\ vigoro\ credit\ benefits\ scheme|staff\ vigoro\ credit\ benefit\ perk|staff\ vigoro\ credit\ benefits\ perk|employee\ vigoro\ credit\ benefits\ plan|employee\ vigoro\ credit\ benefit\ package|employee\ vigoro\ credit\ benefits\ package|employee\ vigoro\ credit\ benefit\ scheme|employee\ vigoro\ credit\ benefits\ scheme|employee\ vigoro\ credit\ benefit\ perk|employee\ vigoro\ credit\ benefits\ perk|monthly\ vigoro\ credit\ benefit\ scheme|monthly\ vigoro\ credit\ benefits\ scheme|monthly\ vigoro\ credit\ benefit\ perk|monthly\ vigoro\ credit\ benefits\ perk|annual\ vigoro\ credit\ benefits\ program|annual\ vigoro\ credit\ benefits\ plan|annual\ vigoro\ credit\ benefits\ package|annual\ vigoro\ credit\ benefit\ scheme|annual\ vigoro\ credit\ benefits\ scheme|annual\ vigoro\ credit\ benefit\ perk|annual\ vigoro\ credit\ benefits\ perk|generous\ vigoro\ credit\ benefits\ plan|generous\ vigoro\ credit\ benefits\ package|generous\ vigoro\ credit\ benefit\ scheme|generous\ vigoro\ credit\ benefits\ scheme|generous\ vigoro\ credit\ benefit\ perk|generous\ vigoro\ credit\ benefits\ perk|paid\ vigoro\ credit\ benefit\ program|paid\ vigoro\ credit\ benefits\ program|paid\ vigoro\ credit\ benefit\ plan|paid\ vigoro\ credit\ benefits\ plan|paid\ vigoro\ credit\ benefit\ package|paid\ vigoro\ credit\ benefits\ package|paid\ vigoro\ credit\ benefit\ scheme|paid\ vigoro\ credit\ benefits\ scheme|paid\ vigoro\ credit\ benefit\ perk|paid\ vigoro\ credit\ benefits\ perk|includes\ vigoro\ credit\ benefits\ program|includes\ vigoro\ credit\ benefit\ plan|includes\ vigoro\ credit\ benefits\ plan|includes\ vigoro\ credit\ benefit\ package|includes\ vigoro\ credit\ benefits\ package|includes\ vigoro\ credit\ benefit\ scheme|includes\ vigoro\ credit\ benefits\ scheme|includes\ vigoro\ credit\ benefit\ perk|includes\ vigoro\ credit\ benefits\ perk|with\ vigoro\ credit\ benefit\ program|with\ vigoro\ credit\ benefits\ program|with\ vigoro\ credit\ benefit\ plan|with\ vigoro\ credit\ benefits\ plan|with\ vigoro\ credit\ benefit\ package|with\ vigoro\ credit\ benefits\ package|with\ vigoro\ credit\ benefit\ scheme|with\ vigoro\ credit\ benefits\ scheme|with\ vigoro\ credit\ benefit\ perk|with\ vigoro\ credit\ benefits\ perk|vigoro\ credit\ benefit\ for\ fiances|vigoro\ credit\ benefits\ for\ fiances|vigoro\ credit\ benefit\ for\ fiancees|vigoro\ credit\ benefits\ for\ fiancees|vigoro\ credit\ benefit\ for\ roommates|vigoro\ credit\ benefits\ for\ roommates|vigoro\ credit\ benefit\ for\ housemates|vigoro\ credit\ benefits\ for\ housemates|vigoro\ credit\ benefit\ for\ neighbors|vigoro\ credit\ benefits\ for\ neighbors|vigoro\ credit\ benefit\ for\ neighbours|vigoro\ credit\ benefits\ for\ neighbours|vigoro\ credit\ benefit\ for\ guests|vigoro\ credit\ benefits\ for\ guests|vigoro\ credit\ benefit\ for\ visitors|vigoro\ credit\ benefits\ for\ visitors|vigoro\ credit\ benefit\ lounge|vigoro\ credit\ benefits\ lounge|vigoro\ credit\ benefit\ room|vigoro\ credit\ benefits\ room|vigoro\ credit\ benefit\ space|vigoro\ credit\ benefits\ space|vigoro\ credit\ benefit\ area|vigoro\ credit\ benefits\ area|vigoro\ credit\ benefit\ zone|vigoro\ credit\ benefits\ zone|vigoro\ credit\ benefit\ corner|vigoro\ credit\ benefits\ corner|vigoro\ credit\ benefit\ hub|vigoro\ credit\ benefits\ hub|vigoro\ credit\ benefit\ club|vigoro\ credit\ benefits\ club|vigoro\ credit\ benefit\ \$4000|vigoro\ credit\ benefits\ \$4000|vigoro\ credit\ benefit\ worth\ \$4000|vigoro\ credit\ benefits\ worth\ \$4000|vigoro\ credit\ benefit\ up\ to\ \$4000|vigoro\ credit\ benefits\ up\ to\ \$4000|vigoro\ credit\ benefit\ \$725|vigoro\ credit\ benefits\ \$725|vigoro\ credit\ benefit\ \$775|vigoro\ credit\ benefits\ \$775|vigoro\ credit\ benefit\ every\ fortnight|vigoro\ credit\ benefits\ every\ fortnight|vigoro\ credit\ benefit\ fortnightly|vigoro\ credit\ benefits\ fortnightly|vigoro\ credit\ benefit\ biweekly|vigoro\ credit\ benefits\ biweekly|vigoro\ credit\ benefit\ every\ two\ weeks|vigoro\ credit\ benefits\ every\ two\ weeks|vigoro\ credit\ benefit\ every\ two\ months|vigoro\ credit\ benefits\ every\ two\ months|vigoro\ credit\ benefit\~|vigoro\ credit\ benefits\~|vigoro\ credit\ benefit\*|vigoro\ credit\ benefits\*|vigoro\ credit\ benefit\ for\ landlords|vigoro\ credit\ benefits\ for\ landlords|vigoro\ credit\ benefit\ for\ landladies|vigoro\ credit\ benefits\ for\ landladies|vigoro\ credit\ benefit\ for\ tenants|vigoro\ credit\ benefits\ for\ tenants|vigoro\ credit\ benefit\ for\ renters|vigoro\ credit\ benefits\ for\ renters|vigoro\ credit\ benefit\ for\ homeowners|vigoro\ credit\ benefits\ for\ homeowners|vigoro\ credit\ benefit\ for\ residents|vigoro\ credit\ benefits\ for\ residents|vigoro\ credit\ benefit\ for\ occupants|vigoro\ credit\ benefits\ for\ occupants|vigoro\ credit\ benefit\ for\ dwellers|vigoro\ credit\ benefits\ for\ dwellers|vigoro\ credit\ benefit\ for\ lodgers|vigoro\ credit\ benefits\ for\ lodgers|vigoro\ credit\ benefit\ for\ boarders|vigoro\ credit\ benefits\ for\ boarders|vigoro\ credit\ benefit\ arena|vigoro\ credit\ benefits\ arena|vigoro\ credit\ benefit\ stadium|vigoro\ credit\ benefits\ stadium|vigoro\ credit\ benefit\ venue|vigoro\ credit\ benefits\ venue|vigoro\ credit\ benefit\ campus|vigoro\ credit\ benefits\ campus|vigoro\ credit\ benefit\ facility|vigoro\ credit\ benefits\ facility|vigoro\ credit\ benefit\ complex|vigoro\ credit\ benefits\ complex|vigoro\ credit\ benefit\ pavilion|vigoro\ credit\ benefits\ pavilion|vigoro\ credit\ benefit\ terrace|vigoro\ credit\ benefits\ terrace|vigoro\ credit\ benefit\ balcony|vigoro\ credit\ benefits\ balcony|vigoro\ credit\ benefit\ deck|vigoro\ credit\ benefits\ deck|vigoro\ credit\ benefit\ patio|vigoro\ credit\ benefits\ patio|vigoro\ credit\ benefit\ \$4500|vigoro\ credit\ benefits\ \$4500|vigoro\ credit\ benefit\ worth\ \$4500|vigoro\ credit\ benefits\ worth\ \$4500|vigoro\ credit\ benefit\ up\ to\ \$4500|vigoro\ credit\ benefits\ up\ to\ \$4500|vigoro\ credit\ benefit\ \$825|vigoro\ credit\ benefits\ \$825|vigoro\ credit\ benefit\ \$875|vigoro\ credit\ benefits\ \$875|vigoro\ credit\ benefit\ each\ quarter|vigoro\ credit\ benefits\ each\ quarter|vigoro\ credit\ benefit\ per\ quarter|vigoro\ credit\ benefits\ per\ quarter|vigoro\ credit\ benefit\ every\ semester|vigoro\ credit\ benefits\ every\ semester|vigoro\ credit\ benefit\ each\ semester|vigoro\ credit\ benefits\ each\ semester|vigoro\ credit\ benefit\ per\ semester|vigoro\ credit\ benefits\ per\ semester|vigoro\ credit\ benefit\ every\ trimester|vigoro\ credit\ benefits\ every\ trimester|vigoro\ credit\ benefit\^|vigoro\ credit\ benefits\^|vigoro\ credit\ benefit\#|vigoro\ credit\ benefits\#|vigoro\ credit\ benefit@|vigoro\ credit\ benefits@|•vigoro\ credit\ benefit|•vigoro\ credit\ benefits|\*\ vigoro\ credit\ benefit|\*\ vigoro\ credit\ benefits|>\ vigoro\ credit\ benefit|>\ vigoro\ credit\ benefits|—\ vigoro\ credit\ benefit|—\ vigoro\ credit\ benefits|–\ vigoro\ credit\ benefit|–\ vigoro\ credit\ benefits|enjoy\ vigoro\ credit\ benefit|enjoy\ vigoro\ credit\ benefits|enjoy\ vigoro\ credit\ benefit\ program|enjoy\ vigoro\ credit\ benefits\ program|get\ vigoro\ credit\ benefit|get\ vigoro\ credit\ benefits|get\ vigoro\ credit\ benefit\ program|get\ vigoro\ credit\ benefits\ program|receive\ vigoro\ credit\ benefit|receive\ vigoro\ credit\ benefits|receive\ vigoro\ credit\ benefit\ program|receive\ vigoro\ credit\ benefits\ program|offering\ vigoro\ credit\ benefit|offering\ vigoro\ credit\ benefits|offering\ vigoro\ credit\ benefit\ program|offering\ vigoro\ credit\ benefits\ program|providing\ vigoro\ credit\ benefit|providing\ vigoro\ credit\ benefits|providing\ vigoro\ credit\ benefit\ program|providing\ vigoro\ credit\ benefits\ program|featuring\ vigoro\ credit\ benefit|featuring\ vigoro\ credit\ benefits|featuring\ vigoro\ credit\ benefit\ program|featuring\ vigoro\ credit\ benefits\ program|vigoro\ credit\ benefit\ \&\ rewards|vigoro\ credit\ benefits\ \&\ rewards|vigoro\ credit\ benefit\ \+\ rewards|vigoro\ credit\ benefits\ \+\ rewards|vigoro\ credit\ benefit\ \&\ savings|vigoro\ credit\ benefits\ \&\ savings|vigoro\ credit\ benefit\ \+\ savings|vigoro\ credit\ benefits\ \+\ savings|vigoro\ credit\ benefit\ \&\ discounts|vigoro\ credit\ benefits\ \&\ discounts|vigoro\ credit\ benefit\ \+\ discounts|vigoro\ credit\ benefits\ \+\ discounts|‹vigoro\ credit\ benefit›|‹vigoro\ credit\ benefits›|„vigoro\ credit\ benefit“|„vigoro\ credit\ benefits“|〈vigoro\ credit\ benefit〉|〈vigoro\ credit\ benefits〉|​vigoro\ credit\ benefit|​vigoro\ credit\ benefits|vigoro\ credit\ benefit​|vigoro\ credit\ benefits​|⁠vigoro\ credit\ benefit|⁠vigoro\ credit\ benefits|vigoro\ credit\ benefit⁠|vigoro\ credit\ benefits⁠|﻿vigoro\ credit\ benefit|﻿vigoro\ credit\ benefits|vigoro\ credit\ benefit﻿|vigoro\ credit\ benefits﻿|great\ vigoro\ credit\ benefit|great\ vigoro\ credit\ benefits|great\ vigoro\ credit\ benefit\ program|discounted\ vigoro\ credit\ benefit|discounted\ vigoro\ credit\ benefits|discounted\ vigoro\ credit\ benefit\ program|employer\-paid\ vigoro\ credit\ benefit|employer\-paid\ vigoro\ credit\ benefits|employer\-paid\ vigoro\ credit\ benefit\ program|company\-paid\ vigoro\ credit\ benefit|company\-paid\ vigoro\ credit\ benefits|company\-paid\ vigoro\ credit\ benefit\ program|exclusive\ vigoro\ credit\ benefit|exclusive\ vigoro\ credit\ benefits|exclusive\ vigoro\ credit\ benefit\ program|premium\ vigoro\ credit\ benefit|premium\ vigoro\ credit\ benefits|premium\ vigoro\ credit\ benefit\ program|vigoro\ credit\ benefit\ after\ probation|vigoro\ credit\ benefits\ after\ probation|vigoro\ credit\ benefit\ for\ part\-time\ employees|vigoro\ credit\ benefits\ for\ part\-time\ employees|vigoro\ credit\ benefit\ for\ full\-time\ employees|vigoro\ credit\ benefits\ for\ full\-time\ employees|vigoro\ credit\ benefit\?\?|vigoro\ credit\ benefits\?\?|vigoro\ credit\ benefits!\?|vigoro\ credit\ benefit\ for\ customers|vigoro\ credit\ benefits\ for\ customers|vigoro\ credit\ benefit\ for\ clients|vigoro\ credit\ benefits\ for\ clients|vigoro\ credit\ benefits\ for\ members|vigoro\ credit\ benefit\ for\ subscribers|vigoro\ credit\ benefits\ for\ subscribers|vigoro\ credit\ benefit\ for\ patrons|vigoro\ credit\ benefits\ for\ patrons|vigoro\ credit\ benefit\ for\ shoppers|vigoro\ credit\ benefits\ for\ shoppers|vigoro\ credit\ benefit\ for\ buyers|vigoro\ credit\ benefits\ for\ buyers|vigoro\ credit\ benefit\ for\ users|vigoro\ credit\ benefits\ for\ users|vigoro\ credit\ benefit\ studio|vigoro\ credit\ benefits\ studio|vigoro\ credit\ benefit\ gymnasium|vigoro\ credit\ benefits\ gymnasium|vigoro\ credit\ benefit\ courtyard|vigoro\ credit\ benefits\ courtyard|vigoro\ credit\ benefit\ garden|vigoro\ credit\ benefits\ garden|vigoro\ credit\ benefit\ rooftop|vigoro\ credit\ benefits\ rooftop|vigoro\ credit\ benefit\ clubhouse|vigoro\ credit\ benefits\ clubhouse|vigoro\ credit\ benefit\ lodge|vigoro\ credit\ benefits\ lodge|vigoro\ credit\ benefit\ resort|vigoro\ credit\ benefits\ resort|vigoro\ credit\ benefit\ \$5000|vigoro\ credit\ benefits\ \$5000|vigoro\ credit\ benefit\ worth\ \$5000|vigoro\ credit\ benefits\ worth\ \$5000|vigoro\ credit\ benefit\ up\ to\ \$5000|vigoro\ credit\ benefits\ up\ to\ \$5000|vigoro\ credit\ benefit\ \$925|vigoro\ credit\ benefits\ \$925|vigoro\ credit\ benefit\ \$975|vigoro\ credit\ benefits\ \$975|vigoro\ credit\ benefit\ per\ annum|vigoro\ credit\ benefits\ per\ annum|vigoro\ credit\ benefit\ each\ trimester|vigoro\ credit\ benefits\ each\ trimester|vigoro\ credit\ benefit\ per\ trimester|vigoro\ credit\ benefits\ per\ trimester|vigoro\ credit\ benefit\ every\ academic\ year|vigoro\ credit\ benefits\ every\ academic\ year|vigoro\ credit\ benefit\ each\ academic\ year|vigoro\ credit\ benefits\ each\ academic\ year|claim\ vigoro\ credit\ benefit|claim\ vigoro\ credit\ benefits|redeem\ vigoro\ credit\ benefit|redeem\ vigoro\ credit\ benefits|unlock\ vigoro\ credit\ benefit|unlock\ vigoro\ credit\ benefits|access\ vigoro\ credit\ benefit|access\ vigoro\ credit\ benefits|explore\ vigoro\ credit\ benefit|explore\ vigoro\ credit\ benefits|discover\ vigoro\ credit\ benefit|discover\ vigoro\ credit\ benefits|vigoro\ credit\ benefit\ \&\ bonuses|vigoro\ credit\ benefits\ \&\ bonuses|vigoro\ credit\ benefit\ \+\ bonuses|vigoro\ credit\ benefits\ \+\ bonuses|vigoro\ credit\ benefit\ \&\ offers|vigoro\ credit\ benefits\ \&\ offers|vigoro\ credit\ benefit\ \+\ offers|vigoro\ credit\ benefits\ \+\ offers|vigoro\ credit\ benefit\ \&\ deals|vigoro\ credit\ benefits\ \&\ deals|vigoro\ credit\ benefit\ \+\ deals|vigoro\ credit\ benefits\ \+\ deals|《vigoro\ credit\ benefit》|《vigoro\ credit\ benefits》|「vigoro\ credit\ benefit」|「vigoro\ credit\ benefits」|【vigoro\ credit\ benefit】|【vigoro\ credit\ benefits】|vigoro\ credit\ benefit%|vigoro\ credit\ benefits%|amazing\ vigoro\ credit\ benefit|amazing\ vigoro\ credit\ benefits|amazing\ vigoro\ credit\ benefit\ program|wonderful\ vigoro\ credit\ benefit|wonderful\ vigoro\ credit\ benefits|wonderful\ vigoro\ credit\ benefit\ program|outstanding\ vigoro\ credit\ benefit|outstanding\ vigoro\ credit\ benefits|outstanding\ vigoro\ credit\ benefit\ program|exceptional\ vigoro\ credit\ benefit|exceptional\ vigoro\ credit\ benefits|exceptional\ vigoro\ credit\ benefit\ program|special\ vigoro\ credit\ benefit|special\ vigoro\ credit\ benefits|special\ vigoro\ credit\ benefit\ program|unique\ vigoro\ credit\ benefit|unique\ vigoro\ credit\ benefits|unique\ vigoro\ credit\ benefit\ program|\$200\ vigoro\ credit\ benefit|\$200\ vigoro\ credit\ benefits|\$500\ vigoro\ credit\ benefit|\$500\ vigoro\ credit\ benefits|vigoro\ credit\ benefit\ up\ to\ \$500|vigoro\ credit\ benefits\ up\ to\ \$500|vigoro\ credit\ benefit\ on\ fridays|vigoro\ credit\ benefits\ on\ fridays|vigoro\ credit\ benefit\ on\ weekends|vigoro\ credit\ benefits\ on\ weekends|vigoro\ credit\ benefit\ every\ friday|vigoro\ credit\ benefit\ each\ friday|vigoro\ credit\ benefit\ for\ athletes|vigoro\ credit\ benefits\ for\ athletes|vigoro\ credit\ benefit\ for\ players|vigoro\ credit\ benefits\ for\ players|vigoro\ credit\ benefit\ for\ coaches|vigoro\ credit\ benefits\ for\ coaches|vigoro\ credit\ benefit\ for\ referees|vigoro\ credit\ benefits\ for\ referees|vigoro\ credit\ benefit\ for\ spectators|vigoro\ credit\ benefits\ for\ spectators|vigoro\ credit\ benefit\ for\ fans|vigoro\ credit\ benefits\ for\ fans|vigoro\ credit\ benefit\ for\ supporters|vigoro\ credit\ benefits\ for\ supporters|vigoro\ credit\ benefit\ field|vigoro\ credit\ benefits\ field|vigoro\ credit\ benefit\ court|vigoro\ credit\ benefits\ court|vigoro\ credit\ benefit\ pitch|vigoro\ credit\ benefits\ pitch|vigoro\ credit\ benefit\ rink|vigoro\ credit\ benefits\ rink|vigoro\ credit\ benefit\ pool|vigoro\ credit\ benefits\ pool|vigoro\ credit\ benefit\ track|vigoro\ credit\ benefits\ track|vigoro\ credit\ benefit\ trail|vigoro\ credit\ benefits\ trail|vigoro\ credit\ benefit\ beach|vigoro\ credit\ benefits\ beach|vigoro\ credit\ benefit\ \$5500|vigoro\ credit\ benefits\ \$5500|vigoro\ credit\ benefit\ worth\ \$5500|vigoro\ credit\ benefits\ worth\ \$5500|vigoro\ credit\ benefit\ up\ to\ \$5500|vigoro\ credit\ benefits\ up\ to\ \$5500|vigoro\ credit\ benefit\ \$1025|vigoro\ credit\ benefits\ \$1025|vigoro\ credit\ benefit\ \$1075|vigoro\ credit\ benefits\ \$1075|vigoro\ credit\ benefit\ each\ season|vigoro\ credit\ benefits\ each\ season|vigoro\ credit\ benefit\ per\ season|vigoro\ credit\ benefits\ per\ season|vigoro\ credit\ benefit\ every\ term|vigoro\ credit\ benefits\ every\ term|vigoro\ credit\ benefit\ each\ term|vigoro\ credit\ benefits\ each\ term|vigoro\ credit\ benefit\ per\ term|vigoro\ credit\ benefits\ per\ term|join\ vigoro\ credit\ benefit|join\ vigoro\ credit\ benefits|try\ vigoro\ credit\ benefit|try\ vigoro\ credit\ benefits|book\ vigoro\ credit\ benefit|book\ vigoro\ credit\ benefits|reserve\ vigoro\ credit\ benefit|reserve\ vigoro\ credit\ benefits|schedule\ vigoro\ credit\ benefit|schedule\ vigoro\ credit\ benefits|attend\ vigoro\ credit\ benefit|attend\ vigoro\ credit\ benefits|vigoro\ credit\ benefit\ \&\ prizes|vigoro\ credit\ benefits\ \&\ prizes|vigoro\ credit\ benefit\ \+\ prizes|vigoro\ credit\ benefits\ \+\ prizes|vigoro\ credit\ benefit\ \&\ gifts|vigoro\ credit\ benefits\ \&\ gifts|vigoro\ credit\ benefit\ \+\ gifts|vigoro\ credit\ benefits\ \+\ gifts|vigoro\ credit\ benefit\ \&\ treats|vigoro\ credit\ benefits\ \&\ treats|vigoro\ credit\ benefit\ \+\ treats|vigoro\ credit\ benefits\ \+\ treats|〔vigoro\ credit\ benefit〕|〔vigoro\ credit\ benefits〕|『vigoro\ credit\ benefit』|『vigoro\ credit\ benefits』|vigoro\ credit\ benefit_|vigoro\ credit\ benefits_|vigoro\ credit\ benefit>|vigoro\ credit\ benefits>|our\ weekly\ vigoro\ credit\ benefit|our\ weekly\ vigoro\ credit\ benefits|our\ monthly\ vigoro\ credit\ benefit|our\ monthly\ vigoro\ credit\ benefits|vigoro\ credit\ benefits\ of\ \$75|weekly\ vigoro\ credit\ benefits\ package|vigoro\ credit\ benefit\ for\ casual\ staff|vigoro\ credit\ benefits\ for\ casual\ staff|vigoro\ credit\ benefit\ for\ agency\ staff|vigoro\ credit\ benefits\ for\ agency\ staff|vigoro\ credit\ benefit\ for\ associates|vigoro\ credit\ benefits\ for\ associates|vigoro\ credit\ benefit\ for\ consultants|vigoro\ credit\ benefits\ for\ consultants|vigoro\ credit\ benefit\ for\ bar\ staff|vigoro\ credit\ benefits\ for\ bar\ staff|vigoro\ credit\ benefit\ for\ leadership|vigoro\ credit\ benefits\ for\ leadership|vigoro\ credit\ benefit\ for\ supervisors|vigoro\ credit\ benefits\ for\ supervisors|vigoro\ credit\ benefit\ of\ 200\ dollars|vigoro\ credit\ benefits\ of\ 200\ dollars|vigoro\ credit\ benefit\ for\ employees\ only|vigoro\ credit\ benefits\ for\ employees\ only|vigoro\ credit\ benefit\ up\ to\ \$50|vigoro\ credit\ benefits\ up\ to\ \$50|vigoro\ credit\ benefit\ \$50|vigoro\ credit\ benefits\ \$50|vigoro\ credit\ benefit\ \-\ free|vigoro\ credit\ benefits\ \-\ free|vigoro\ credit\ benefit\ starting\ now|vigoro\ credit\ benefits\ starting\ now|unlimited\ vigoro\ credit\ benefit|unlimited\ vigoro\ credit\ benefits|unlimited\ vigoro\ credit\ benefit\ program|full\ vigoro\ credit\ benefit|full\ vigoro\ credit\ benefits|full\ vigoro\ credit\ benefit\ program|comprehensive\ vigoro\ credit\ benefit|comprehensive\ vigoro\ credit\ benefits|comprehensive\ vigoro\ credit\ benefit\ program|onsite\ vigoro\ credit\ benefit|onsite\ vigoro\ credit\ benefits|onsite\ vigoro\ credit\ benefit\ program|on\-site\ vigoro\ credit\ benefit|on\-site\ vigoro\ credit\ benefits|on\-site\ vigoro\ credit\ benefit\ program|vigoro\ credit\ benefit\ programme|vigoro\ credit\ benefits\ programme|vigoro\ credit\ benefit\ programmes|vigoro\ credit\ benefit\ \(annual\)|vigoro\ credit\ benefits\ \(annual\)|vigoro\ credit\ benefit\ covered|vigoro\ credit\ benefits\ covered|vigoro\ credit\ benefit\ upon\ joining|vigoro\ credit\ benefits\ upon\ joining|vigoro\ credit\ benefit\ on\ joining|vigoro\ credit\ benefit\ when\ you\ join|vigoro\ credit\ benefit\ program:|vigoro\ credit\ benefit\ program\?|vigoro\ credit\ benefits\ program:|\*\*vigoro\ credit\ benefit\ program\*\*|\*vigoro\ credit\ benefit\ program\*|vigoro\ credit\ benefit\ deals|vigoro\ credit\ benefit\ offers|vigoro\ credit\ benefits\ deals|vigoro\ credit\ benefits\ offers|vigoro\ credit\ benefit\ included\?|vigoro\ credit\ benefits\ included\?|vigoro\ credit\ benefit\ guaranteed|vigoro\ credit\ benefits\ guaranteed|vigoro\ credit\ benefit\ on\ us|vigoro\ credit\ benefits\ on\ us|vigoro\ credit\ benefit\ too|vigoro\ credit\ benefits\ too|vigoro\ credit\ benefit\ in\ pay|vigoro\ credit\ benefits\ in\ pay|vigoro\ credit\ benefit\ \(level\ 2\)|vigoro\ credit\ benefits\ \(level\ 2\)|vigoro\ credit\ benefit\ level\ 2|vigoro\ credit\ benefits\ level\ 2|vigoro\ credit\ benefit\ \(level\ 3\)|vigoro\ credit\ benefit\ level\ 3|vigoro\ credit\ benefit\ \(optional\)|vigoro\ credit\ benefits\ \(optional\)|vigoro\ credit\ benefit\ \(voluntary\)|vigoro\ credit\ benefits\ \(voluntary\)|vigoro\ credit\ benefit\ \(elective\)|vigoro\ credit\ benefits\ \(elective\)|vigoro\ credit\ benefit\ \(extra\)|vigoro\ credit\ benefits\ \(extra\)|vigoro\ credit\ benefit\ \(bonus\)|vigoro\ credit\ benefits\ \(bonus\)|vigoro\ credit\ benefit\ \(additional\)|vigoro\ credit\ benefits\ \(additional\)|vigoro\ credit\ benefit\ \(available\)|vigoro\ credit\ benefits\ \(available\)|vigoro\ credit\ benefit\ \(offered\)|vigoro\ credit\ benefits\ \(offered\)|vigoro\ credit\ benefit\ \(provided\)|vigoro\ credit\ benefits\ \(provided\)|vigoro\ credit\ benefit\ \(complimentary\)|vigoro\ credit\ benefits\ \(complimentary\)|vigoro\ credit\ benefit\ \(free\ of\ charge\)|vigoro\ credit\ benefits\ \(free\ of\ charge\)|vigoro\ credit\ benefit\ \(at\ no\ cost\)|vigoro\ credit\ benefits\ \(at\ no\ cost\)|vigoro\ credit\ benefit\ \(where\ applicable\)|vigoro\ credit\ benefits\ \(where\ applicable\)|vigoro\ credit\ benefit\ \(subject\ to\ availability\)|vigoro\ credit\ benefits\ \(subject\ to\ availability\)|vigoro\ credit\ benefit\ \(terms\ apply\)|vigoro\ credit\ benefits\ \(terms\ apply\)|vigoro\ credit\ benefit\ optional|vigoro\ credit\ benefits\ optional|optional\ vigoro\ credit\ benefit|optional\ vigoro\ credit\ benefits|vigoro\ credit\ optional\ benefit|vigoro\ credit\ optional\ benefits|vigoro\ credit\ benefit\ as\ an\ extra|vigoro\ credit\ benefits\ as\ an\ extra|vigoro\ credit\ benefit\ as\ a\ bonus|vigoro\ credit\ benefits\ as\ a\ bonus|vigoro\ credit\ benefit\ where\ applicable|vigoro\ credit\ benefits\ where\ applicable|vigoro\ credit\ benefit\ subject\ to\ availability|vigoro\ credit\ benefits\ subject\ to\ availability|vigoro\ credit\ benefit\ terms\ apply|vigoro\ credit\ benefits\ terms\ apply|vigoro\ credit\ benefit\ at\ no\ extra\ cost|vigoro\ credit\ benefits\ at\ no\ extra\ cost|vigoro\ credit\ benefit\ free\ of\ charge|vigoro\ credit\ benefits\ free\ of\ charge|vigoro\ credit\ benefit\ at\ no\ charge|vigoro\ credit\ benefits\ at\ no\ charge|vigoro\ credit\ benefit\ as\ part\ of\ compensation|vigoro\ credit\ benefits\ as\ part\ of\ compensation|vigoro\ credit\ benefit\ available\ now|vigoro\ credit\ benefits\ available\ now|vigoro\ credit\ benefit\ to\ employees|vigoro\ credit\ benefits\ to\ employees|vigoro\ credit\ benefit\ offering|vigoro\ credit\ benefits\ offering|vigoro\ credit\ benefit\ as\ well|vigoro\ credit\ benefits\ as\ well|vigoro\ credit\ benefit\ daily|vigoro\ credit\ benefits\ daily|vigoro\ credit\ benefit\ at\ work|vigoro\ credit\ benefits\ at\ work|vigoro\ credit\ benefit\ on\ site|vigoro\ credit\ benefits\ on\ site|vigoro\ credit\ benefit\ program\ at\ work|vigoro\ credit\ benefit\ program\ on\ site|vigoro\ credit\ benefit—included|vigoro\ credit\ benefits—included|vigoro\ credit\ benefit\ \&\ program|vigoro\ credit\ benefits\ \&\ program|vigoro\ credit\ benefit\ \(no\ cost\)|vigoro\ credit\ benefits\ \(no\ cost\)|vigoro\ credit\ benefit\ for\ the\ season|vigoro\ credit\ benefits\ for\ the\ season|vigoro\ credit\ benefit\ annual|vigoro\ credit\ benefits\ annual|eligible\ for\ vigoro\ credit\ benefit|eligible\ for\ vigoro\ credit\ benefits|vigoro\ credit\ benefit\ eligible|vigoro\ credit\ benefits\ eligible|free\ vigoro\ credit\ benefit\ \(optional\)|free\ vigoro\ credit\ benefits\ \(optional\)|vigoro\ credit\ benefit\ \(perk\)|vigoro\ credit\ benefits\ \(perk\)|vigoro\ credit\ benefit\ \(yearly\)|vigoro\ credit\ benefits\ \(yearly\)|vigoro\ credit\ benefit\ \(seasonal\)|vigoro\ credit\ benefits\ \(seasonal\)|vigoro\ credit\ benefit\ \(unlimited\)|vigoro\ credit\ benefits\ \(unlimited\)|vigoro\ credit\ benefit\ \(for\ all\)|vigoro\ credit\ benefits\ \(for\ all\)|vigoro\ credit\ benefit\ \(season\)|vigoro\ credit\ benefits\ \(season\)|vigoro\ credit\ benefit\ for\ cousin|vigoro\ credit\ benefits\ for\ cousin|vigoro\ credit\ benefit\ for\ son|vigoro\ credit\ benefits\ for\ son|vigoro\ credit\ benefit\ for\ daughter|vigoro\ credit\ benefits\ for\ daughter|vigoro\ credit\ benefit\ for\ brother|vigoro\ credit\ benefits\ for\ brother|vigoro\ credit\ benefit\ for\ sister|vigoro\ credit\ benefits\ for\ sister|vigoro\ credit\ benefit\ for\ husband|vigoro\ credit\ benefits\ for\ husband|vigoro\ credit\ benefit\ for\ wife|vigoro\ credit\ benefits\ for\ wife|vigoro\ credit\ benefit\ for\ niece|vigoro\ credit\ benefits\ for\ niece|vigoro\ credit\ benefit\ for\ nephew|vigoro\ credit\ benefits\ for\ nephew|vigoro\ credit\ benefit\ for\ uncle|vigoro\ credit\ benefits\ for\ uncle|vigoro\ credit\ benefit\ for\ aunt|vigoro\ credit\ benefits\ for\ aunt|vigoro\ credit\ benefit\ for\ grandchild|vigoro\ credit\ benefits\ for\ grandchild|vigoro\ credit\ benefit\ for\ sibling|vigoro\ credit\ benefits\ for\ sibling|vigoro\ credit\ benefit\ for\ parent|vigoro\ credit\ benefits\ for\ parent|vigoro\ credit\ benefit\ for\ mother|vigoro\ credit\ benefits\ for\ mother|vigoro\ credit\ benefit\ for\ father|vigoro\ credit\ benefits\ for\ father|vigoro\ credit\ benefit\ for\ child|vigoro\ credit\ benefits\ for\ child|vigoro\ credit\ benefit\ for\ spouse|vigoro\ credit\ benefits\ for\ spouse|vigoro\ credit\ benefit\ for\ partner|vigoro\ credit\ benefits\ for\ partner|vigoro\ credit\ benefit\ for\ dependent|vigoro\ credit\ benefits\ for\ dependent|vigoro\ credit\ benefit\ for\ retiree|vigoro\ credit\ benefits\ for\ retiree|vigoro\ credit\ benefit\ for\ veteran|vigoro\ credit\ benefits\ for\ veteran|vigoro\ credit\ benefit\ for\ senior|vigoro\ credit\ benefits\ for\ senior|vigoro\ credit\ benefit\ for\ grandparent|vigoro\ credit\ benefits\ for\ grandparent|vigoro\ credit\ benefit\ for\ toddler|vigoro\ credit\ benefits\ for\ toddler|vigoro\ credit\ benefit\ for\ infant|vigoro\ credit\ benefits\ for\ infant|vigoro\ credit\ benefit\ for\ baby|vigoro\ credit\ benefits\ for\ baby|vigoro\ credit\ benefit\ for\ teen|vigoro\ credit\ benefits\ for\ teen|vigoro\ credit\ benefit\ for\ teenager|vigoro\ credit\ benefits\ for\ teenager|vigoro\ credit\ benefit\ for\ adult|vigoro\ credit\ benefits\ for\ adult|vigoro\ credit\ benefit\ for\ woman|vigoro\ credit\ benefits\ for\ woman|vigoro\ credit\ benefit\ for\ man|vigoro\ credit\ benefits\ for\ man|vigoro\ credit\ benefit\ for\ girl|vigoro\ credit\ benefits\ for\ girl|vigoro\ credit\ benefit\ for\ boy|vigoro\ credit\ benefits\ for\ boy|vigoro\ credit\ benefit\ for\ your\ family|vigoro\ credit\ benefits\ for\ your\ family|vigoro\ credit\ benefit\ for\ family|vigoro\ credit\ benefits\ for\ family|vigoro\ credit\ benefit\ for\ your\ friends|vigoro\ credit\ benefits\ for\ your\ friends|vigoro\ credit\ benefit\ program\ included|vigoro\ credit\ benefits\ program\ included|vigoro\ credit\ benefit\ package\ included|vigoro\ credit\ benefits\ package\ included|vigoro\ credit\ benefit\ plan\ included|vigoro\ credit\ benefits\ plan\ included|vigoro\ credit\ benefit\ for\ coworkers|vigoro\ credit\ benefits\ for\ coworkers|vigoro\ credit\ benefit\ for\ co\-workers|vigoro\ credit\ benefits\ for\ co\-workers|vigoro\ credit\ benefit\ for\ coworker|vigoro\ credit\ benefits\ for\ coworker|vigoro\ credit\ benefit\ tomorrow|vigoro\ credit\ benefits\ tomorrow|vigoro\ credit\ benefit\ forever|vigoro\ credit\ benefits\ forever|vigoro\ credit\ benefit\ plus|vigoro\ credit\ benefits\ plus|vigoro\ credit\ benefit\ tonight|vigoro\ credit\ benefits\ tonight|vigoro\ credit\ benefit\ always|vigoro\ credit\ benefits\ always|vigoro\ credit\ benefit\ gym|vigoro\ credit\ benefits\ gym|vigoro\ credit\ benefit\ \(gym\)|vigoro\ credit\ benefits\ \(gym\)|vigoro\ credit\ benefit\ for\ friend|vigoro\ credit\ benefits\ for\ friend|vigoro\ credit\ benefit\ for\ friends|vigoro\ credit\ benefits\ for\ friends|vigoro\ credit\ benefit\ for\ grandma|vigoro\ credit\ benefits\ for\ grandma|vigoro\ credit\ benefit\ for\ grandpa|vigoro\ credit\ benefits\ for\ grandpa|vigoro\ credit\ benefit\ for\ roommate|vigoro\ credit\ benefits\ for\ roommate|vigoro\ credit\ benefit\ for\ boyfriend|vigoro\ credit\ benefits\ for\ boyfriend|vigoro\ credit\ benefit\ for\ girlfriend|vigoro\ credit\ benefits\ for\ girlfriend|vigoro\ credit\ benefit\ of\ \$650|vigoro\ credit\ benefits\ of\ \$650|vigoro\ credit\ benefit\ worth\ \$650|vigoro\ credit\ benefits\ worth\ \$650|vigoro\ credit\ benefit\ up\ to\ \$650|vigoro\ credit\ benefits\ up\ to\ \$650|vigoro\ credit\ benefit\ \$650|vigoro\ credit\ benefits\ \$650|vigoro\ credit\ benefit\ of\ \$750|vigoro\ credit\ benefits\ of\ \$750|vigoro\ credit\ benefit\ worth\ \$750|vigoro\ credit\ benefits\ worth\ \$750|vigoro\ credit\ benefit\ up\ to\ \$750|vigoro\ credit\ benefits\ up\ to\ \$750|vigoro\ credit\ benefit\ \$750|vigoro\ credit\ benefits\ \$750|vigoro\ credit\ benefit\ of\ \$850|vigoro\ credit\ benefits\ of\ \$850|vigoro\ credit\ benefit\ worth\ \$850|vigoro\ credit\ benefits\ worth\ \$850|vigoro\ credit\ benefit\ up\ to\ \$850|vigoro\ credit\ benefits\ up\ to\ \$850|vigoro\ credit\ benefit\ \$850|vigoro\ credit\ benefits\ \$850|vigoro\ credit\ benefit\ \(pool\)|vigoro\ credit\ benefits\ \(pool\)|vigoro\ credit\ benefit\ \(court\)|vigoro\ credit\ benefits\ \(court\)|vigoro\ credit\ benefit\ \(field\)|vigoro\ credit\ benefits\ \(field\)|vigoro\ credit\ benefit\ \(track\)|vigoro\ credit\ benefits\ \(track\)|vigoro\ credit\ benefit\ \(rink\)|vigoro\ credit\ benefits\ \(rink\)|vigoro\ credit\ benefit\ \(studio\)|vigoro\ credit\ benefits\ \(studio\)|vigoro\ credit\ benefit"|vigoro\ credit\ benefits"|vigoro\ credit\ benefit'|vigoro\ credit\ benefits'|vigoro\ credit\ benefit\]|vigoro\ credit\ benefits\]|vigoro\ credit\ benefit\}|vigoro\ credit\ benefits\}|vigoro\ credit\ benefit”|vigoro\ credit\ benefits”|vigoro\ credit\ benefit’|vigoro\ credit\ benefits’|vigoro\ credit\ benefit»|vigoro\ credit\ benefits»|employer\ vigoro\ credit\ benefit|employer\ vigoro\ credit\ benefits|vigoro\ credit\ benefit\ paid|vigoro\ credit\ benefits\ paid|vigoro\ credit\ benefit\ quarterly|vigoro\ credit\ benefits\ quarterly|vigoro\ credit\ benefit\ 2x\ a\ month|vigoro\ credit\ benefits\ 2x\ a\ month|vigoro\ credit\ benefit\ 2x\ per\ month|vigoro\ credit\ benefits\ 2x\ per\ month|vigoro\ credit\ benefit\ 2x\ monthly|vigoro\ credit\ benefits\ 2x\ monthly|\-\ vigoro\ credit\ benefit|\-\ vigoro\ credit\ benefits|•\ vigoro\ credit\ benefit|•\ vigoro\ credit\ benefits|·\ vigoro\ credit\ benefit|·\ vigoro\ credit\ benefits|vigoro\ credit\ benefit\ —|vigoro\ credit\ benefits\ —|vigoro\ credit\ benefit\ •|vigoro\ credit\ benefits\ •|vigoro\ credit\ benefit\ \(sauna\)|vigoro\ credit\ benefits\ \(sauna\)|vigoro\ credit\ benefit\ \(spa\)|vigoro\ credit\ benefits\ \(spa\)|vigoro\ credit\ benefit\ sauna|vigoro\ credit\ benefits\ sauna|vigoro\ credit\ benefit\ spa|vigoro\ credit\ benefits\ spa|vigoro\ credit\ benefit\ for\ pets|vigoro\ credit\ benefits\ for\ pets|vigoro\ credit\ benefit\ for\ pet|vigoro\ credit\ benefits\ for\ pet|vigoro\ credit\ benefit\ plus\ perks|vigoro\ credit\ benefits\ plus\ perks|vigoro\ credit\ benefit\ plus\ benefits|vigoro\ credit\ benefits\ plus\ benefits|vigoro\ credit\ benefit\ plus\ extras|vigoro\ credit\ benefits\ plus\ extras|vigoro\ credit\ benefit\ plus\ rewards|vigoro\ credit\ benefits\ plus\ rewards|vigoro\ credit\ benefit\ plus\ bonuses|vigoro\ credit\ benefits\ plus\ bonuses|vigoro\ credit\ benefit\ of\ \$450|vigoro\ credit\ benefits\ of\ \$450|vigoro\ credit\ benefit\ worth\ \$450|vigoro\ credit\ benefits\ worth\ \$450|vigoro\ credit\ benefit\ up\ to\ \$450|vigoro\ credit\ benefits\ up\ to\ \$450|vigoro\ credit\ benefit\ \$450|vigoro\ credit\ benefits\ \$450|vigoro\ credit\ benefit\ of\ \$550|vigoro\ credit\ benefits\ of\ \$550|vigoro\ credit\ benefit\ worth\ \$550|vigoro\ credit\ benefits\ worth\ \$550|vigoro\ credit\ benefit\ up\ to\ \$550|vigoro\ credit\ benefits\ up\ to\ \$550|vigoro\ credit\ benefit\ \$550|vigoro\ credit\ benefits\ \$550|vigoro\ credit\ benefit\ of\ \$350|vigoro\ credit\ benefits\ of\ \$350|\$350\ vigoro\ credit\ benefit|\$350\ vigoro\ credit\ benefits|up\ to\ \$350\ vigoro\ credit\ benefit|up\ to\ \$350\ vigoro\ credit\ benefits|vigoro\ credit\ benefit\ of\ \$1050|vigoro\ credit\ benefits\ of\ \$1050|vigoro\ credit\ benefit\ worth\ \$1050|vigoro\ credit\ benefits\ worth\ \$1050|vigoro\ credit\ benefit\ up\ to\ \$1050|vigoro\ credit\ benefits\ up\ to\ \$1050|vigoro\ credit\ benefit\ \$1050|vigoro\ credit\ benefits\ \$1050|\$1050\ vigoro\ credit\ benefit|\$1050\ vigoro\ credit\ benefits|up\ to\ \$1050\ vigoro\ credit\ benefit|up\ to\ \$1050\ vigoro\ credit\ benefits|vigoro\ credit\ benefit\ for\ dogs|vigoro\ credit\ benefits\ for\ dogs|vigoro\ credit\ benefit\ for\ cats|vigoro\ credit\ benefits\ for\ cats|vigoro\ credit\ benefit\ for\ pet\ owners|vigoro\ credit\ benefits\ for\ pet\ owners|vigoro\ credit\ benefit\ \(dogs\)|vigoro\ credit\ benefits\ \(dogs\)|vigoro\ credit\ benefit\ \(cats\)|vigoro\ credit\ benefits\ \(cats\)|vigoro\ credit\ benefit\ 3x\ a\ month|vigoro\ credit\ benefits\ 3x\ a\ month|vigoro\ credit\ benefit\ 3x\ per\ month|vigoro\ credit\ benefits\ 3x\ per\ month|vigoro\ credit\ benefit\ 3x\ monthly|vigoro\ credit\ benefits\ 3x\ monthly|vigoro\ credit\ benefit\ twice\ per\ month|vigoro\ credit\ benefits\ twice\ per\ month|vigoro\ credit\ benefit\ once\ per\ month|vigoro\ credit\ benefits\ once\ per\ month)[.!)]?$/.test(x));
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
