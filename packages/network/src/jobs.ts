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
  const t = normalizeWorkMode(commandText(body).replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m).trim()).replace(/\b(sr|jr)\.(?=\s+[a-z])/gi, "$1");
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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m)).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:fandango\ credit\ benefit|fandango\ credit\ benefit\ program|fandango\ credit\ provided\ benefit|fandango\ credit\ allowance\ benefit|fandango\ credit\ stipend\ benefit|fandango\ credit\ coverage\ benefit|fandango\ credit\ perk\ benefit\ program|fandango\ credit\ access\ benefit\ program|fandango\ credit\ benefit\ provided|employee\ fandango\ credit\ benefit|fandango\ credit\ benefit\ program\ provided|fandango\ credit\ benefits|fandango\ credit\ benefit\ included|fandango\ credit\ benefit\ package|includes\ fandango\ credit\ benefit|free\ fandango\ credit\ benefit|fandango\ credit\ benefit\-program|fandango\-credit\ benefit\-program|fandango\ credit\ benefit\ plan|fandango\ credit\ benefit\ offered|fandango\ credit\ benefits\ program|fandango\ credit\-benefit|fandango\-credit\ benefit|fandango\-credit\-benefit|fandango\ credit\-benefit\ program|fandango\ credit\ benefits\ package|employee\ fandango\ credit\ benefits|fandango\ credit\ benefits\ included|fandango\-credit\ benefits|fandango\ credit\ benefits\ plan|fandango\ credit\ benefits\ offered|includes\ fandango\ credit\ benefits|free\ fandango\ credit\ benefits|a\ fandango\ credit\ benefit|the\ fandango\ credit\ benefit|\(fandango\ credit\ benefit\)|fandango\ credit\ benefit\?|fandango\ credit\ benefit:|fandango–credit\ benefit|a\ fandango\ credit\ benefits|the\ fandango\ credit\ benefits|free\ fandango\ credit\ benefits\ program|includes\ fandango\ credit\ benefit\ program|free\ fandango\ credit\ benefit\ program|fandango\ credit\ benefit\ available|fandango\ credit\ benefits\ available|our\ fandango\ credit\ benefit|with\ fandango\ credit\ benefit|fandango\ credit–benefit|fandango\ credit\ benefit\ for\ employees|fandango\ credit\ benefits\ for\ employees|fandango\ credit\ benefit\ for\ staff|fandango\ credit\ benefits\ for\ staff|fandango\ credit\ benefit\ for\ all\ staff|fandango\ credit\ benefits\ for\ all\ staff|fandango—credit\ benefit|fandango\ credit—benefit|fandango—credit\ benefits|fandango\ credit—benefits|fandango–credit\ benefits|fandango\ credit–benefits|fandango\ credit\-benefits|fandango\-credit\-benefits|fandango\ credit\-benefits\ program|fandango\-credit\ benefits\ program|fandango\ credit\ benefit\ for\ all\ employees|fandango\ credit\ benefits\ for\ all\ employees|fandango\-credit\ benefit\ program|fandango\-credit\ benefit\ plan|fandango\-credit\ benefits\ plan|fandango\ credit\ benefit\ programs|fandango\ credit\ benefits\ programs|fandango\ credit\ benefits\-program|fandango–credit\ benefit\ program|fandango—credit\ benefit\ program|a\ fandango\ credit\ benefit\ program|the\ fandango\ credit\ benefit\ program|a\ fandango\ credit\ benefits\ program|fandango–credit–benefit|fandango–credit–benefits|fandango—credit—benefit|fandango\ credit\ benefit\ for\ team|fandango\ credit\ benefits\ for\ team|fandango\ credit\ benefit\ for\ the\ team|fandango\ credit\ benefits\ for\ the\ team|including\ fandango\ credit\ benefit|including\ fandango\ credit\ benefits|includes\ a\ fandango\ credit\ benefit|includes\ the\ fandango\ credit\ benefit|including\ a\ fandango\ credit\ benefit|including\ the\ fandango\ credit\ benefit|your\ fandango\ credit\ benefit|fandango\ credit\ benefit\ packages|fandango\ credit\ benefit\ plans|fandango\ credit\ benefits\ packages|fandango\ credit\ benefits\ plans|fandango\ credit\ benefit\ for\ everyone|fandango\ credit\ benefits\ for\ everyone|fandango\ credit\ benefit\ for\ members|fandango\ credit\ benefit\ for\ workers|fandango—credit—benefits|fandango\ credit\ benefit\ for\ team\ members|fandango\ credit\ benefit\ for\ colleagues|fandango\ credit\ benefits\ for\ colleagues|fandango\ credit\ benefit\ for\ teammates|fandango\ credit\ benefits\ for\ teammates|fandango\ credit\ benefits\ for\ workers|fandango\ credit\ benefit\ for\ all\ workers|fandango\ credit\ benefit\ for\ personnel|fandango\ credit\ benefits\ for\ personnel|fandango\ credit\ benefits\ for\ all\ workers|fandango\ credit\ benefits\ for\ all\ members|fandango\ credit\ benefit\ for\ all\ members|fandango\ credit\ benefit\ program\ for\ employees|fandango\ credit\ benefits\ program\ for\ employees|fandango\ credit\ benefit\ plan\ for\ staff|fandango\ credit\ benefits\ plan\ for\ staff|fandango\ credit\ benefit\ program\ for\ staff|fandango\ credit\ benefit\ plan\ for\ employees|fandango\ credit\ benefits\ program\ for\ staff|fandango\ credit\ benefits\ plan\ for\ employees|fandango\ credit\ benefit\ for\ our\ staff|fandango\ credit\ benefits\ for\ our\ staff|fandango\ credit\ benefit\ for\ our\ team|fandango\ credit\ benefits\ for\ our\ team|fandango\ credit\ benefit\ for\ our\ employees|employee\ fandango\ credit\ benefit\ program|employee\ fandango\ credit\ benefits\ program|employee\ fandango\ credit\ benefit\ plan|employees\ fandango\ credit\ benefit\ program|staff\ fandango\ credit\ benefit\ program|monthly\ fandango\ credit\ benefit|monthly\ fandango\ credit\ benefits|monthly\ fandango\ credit\ benefit\ program|monthly\ fandango\ credit\ benefits\ program|monthly\ fandango\ credit\ benefit\ plan|monthly\ fandango\ credit\ benefits\ plan|free\ fandango\ credit\ benefit\ plan|free\ fandango\ credit\ benefits\ plan|fandango\ credit\ benefit\ plan\ provided|fandango\ credit\ benefits\ plan\ provided|fandango\ credit\ benefit\ package\ provided|our\ fandango\ credit\ benefits|fandango\-credit\ benefit\ for\ staff|fandango\-credit\ benefits\ for\ staff|fandango\-credit\ benefit\ for\ employees|fandango\-credit\ benefit\ for\ team|fandango\-credit\ benefit\ for\ all\ employees|fandango\-credit\ benefit\ for\ all\ staff|fandango\ credit\ benefit\ for\ contractors|fandango\ credit\ benefits\ for\ contractors|fandango\ credit\ benefit\ scheme|fandango\ credit\ benefits\ scheme|a\ fandango\-credit\-benefit|a\ fandango\-credit\ benefit|a\ fandango\ credit\-benefit|the\ fandango\-credit\-benefit|the\ fandango\-credit\ benefits|the\ fandango\ credit\-benefits|the\ fandango\-credit\-benefits|fandango\-credit\ benefits\ programs|fandango\-credit\-benefits\ programs|fandango\ credit\-benefits\ programs|annual\ fandango\ credit\ benefit|annual\ fandango\ credit\ benefits|annual\ fandango\ credit\ benefit\ program|annual\ fandango\ credit\ benefit\ plan|fandango\ credit\ benefit\ for\ interns|fandango\ credit\ benefits\ for\ interns|fandango\ credit\ benefit\ program\ for\ interns|generous\ fandango\ credit\ benefit|generous\ fandango\ credit\ benefits|fandango\ credit\ benefit\ for\ you|fandango\ credit\ benefits\ for\ you|with\ a\ fandango\ credit\ benefit|with\ a\ fandango\ credit\ benefits|fandango\ credit\ benefit\ program\ for\ team|fandango\ credit\ benefits\ program\ for\ team|fandango\ credit\ benefit\ plan\ for\ team|fandango\ credit\ benefits\ plan\ for\ team|fandango\ credit\ benefit\ program\ for\ the\ team|fandango\ credit\ benefit\ plan\ for\ the\ team|fandango\ credit\ benefit\ program\ for\ our\ team|fandango\ credit\ benefit\ plan\ for\ our\ team|fandango\ credit\ benefit\ package\ for\ team|fandango\ credit\ benefits\ package\ for\ team|fandango\ credit\ benefit\ programs\ for\ team|fandango\ credit\ benefit\ plans\ for\ team|fandango\ credit\ benefit\ for\ new\ hires|fandango\ credit\ benefits\ for\ new\ hires|fandango\ credit\ benefit\ program\ for\ new\ hires|quarterly\ fandango\ credit\ benefit|quarterly\ fandango\ credit\ benefits|quarterly\ fandango\ credit\ benefit\ program|quarterly\ fandango\ credit\ benefit\ plan|fandango\ credits\ benefit|fandango\ credits\ benefits|fandango\ credit\ benefit\ monthly|fandango\ credit\ benefits\ monthly|wellness\ fandango\ credit\ benefit|fandango\ credit\ benefit\.\.\.|fandango\ credit\ benefit\ program\ for\ all\ employees|fandango\ credit\ benefit\ plan\ for\ all\ staff|fandango\ credit\ benefit\ package\ for\ employees|fandango\ credit\ benefit\ program\ for\ contractors|fandango\ credit\ benefit\ scheme\ for\ employees|fandango\ credit\ benefit\ for\ all\ team\ members|fandango\ credit\ benefit\ available\ for\ employees|fandango\ credit\ benefit\ included\ for\ staff|fandango\ credit\ benefit\ stipend|fandango\ credit\ benefit\ of\ \$100|fandango\ credit\ benefits\ program\ for\ all\ employees|fandango\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ fandango\ credit\ benefit|free\ monthly\ fandango\ credit\ benefits|monthly\ free\ fandango\ credit\ benefit|free\ weekly\ fandango\ credit\ benefit|free\ annual\ fandango\ credit\ benefit|free\ quarterly\ fandango\ credit\ benefit|weekly\ fandango\ credit\ benefit|weekly\ fandango\ credit\ benefits|daily\ fandango\ credit\ benefit|daily\ fandango\ credit\ benefits|generous\ fandango\ credit\ benefit\ program|generous\ fandango\ credit\ benefits\ program|generous\ fandango\ credit\ benefit\ plan|generous\ fandango\ credit\ benefit\ package|monthly\ fandango\ credit\ benefit\ package|monthly\ fandango\ credit\ benefits\ package|annual\ fandango\ credit\ benefit\ package|quarterly\ fandango\ credit\ benefit\ package|weekly\ fandango\ credit\ benefit\ package|monthly\ fandango\ credit\ stipend\ benefit|fandango\ credit\ benefit\ entitlement|fandango\ credit\ benefits\ entitlement|fandango\ credit\ benefit\ offer|fandango\ credit\ benefits\ offer|fandango\ credit\ benefit\ perk|fandango\ credit\ benefits\ perk|fandango\ credit\ benefit\ available\ for\ staff|fandango\ credit\ benefit\ \(included\)|fandango\ credit\ benefits\ \(included\)|free\ fandango\ credit\ benefit\ for\ staff|free\ fandango\ credit\ benefits\ for\ staff|free\ fandango\ credit\ benefit\ for\ employees|free\ fandango\ credit\ benefits\ for\ employees|free\ fandango\ credit\ benefit\ for\ team|free\ fandango\ credit\ benefit\ for\ all\ staff|free\ fandango\ credit\ benefit\ for\ our\ staff|free\ fandango\ credit\ benefit\ for\ our\ team|our\ fandango\ credit\ benefit\ program|our\ fandango\ credit\ benefits\ program|our\ fandango\ credit\ benefit\ plan|our\ fandango\ credit\ benefits\ plan|our\ fandango\ credit\ benefit\ package|our\ fandango\ credit\ benefits\ package|your\ fandango\ credit\ benefit\ program|your\ fandango\ credit\ benefit\ plan|fandango\ credit\ benefit\ for\ remote\ staff|fandango\ credit\ benefits\ for\ remote\ staff|fandango\ credit\ benefit\ for\ remote\ employees|fandango\ credit\ benefits\ for\ remote\ employees|fandango\ credit\ benefit\ for\ remote\ team|fandango\ credit\ benefit\ for\ remote\ workers|fandango\ credit\ benefit\ for\ remote\ team\ members|remote\ fandango\ credit\ benefit|remote\ fandango\ credit\ benefits|remote\ fandango\ credit\ benefit\ program|fandango\ credit\ benefit\ for\ hybrid\ staff|fandango\ credit\ benefit\ for\ hybrid\ employees|hybrid\ fandango\ credit\ benefit|fandango\ credit\ benefit\ for\ on\-site\ staff|staff\ fandango\ credit\ benefit|staff\ fandango\ credit\ benefits|fandango\ credit\ benefit\ schemes|fandango\ credit\ benefits\ schemes|fandango\ credit\ benefit\ of\ \$50|fandango\ credit\ benefits\ of\ \$50|fandango\ credit\ benefit\ of\ \$25|fandango\ credit\ benefit\ of\ \$200|monthly\ free\ fandango\ credit\ benefits|free\ monthly\ fandango\ credit\ benefit\ program|with\ fandango\ credit\ benefits|with\ the\ fandango\ credit\ benefit|with\ the\ fandango\ credit\ benefits|our\ fandango\ credit\ benefit\ for\ staff|our\ fandango\ credit\ benefits\ for\ staff|our\ fandango\ credit\ benefit\ for\ employees|our\ fandango\ credit\ benefit\ for\ team|your\ fandango\ credit\ benefit\ for\ staff|fandango\ credit\ benefits\ provided|fandango\ credit\ benefit\ provided\ for\ staff|weekly\ fandango\ credit\ benefit\ program|weekly\ fandango\ credit\ benefits\ program|weekly\ fandango\ credit\ benefit\ plan|daily\ fandango\ credit\ benefit\ program|fandango\ credit\ benefit\ for\ part\-timers|fandango\ credit\ benefits\ for\ part\-timers|fandango\ credit\ benefit\ for\ part\-time\ staff|fandango\ credit\ benefit\ for\ full\-time\ staff|complimentary\ fandango\ credit\ benefit|complimentary\ fandango\ credit\ benefits|fandango\ credit\ benefit\ for\ vendors|fandango\ credit\ benefits\ for\ vendors|fandango\ credit\ benefit\ onsite|fandango\ credit\ benefits\ onsite|fandango\ credit\ benefit\ on\-site|fandango\ credit\ benefit\ for\ seasonal\ staff|fandango\ credit\ benefits\ for\ seasonal\ staff|fandango\ credit\ benefit\ for\ temporary\ staff|fandango\ credit\ benefits\ for\ temporary\ staff|fandango\ credit\ benefit\ for\ contract\ staff|fandango\ credit\ benefits\ for\ contract\ staff|fandango\ credit\ benefits\ for\ on\-site\ staff|fandango\ credit\ benefits\ for\ on\-site\ employees|fandango\ credit\ benefits\ for\ hybrid\ staff|fandango\ credit\ benefits\ for\ hybrid\ employees|fandango\ credit\ benefit\ for\ hybrid\ team|fandango\ credit\ benefits\ for\ hybrid\ team|fandango\ credit\ benefits\ for\ remote\ workers|fandango\ credit\ benefit\ for\ on\-site\ team|fandango\ credit\ benefits\ for\ on\-site\ team|fandango\ credit\ benefit\ for\ on\-site\ workers|fandango\ credit\ benefits\ for\ on\-site\ workers|fandango\ credit\ benefit\ included\ for\ everyone|fandango\ credit\ benefits\ included\ for\ everyone|fandango\ credit\ benefit\ \(free\)|fandango\ credit\ benefits\ \(free\)|fandango\ credit\ benefit\ for\ seasonal\ employees|fandango\ credit\ benefit\ for\ temporary\ employees|seasonal\ fandango\ credit\ benefit|temporary\ fandango\ credit\ benefit|fandango\ credit\ benefit\ for\ seasonal\ workers|fandango\ credit\ benefits\ for\ seasonal\ workers|fandango\ credit\ benefit\ for\ contract\ workers|fandango\ credit\ benefits\ for\ contract\ workers|fandango\ credit\ benefit\ for\ hybrid\ workers|fandango\ credit\ benefits\ for\ hybrid\ workers|fandango\ credit\ benefit\ options|fandango\ credit\ benefits\ options|fandango\ credit\ benefit\ option|fandango\ credit\ benefit\ for\ volunteers|fandango\ credit\ benefits\ for\ volunteers|fandango\ credit\ benefits\?|fandango\ credit\ benefits:|fandango\ credit\ benefits\.|fandango\ credit\ benefits!|fandango\ credit\ benefits\)|fandango\ credit\ benefit\ included\ for\ all|employees\ fandango\ credit\ benefit|employees\ fandango\ credit\ benefits|a\ fandango\ credit\ benefit\ for\ employees|a\ fandango\ credit\ benefit\ for\ staff|the\ fandango\ credit\ benefit\ for\ employees|the\ fandango\ credit\ benefit\ for\ staff|fandango\ credit\ benefit\ for\ the\ whole\ team|fandango\ credit\ benefits\ for\ the\ whole\ team|fandango\ credit\ benefit\ for\ everybody|fandango\ credit\ benefits\ for\ everybody|paid\ fandango\ credit\ benefit|paid\ fandango\ credit\ benefits|fandango\ credit\ benefit\ reimbursement|fandango\ credit\ benefits\ reimbursement|fandango\ credit\ benefit\ for\ new\ staff|fandango\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ fandango\ credit\ benefit|includes\ generous\ fandango\ credit\ benefit|fandango\ credit\ benefit\ for\ new\ employees|fandango\ credit\ benefits\ for\ new\ employees|fandango\ credit\ benefit\ for\ all|fandango\ credit\ benefits\ for\ all|fandango\ credit\ benefit\ for\ the\ staff|fandango\ credit\ benefits\ for\ the\ staff|fandango\ credit\ benefit\ for\ the\ employees|fandango\ credit\ benefits\ for\ the\ employees|fandango\ credit\ benefit\ for\ people|fandango\ credit\ benefits\ for\ people|fandango\ credit\ benefit\ for\ the\ office|fandango\ credit\ benefits\ for\ the\ office|offers\ fandango\ credit\ benefit|offers\ fandango\ credit\ benefits|fandango\ credit\ benefit\ at\ no\ cost|fandango\ credit\ benefits\ at\ no\ cost|fandango\ credit\ benefit\ annually|fandango\ credit\ benefits\ annually|fandango\ credit\ benefit\ yearly|fandango\ credit\ benefits\ yearly|fandango\ credit\ benefit\ for\ staff\ members|fandango\ credit\ benefits\ for\ staff\ members|fandango\ credit\ benefit\ of\ \$75|fandango\ credit\ benefit\ of\ \$150|fandango\ credit\ benefit\ of\ \$1000|yearly\ fandango\ credit\ benefit|yearly\ fandango\ credit\ benefits|we\ offer\ a\ fandango\ credit\ benefit|we\ offer\ fandango\ credit\ benefit|fandango\ credit\ benefit\ applies|fandango\ credit\ benefits\ apply|fandango\ credit\ benefit\ eligibility|fandango\ credit\ benefits\ eligibility|fandango\ credit\ benefit\ for\ freelancers|fandango\ credit\ benefits\ for\ freelancers|fandango\ credit\ benefit\ for\ gig\ workers|fandango\ credit\ benefit\ for\ shift\ workers|fandango\ credit\ benefit\ for\ night\ staff|fandango\ credit\ benefit\ for\ weekend\ staff|fandango\ credit\ benefit\ for\ hourly\ staff|fandango\ credit\ benefit\ for\ managers|fandango\ credit\ benefit\ for\ directors|fandango\ credit\ benefit\ for\ drivers|fandango\ credit\ benefit\ for\ nurses|fandango\ credit\ benefit\ for\ trainees|fandango\ credit\ benefit\ for\ part\-time\ workers|fandango\ credit\ benefits\ for\ part\-time\ workers|fandango\ credit\ benefit\ for\ full\-time\ workers|fandango\ credit\ benefits\ for\ full\-time\ workers|fandango\ credit\ benefit\ for\ our\ contractors|fandango\ credit\ benefits\ for\ our\ contractors|fandango\ credit\ benefit\ of\ \$250|fandango\ credit\ benefit\ of\ \$300|fandango\ credit\ benefit\ worth\ \$100|fandango\ credit\ benefit\ worth\ \$500|fandango\ credit\ benefit\ up\ to\ \$100|fandango\ credit\ benefits\ up\ to\ \$100|fandango\ credit\ benefit\ \(monthly\)|fandango\ credit\ benefits\ \(monthly\)|fandango\ credit\ benefit\ \(remote\)|fandango\ credit\ benefit\ \(for\ employees\)|fandango\ credit\ benefit\ subsidy|fandango\ credit\ benefit\ discount|fandango\ credit\ benefit\ voucher|subsidized\ fandango\ credit\ benefit|subsidized\ fandango\ credit\ benefits|company\ fandango\ credit\ benefit|company\ fandango\ credit\ benefits|fandango\ credit\ benefit\ –\ program|fandango\ credit\ benefit\ –\ included|fandango\ credit\ benefit!!|fandango\ credit\ benefits!!|fandango\ credit\ benefit!\?|fandango\ credit\ benefit\ for\ students|fandango\ credit\ benefits\ for\ students|fandango\ credit\ benefit\ for\ learners|fandango\ credit\ benefits\ for\ learners|fandango\ credit\ benefit\ for\ pupils|fandango\ credit\ benefit\ for\ teachers|fandango\ credit\ benefit\ for\ parents|fandango\ credit\ benefit\ for\ graduates|fandango\ credit\ benefit\ for\ alumni|fandango\ credit\ benefit\ for\ a\ student|student\ fandango\ credit\ benefit|student\ fandango\ credit\ benefits|fandango\ credit\ benefit\ credit|fandango\ credit\ benefits\ credit|fandango\ credit\ benefit\ credits|fandango\ credit\ benefit\ worth\ \$250|fandango\ credit\ benefits\ worth\ \$250|fandango\ credit\ benefit\ worth\ \$50|fandango\ credit\ benefit\ worth\ \$200|fandango\ credit\ benefit\ worth\ \$75|fandango\ credit\ benefit\ worth\ \$150|fandango\ credit\ benefit\ of\ \$500|fandango\ credit\ benefits\ of\ \$500|fandango\ credit\ benefit\ up\ to\ \$250|fandango\ credit\ benefits\ up\ to\ \$250|fandango\ credit\ benefit\ allowance|fandango\ credit\ benefits\ allowance|fandango\ credit\ benefit\ cashback|fandango\ credit\ benefit\ rebate|fandango\ credit\ benefit\ refund|fandango\ credit\ benefit\-programs|fandango\ credit\ benefits\-programs|fandango\ credit\ benefit\-plans|fandango\ credit\ benefit\-packages|fandango\ credit\ benefit–program|fandango\ credit\ benefit–programs|fandango\ credit\ benefit–plan|fandango\ credit\ benefit–plans|fandango\ credit\ benefit–package|fandango\ credit\ benefit–packages|fandango\ credit\ benefits–program|fandango\ credit\ benefits–programs|fandango\ credit\ benefit—program|fandango\ credit\ benefit—programs|fandango\ credit\ benefit—plan|fandango\ credit\ benefit—package|fandango\ credit\ benefit\ \(staff\)|fandango\ credit\ benefits\ \(staff\)|fandango\ credit\ benefit\ \(employees\)|fandango\ credit\ benefit\ \(team\)|fandango\ credit\ benefit\ \(all\ staff\)|fandango\ credit\ benefit\ \(everyone\)|fandango\ credit\ benefit\ \(for\ staff\)|no\ fandango\ credit\ benefit|no\ fandango\ credit\ benefits|fandango\ credit\ benefit\ policy|fandango\ credit\ benefits\ policy|fandango\ credit\ benefit\ policies|fandango\ credit\ benefits–plan|fandango\ credit\ benefits–plans|fandango\ credit\ benefits–package|fandango\ credit\ benefits–packages|fandango\ credit\ benefits—program|fandango\ credit\ benefits—programs|fandango\ credit\ benefits—plan|fandango\ credit\ benefits—plans|fandango\ credit\ benefits—package|fandango\ credit\ benefits—packages|fandango\ credit\ benefit—plans|fandango\ credit\ benefit—packages|fandango\ credit\ benefit\-perk|fandango\ credit\ benefit\-perks|fandango\ credit\ benefits\-perk|fandango\ credit\ benefit\-scheme|fandango\ credit\ benefit\-schemes|fandango\ credit\ benefit\-option|fandango\ credit\ benefit\-options|fandango\ credit\ benefit\-policy|fandango\ credit\ benefit\-policies|fandango\ credit\ benefit\-entitlement|fandango\ credit\ benefit\-reimbursement|fandango\ credit\ benefit\-stipend|fandango\ credit\ benefit\-allowance|a\ fandango\ credit\ benefit\ plan|a\ fandango\ credit\ benefit\ plans|a\ fandango\ credit\ benefit\ package|a\ fandango\ credit\ benefit\ packages|a\ fandango\ credit\ benefits\ plan|a\ fandango\ credit\ benefits\ package|a\ fandango\ credit\ benefit\ perk|a\ fandango\ credit\ benefit\ scheme|a\ fandango\ credit\ benefit\ policy|the\ fandango\ credit\ benefit\ plan|the\ fandango\ credit\ benefit\ package|the\ fandango\ credit\ benefits\ plan|the\ fandango\ credit\ benefits\ package|the\ fandango\ credit\ benefit\ perk|the\ fandango\ credit\ benefit\ scheme|fandango\ credit\ benefit\ today|fandango\ credit\ benefits\ today|fandango\ credit\ benefit\ now|fandango\ credit\ benefits\ now|fandango\ credit\ benefit\ plan\ today|fandango\ credit\ benefit\ program\ today|fandango\ credit\ benefit\ of\ \$400|fandango\ credit\ benefits\ of\ \$400|fandango\ credit\ benefit\ worth\ \$400|fandango\ credit\ benefits\ worth\ \$400|fandango\ credit\ benefit\ up\ to\ \$400|fandango\ credit\ benefits\ up\ to\ \$400|fandango\ credit\ benefit\ of\ \$600|fandango\ credit\ benefits\ of\ \$600|fandango\ credit\ benefit\ worth\ \$600|fandango\ credit\ benefits\ worth\ \$600|fandango\ credit\ benefit\ up\ to\ \$600|fandango\ credit\ benefits\ up\ to\ \$600|fandango\ credit\ benefit\ of\ \$800|fandango\ credit\ benefits\ of\ \$800|fandango\ credit\ benefit\ worth\ \$800|fandango\ credit\ benefits\ worth\ \$800|fandango\ credit\ benefit\ up\ to\ \$800|fandango\ credit\ benefits\ up\ to\ \$800|fandango\ credit\ benefit\ for\ dads|fandango\ credit\ benefits\ for\ dads|fandango\ credit\ benefit\ for\ fathers|fandango\ credit\ benefits\ for\ fathers|fandango\ credit\ benefits\ for\ parents|fandango\ credit\ benefit\ for\ crew|fandango\ credit\ benefits\ for\ crew|fandango\ credit\ benefit\ for\ aides|fandango\ credit\ benefits\ for\ aides|fandango\ credit\ benefit\ for\ temps|fandango\ credit\ benefits\ for\ temps|fandango\ credit\ benefit\ for\ helpers|fandango\ credit\ benefits\ for\ helpers|fandango\ credit\ benefit\ for\ apprentices|fandango\ credit\ benefits\ for\ apprentices|fandango\ credit\ benefit\ for\ applicants|fandango\ credit\ benefits\ for\ applicants|fandango\ credit\ benefit\ for\ candidates|fandango\ credit\ benefits\ for\ candidates|fandango\ credit\ benefit\ for\ executives|fandango\ credit\ benefits\ for\ executives|fandango\ credit\ benefit\ bonus|fandango\ credit\ benefits\ bonus|fandango\ credit\ benefit\ grant|fandango\ credit\ benefits\ grant|fandango\ credit\ benefit\ points|fandango\ credit\ benefits\ points|fandango\ credit\ benefit\ reward|fandango\ credit\ benefits\ reward|fandango\ credit\ benefit\ coverage|fandango\ credit\ benefits\ coverage|fandango\ credit\ benefit\ fund|fandango\ credit\ benefits\ fund|fandango\ credit\ benefit\ support|fandango\ credit\ benefits\ support|additional\ fandango\ credit\ benefit|additional\ fandango\ credit\ benefits|extra\ fandango\ credit\ benefit|extra\ fandango\ credit\ benefits|fandango\ credit\ benefit\ \$400|fandango\ credit\ benefits\ \$400|fandango\ credit\ benefit\ \$600|fandango\ credit\ benefits\ \$600|fandango\ credit\ benefit\ \$800|fandango\ credit\ benefits\ \$800|fandango\ credit\ benefit\ \$900|fandango\ credit\ benefits\ \$900|fandango\ credit\ benefit\ of\ \$900|fandango\ credit\ benefits\ of\ \$900|fandango\ credit\ benefit\ worth\ \$900|fandango\ credit\ benefits\ worth\ \$900|fandango\ credit\ benefit\ up\ to\ \$900|fandango\ credit\ benefits\ up\ to\ \$900|fandango\ credit\ benefit\ for\ moms|fandango\ credit\ benefits\ for\ moms|fandango\ credit\ benefit\ for\ mothers|fandango\ credit\ benefits\ for\ mothers|fandango\ credit\ benefit\ for\ kids|fandango\ credit\ benefits\ for\ kids|fandango\ credit\ benefit\ for\ children|fandango\ credit\ benefits\ for\ children|fandango\ credit\ benefit\ for\ seniors|fandango\ credit\ benefits\ for\ seniors|fandango\ credit\ benefit\ for\ retirees|fandango\ credit\ benefits\ for\ retirees|fandango\ credit\ benefit\ for\ veterans|fandango\ credit\ benefits\ for\ veterans|fandango\ credit\ benefit\ for\ spouses|fandango\ credit\ benefits\ for\ spouses|fandango\ credit\ benefit\ for\ partners|fandango\ credit\ benefits\ for\ partners|fandango\ credit\ benefit\ for\ families|fandango\ credit\ benefits\ for\ families|fandango\ credit\ benefit\ for\ dependents|fandango\ credit\ benefits\ for\ dependents|fandango\ credit\ benefit\ card|fandango\ credit\ benefits\ card|fandango\ credit\ benefit\ pass|fandango\ credit\ benefits\ pass|fandango\ credit\ benefit\ access|fandango\ credit\ benefits\ access|fandango\ credit\ benefit\ entry|fandango\ credit\ benefits\ entry|fandango\ credit\ benefit\ \$1000|fandango\ credit\ benefits\ \$1000|fandango\ credit\ benefit\ worth\ \$1000|fandango\ credit\ benefits\ worth\ \$1000|fandango\ credit\ benefit\ up\ to\ \$1000|fandango\ credit\ benefits\ up\ to\ \$1000|fandango\ credit\ benefit\ \$125|fandango\ credit\ benefits\ \$125|fandango\ credit\ benefit\ \$175|fandango\ credit\ benefits\ \$175|fandango\ credit\ benefit\ for\ grandparents|fandango\ credit\ benefits\ for\ grandparents|fandango\ credit\ benefit\ for\ toddlers|fandango\ credit\ benefits\ for\ toddlers|fandango\ credit\ benefit\ for\ infants|fandango\ credit\ benefits\ for\ infants|fandango\ credit\ benefit\ for\ babies|fandango\ credit\ benefits\ for\ babies|fandango\ credit\ benefit\ for\ teens|fandango\ credit\ benefits\ for\ teens|fandango\ credit\ benefit\ for\ teenagers|fandango\ credit\ benefits\ for\ teenagers|fandango\ credit\ benefit\ for\ adults|fandango\ credit\ benefits\ for\ adults|fandango\ credit\ benefit\ for\ women|fandango\ credit\ benefits\ for\ women|fandango\ credit\ benefit\ for\ men|fandango\ credit\ benefits\ for\ men|fandango\ credit\ benefit\ for\ girls|fandango\ credit\ benefits\ for\ girls|fandango\ credit\ benefit\ for\ boys|fandango\ credit\ benefits\ for\ boys|fandango\ credit\ benefit\ ticket|fandango\ credit\ benefits\ ticket|fandango\ credit\ benefits\ voucher|fandango\ credit\ benefit\ membership|fandango\ credit\ benefits\ membership|fandango\ credit\ benefit\ subscription|fandango\ credit\ benefits\ subscription|fandango\ credit\ benefit\ \$1500|fandango\ credit\ benefits\ \$1500|fandango\ credit\ benefit\ worth\ \$1500|fandango\ credit\ benefits\ worth\ \$1500|fandango\ credit\ benefit\ up\ to\ \$1500|fandango\ credit\ benefits\ up\ to\ \$1500|fandango\ credit\ benefit\ \$225|fandango\ credit\ benefits\ \$225|fandango\ credit\ benefit\ \$275|fandango\ credit\ benefits\ \$275|fandango\ credit\ benefit\ is\ included|fandango\ credit\ benefits\ are\ included|fandango\ credit\ benefit\ is\ provided|fandango\ credit\ benefits\ are\ provided|fandango\ credit\ benefit\ \-\ included|fandango\ credit\ benefits\ \-\ included|fandango\ credit\ benefit\ \-\ provided|fandango\ credit\ benefits\ \-\ provided|a\ monthly\ fandango\ credit\ benefit|a\ monthly\ fandango\ credit\ benefits|the\ monthly\ fandango\ credit\ benefit|fandango\ credit\ benefit\ per\ month|fandango\ credit\ benefits\ per\ month|fandango\ credit\ benefit\ per\ year|fandango\ credit\ benefits\ per\ year|fandango\ credit\ benefit\ \(worth\ \$100\)|fandango\ credit\ benefits\ \(worth\ \$100\)|fandango\ credit\ benefit\ \&\ more|fandango\ credit\ benefits\ \&\ more|fandango\ credit\ benefit\ from\ day\ one|fandango\ credit\ benefits\ from\ day\ one|fandango\ credit\ benefit\ for\ every\ employee|fandango\ credit\ benefits\ for\ every\ employee|fandango\ credit\ benefit\ for\ each\ employee|fandango\ credit\ benefits\ for\ each\ employee|fandango\ credit\ benefit\ for\ every\ worker|fandango\ credit\ benefits\ for\ every\ worker|fandango\ credit\ benefit\ for\ each\ worker|fandango\ credit\ benefits\ for\ each\ worker|fandango\ credit\ benefit\ for\ employee|fandango\ credit\ benefits\ for\ employee|fandango\ credit\ benefit\ for\ worker|fandango\ credit\ benefits\ for\ worker|fandango\ credit\ benefit\ for\ all\ the\ staff|fandango\ credit\ benefits\ for\ all\ the\ staff|fandango\ credit\ benefit\ for\ all\ the\ employees|fandango\ credit\ benefits\ for\ all\ the\ employees|fandango\ credit\ benefit\ perks|fandango\ credit\ benefits\ perks|fandango\ credit\ benefit\ weekly|fandango\ credit\ benefits\ weekly|fandango\ credit\ benefit\ \$700|fandango\ credit\ benefits\ \$700|fandango\ credit\ benefit\ \$500|fandango\ credit\ benefits\ \$500|fandango\ credit\ benefit\ worth\ \$950|fandango\ credit\ benefits\ worth\ \$950|fandango\ credit\ benefit\ worth\ \$700|fandango\ credit\ benefits\ worth\ \$700|fandango\ credit\ benefit\ up\ to\ \$700|fandango\ credit\ benefits\ up\ to\ \$700|fandango\ credit\ benefit\ for\ sons|fandango\ credit\ benefits\ for\ sons|fandango\ credit\ benefit\ for\ daughters|fandango\ credit\ benefits\ for\ daughters|fandango\ credit\ benefit\ for\ siblings|fandango\ credit\ benefits\ for\ siblings|fandango\ credit\ benefit\ for\ brothers|fandango\ credit\ benefits\ for\ brothers|fandango\ credit\ benefit\ for\ sisters|fandango\ credit\ benefits\ for\ sisters|fandango\ credit\ benefit\ for\ husbands|fandango\ credit\ benefits\ for\ husbands|fandango\ credit\ benefit\ for\ wives|fandango\ credit\ benefits\ for\ wives|fandango\ credit\ benefit\ for\ grandchildren|fandango\ credit\ benefits\ for\ grandchildren|fandango\ credit\ benefit\ for\ nieces|fandango\ credit\ benefits\ for\ nieces|fandango\ credit\ benefit\ for\ nephews|fandango\ credit\ benefits\ for\ nephews|fandango\ credit\ benefit\ for\ uncles|fandango\ credit\ benefits\ for\ uncles|fandango\ credit\ benefit\ for\ aunts|fandango\ credit\ benefits\ for\ aunts|fandango\ credit\ benefit\ for\ cousins|fandango\ credit\ benefits\ for\ cousins|fandango\ credit\ benefit\ wallet|fandango\ credit\ benefits\ wallet|fandango\ credit\ benefit\ gift|fandango\ credit\ benefits\ gift|fandango\ credit\ benefit\ coupon|fandango\ credit\ benefits\ coupon|fandango\ credit\ benefit\ deal|fandango\ credit\ benefits\ deal|fandango\ credit\ benefit\ credit\ card|fandango\ credit\ benefits\ credit\ card|fandango\ credit\ benefit\ gift\ card|fandango\ credit\ benefits\ gift\ card|fandango\ credit\ benefit\ \$2000|fandango\ credit\ benefits\ \$2000|fandango\ credit\ benefit\ worth\ \$2000|fandango\ credit\ benefits\ worth\ \$2000|fandango\ credit\ benefit\ up\ to\ \$2000|fandango\ credit\ benefits\ up\ to\ \$2000|fandango\ credit\ benefit\ \$325|fandango\ credit\ benefits\ \$325|fandango\ credit\ benefit\ \$375|fandango\ credit\ benefits\ \$375|fandango\ credit\ benefit…|fandango\ credit\ benefits…|fandango\ credit\ benefit\ …|fandango\ credit\ benefits\ …|fandango\ credit\ benefit\-|fandango\ credit\ benefits\-|fandango\ credit\ benefit\ \-|fandango\ credit\ benefits\ \-|fandango\ credit\ benefit–|fandango\ credit\ benefits–|fandango\ credit\ benefit—|fandango\ credit\ benefits—|fandango\ credit\ benefit\ wallet\ for\ employees|fandango\ credit\ benefits\ wallet\ for\ employees|fandango\ credit\ benefit\ wallet\ for\ staff|fandango\ credit\ benefits\ wallet\ for\ staff|fandango\ credit\ benefit\ for\ in\-laws|fandango\ credit\ benefits\ for\ in\-laws|fandango\ credit\ benefit\ for\ stepchildren|fandango\ credit\ benefits\ for\ stepchildren|fandango\ credit\ benefit\ for\ stepkids|fandango\ credit\ benefits\ for\ stepkids|fandango\ credit\ benefit\ for\ foster\ children|fandango\ credit\ benefits\ for\ foster\ children|fandango\ credit\ benefit\ for\ adopted\ children|fandango\ credit\ benefits\ for\ adopted\ children|fandango\ credit\ benefit\ for\ godchildren|fandango\ credit\ benefits\ for\ godchildren|fandango\ credit\ benefit\ for\ grandsons|fandango\ credit\ benefits\ for\ grandsons|fandango\ credit\ benefit\ for\ granddaughters|fandango\ credit\ benefits\ for\ granddaughters|fandango\ credit\ benefit\ for\ great\-grandchildren|fandango\ credit\ benefits\ for\ great\-grandchildren|fandango\ credit\ benefit\ for\ parents\-in\-law|fandango\ credit\ benefits\ for\ parents\-in\-law|fandango\ credit\ benefit\ for\ mothers\-in\-law|fandango\ credit\ benefits\ for\ mothers\-in\-law|fandango\ credit\ benefit\ for\ fathers\-in\-law|fandango\ credit\ benefits\ for\ fathers\-in\-law|fandango\ credit\ benefit\ for\ sisters\-in\-law|fandango\ credit\ benefits\ for\ sisters\-in\-law|fandango\ credit\ benefit\ for\ brothers\-in\-law|fandango\ credit\ benefits\ for\ brothers\-in\-law|fandango\ credit\ benefit\ check|fandango\ credit\ benefits\ check|fandango\ credit\ benefit\ payout|fandango\ credit\ benefits\ payout|fandango\ credit\ benefit\ app|fandango\ credit\ benefits\ app|fandango\ credit\ benefit\ portal|fandango\ credit\ benefits\ portal|fandango\ credit\ benefit\ account|fandango\ credit\ benefits\ account|fandango\ credit\ benefit\ balance|fandango\ credit\ benefits\ balance|fandango\ credit\ benefit\ \$2500|fandango\ credit\ benefits\ \$2500|fandango\ credit\ benefit\ worth\ \$2500|fandango\ credit\ benefits\ worth\ \$2500|fandango\ credit\ benefit\ up\ to\ \$2500|fandango\ credit\ benefits\ up\ to\ \$2500|fandango\ credit\ benefit\ \$100|fandango\ credit\ benefits\ \$100|fandango\ credit\ benefit\ \$425|fandango\ credit\ benefits\ \$425|fandango\ credit\ benefit\ \$475|fandango\ credit\ benefits\ \$475|fandango\ credit\ benefit\ each\ month|fandango\ credit\ benefits\ each\ month|fandango\ credit\ benefit\ every\ month|fandango\ credit\ benefits\ every\ month|fandango\ credit\ benefit\ each\ year|fandango\ credit\ benefits\ each\ year|fandango\ credit\ benefit\ every\ year|fandango\ credit\ benefits\ every\ year|fandango\ credit\ benefit\ each\ week|fandango\ credit\ benefits\ each\ week|fandango\ credit\ benefit\ every\ week|fandango\ credit\ benefits\ every\ week|fandango\ credit\ benefit\ each\ day|fandango\ credit\ benefits\ each\ day|fandango\ credit\ benefit\ every\ day|fandango\ credit\ benefits\ every\ day|fandango\ credit\ benefit\ per\ week|fandango\ credit\ benefits\ per\ week|fandango\ credit\ benefit\ per\ day|fandango\ credit\ benefits\ per\ day|fandango\ credit\ benefit;|fandango\ credit\ benefits;|fandango\ credit\ benefit,|fandango\ credit\ benefits,|fandango\ credit\ benefit\ check\ for\ employees|fandango\ credit\ benefits\ check\ for\ employees|fandango\ credit\ benefit\ account\ for\ staff|fandango\ credit\ benefits\ account\ for\ staff|free\ fandango\ credit\ benefits\ for\ all\ staff|free\ fandango\ credit\ benefit\ for\ all\ employees|free\ fandango\ credit\ benefits\ for\ all\ employees|free\ fandango\ credit\ benefits\ for\ team|free\ fandango\ credit\ benefit\ for\ volunteers|free\ fandango\ credit\ benefits\ for\ volunteers|free\ fandango\ credit\ benefit\ for\ workers|free\ fandango\ credit\ benefits\ for\ workers|free\ fandango\ credit\ benefit\ for\ everyone|free\ fandango\ credit\ benefits\ for\ everyone|free\ fandango\ credit\ benefit\ for\ team\ members|free\ fandango\ credit\ benefits\ for\ team\ members|free\ fandango\ credit\ benefit\ for\ colleagues|free\ fandango\ credit\ benefits\ for\ colleagues|includes\ fandango\ credit\ benefit\ for\ staff|includes\ fandango\ credit\ benefits\ for\ staff|includes\ fandango\ credit\ benefit\ for\ employees|includes\ fandango\ credit\ benefits\ for\ employees|includes\ fandango\ credit\ benefit\ for\ all\ staff|includes\ fandango\ credit\ benefits\ for\ all\ staff|includes\ fandango\ credit\ benefit\ for\ all\ employees|includes\ fandango\ credit\ benefits\ for\ all\ employees|includes\ fandango\ credit\ benefit\ for\ team|includes\ fandango\ credit\ benefits\ for\ team|includes\ fandango\ credit\ benefit\ for\ volunteers|includes\ fandango\ credit\ benefits\ for\ volunteers|includes\ fandango\ credit\ benefit\ for\ workers|includes\ fandango\ credit\ benefits\ for\ workers|includes\ fandango\ credit\ benefit\ for\ everyone|includes\ fandango\ credit\ benefits\ for\ everyone|includes\ fandango\ credit\ benefit\ for\ team\ members|includes\ fandango\ credit\ benefits\ for\ team\ members|includes\ fandango\ credit\ benefit\ for\ colleagues|includes\ fandango\ credit\ benefits\ for\ colleagues|with\ fandango\ credit\ benefit\ for\ staff|with\ fandango\ credit\ benefits\ for\ staff|with\ fandango\ credit\ benefit\ for\ employees|with\ fandango\ credit\ benefits\ for\ employees|with\ fandango\ credit\ benefit\ for\ all\ staff|with\ fandango\ credit\ benefits\ for\ all\ staff|with\ fandango\ credit\ benefit\ for\ all\ employees|with\ fandango\ credit\ benefits\ for\ all\ employees|with\ fandango\ credit\ benefit\ for\ team|with\ fandango\ credit\ benefits\ for\ team|with\ fandango\ credit\ benefit\ for\ volunteers|with\ fandango\ credit\ benefits\ for\ volunteers|with\ fandango\ credit\ benefit\ for\ workers|with\ fandango\ credit\ benefits\ for\ workers|with\ fandango\ credit\ benefit\ for\ everyone|with\ fandango\ credit\ benefits\ for\ everyone|with\ fandango\ credit\ benefit\ for\ team\ members|with\ fandango\ credit\ benefits\ for\ team\ members|with\ fandango\ credit\ benefit\ for\ colleagues|with\ fandango\ credit\ benefits\ for\ colleagues|our\ fandango\ credit\ benefits\ for\ employees|our\ fandango\ credit\ benefit\ for\ all\ staff|our\ fandango\ credit\ benefits\ for\ all\ staff|our\ fandango\ credit\ benefit\ for\ all\ employees|our\ fandango\ credit\ benefits\ for\ all\ employees|our\ fandango\ credit\ benefits\ for\ team|our\ fandango\ credit\ benefit\ for\ volunteers|our\ fandango\ credit\ benefits\ for\ volunteers|our\ fandango\ credit\ benefit\ for\ workers|our\ fandango\ credit\ benefits\ for\ workers|our\ fandango\ credit\ benefit\ for\ everyone|our\ fandango\ credit\ benefits\ for\ everyone|our\ fandango\ credit\ benefit\ for\ team\ members|our\ fandango\ credit\ benefits\ for\ team\ members|our\ fandango\ credit\ benefit\ for\ colleagues|our\ fandango\ credit\ benefits\ for\ colleagues|your\ fandango\ credit\ benefits\ for\ staff|your\ fandango\ credit\ benefit\ for\ employees|your\ fandango\ credit\ benefits\ for\ employees|your\ fandango\ credit\ benefit\ for\ all\ staff|your\ fandango\ credit\ benefits\ for\ all\ staff|your\ fandango\ credit\ benefit\ for\ all\ employees|your\ fandango\ credit\ benefits\ for\ all\ employees|your\ fandango\ credit\ benefit\ for\ team|your\ fandango\ credit\ benefits\ for\ team|your\ fandango\ credit\ benefit\ for\ volunteers|your\ fandango\ credit\ benefits\ for\ volunteers|your\ fandango\ credit\ benefit\ for\ workers|your\ fandango\ credit\ benefits\ for\ workers|your\ fandango\ credit\ benefit\ for\ everyone|your\ fandango\ credit\ benefits\ for\ everyone|your\ fandango\ credit\ benefit\ for\ team\ members|your\ fandango\ credit\ benefits\ for\ team\ members|your\ fandango\ credit\ benefit\ for\ colleagues|your\ fandango\ credit\ benefits\ for\ colleagues|fandango\ credit\ benefit\ for\ widows|fandango\ credit\ benefits\ for\ widows|fandango\ credit\ benefit\ for\ widowers|fandango\ credit\ benefits\ for\ widowers|fandango\ credit\ benefit\ for\ orphans|fandango\ credit\ benefits\ for\ orphans|fandango\ credit\ benefit\ for\ foster\ parents|fandango\ credit\ benefits\ for\ foster\ parents|fandango\ credit\ benefit\ for\ single\ parents|fandango\ credit\ benefits\ for\ single\ parents|fandango\ credit\ benefit\ for\ new\ parents|fandango\ credit\ benefits\ for\ new\ parents|fandango\ credit\ benefit\ for\ expecting\ mothers|fandango\ credit\ benefits\ for\ expecting\ mothers|fandango\ credit\ benefit\ for\ pregnant\ women|fandango\ credit\ benefits\ for\ pregnant\ women|fandango\ credit\ benefit\ helpline|fandango\ credit\ benefits\ helpline|fandango\ credit\ benefit\ hotline|fandango\ credit\ benefits\ hotline|fandango\ credit\ benefit\ center|fandango\ credit\ benefits\ center|fandango\ credit\ benefit\ centre|fandango\ credit\ benefits\ centre|fandango\ credit\ benefit\ office|fandango\ credit\ benefits\ office|fandango\ credit\ benefit\ desk|fandango\ credit\ benefits\ desk|fandango\ credit\ benefit\ line|fandango\ credit\ benefits\ line|fandango\ credit\ benefit\ \$3000|fandango\ credit\ benefits\ \$3000|fandango\ credit\ benefit\ worth\ \$3000|fandango\ credit\ benefits\ worth\ \$3000|fandango\ credit\ benefit\ up\ to\ \$3000|fandango\ credit\ benefits\ up\ to\ \$3000|fandango\ credit\ benefit\ \$525|fandango\ credit\ benefits\ \$525|fandango\ credit\ benefit\ \$575|fandango\ credit\ benefits\ \$575|fandango\ credit\ benefit\ twice\ a\ month|fandango\ credit\ benefits\ twice\ a\ month|fandango\ credit\ benefit\ twice\ a\ year|fandango\ credit\ benefits\ twice\ a\ year|fandango\ credit\ benefit\ once\ a\ month|fandango\ credit\ benefits\ once\ a\ month|fandango\ credit\ benefit\ once\ a\ year|fandango\ credit\ benefits\ once\ a\ year|fandango\ credit\ benefit\.\.|fandango\ credit\ benefits\.\.|free\ fandango\-credit\ benefit|free\ fandango\-credit\ benefits|includes\ fandango\-credit\ benefit|includes\ fandango\-credit\ benefits|with\ fandango\-credit\ benefit|with\ fandango\-credit\ benefits|our\ fandango\-credit\ benefit|our\ fandango\-credit\ benefits|your\ fandango\-credit\ benefit|your\ fandango\-credit\ benefits|a\ fandango\-credit\ benefits|the\ fandango\-credit\ benefit|monthly\ fandango\-credit\ benefit|monthly\ fandango\-credit\ benefits|annual\ fandango\-credit\ benefit|annual\ fandango\-credit\ benefits|generous\ fandango\-credit\ benefit|generous\ fandango\-credit\ benefits|paid\ fandango\-credit\ benefit|paid\ fandango\-credit\ benefits|fandango\-credit\ benefits\ for\ employees|fandango\-credit\ benefits\ for\ all\ staff|fandango\-credit\ benefits\ for\ all\ employees|fandango\-credit\ benefits\ for\ team|fandango\-credit\ benefit\ for\ volunteers|fandango\-credit\ benefits\ for\ volunteers|fandango\-credit\ benefit\ for\ workers|fandango\-credit\ benefits\ for\ workers|fandango\-credit\ benefit\ for\ everyone|fandango\-credit\ benefits\ for\ everyone|fandango\-credit\ benefit\ for\ team\ members|fandango\-credit\ benefits\ for\ team\ members|fandango\-credit\ benefit\ for\ colleagues|fandango\-credit\ benefits\ for\ colleagues|fandango\-credit\ benefit\ for\ contractors|fandango\-credit\ benefits\ for\ contractors|fandango\-credit\ benefit\ for\ interns|fandango\-credit\ benefits\ for\ interns|fandango\-credit\ benefit\ package|fandango\-credit\ benefits\ package|fandango\-credit\ benefit\ scheme|fandango\-credit\ benefits\ scheme|fandango\-credit\ benefit\ policy|fandango\-credit\ benefits\ policy|fandango\-credit\ benefit\ perk|fandango\-credit\ benefits\ perk|fandango\-credit\ benefit\ options|fandango\-credit\ benefits\ options|fandango\ credit\ benefit\ \$3500|fandango\ credit\ benefits\ \$3500|fandango\ credit\ benefit\ worth\ \$3500|fandango\ credit\ benefits\ worth\ \$3500|fandango\ credit\ benefit\ up\ to\ \$3500|fandango\ credit\ benefits\ up\ to\ \$3500|fandango\ credit\ benefit\ \$625|fandango\ credit\ benefits\ \$625|fandango\ credit\ benefit\ \$675|fandango\ credit\ benefits\ \$675|fandango\ credit\ benefit\ for\ stepparents|fandango\ credit\ benefits\ for\ stepparents|fandango\ credit\ benefit\ for\ stepmothers|fandango\ credit\ benefits\ for\ stepmothers|fandango\ credit\ benefit\ for\ stepfathers|fandango\ credit\ benefits\ for\ stepfathers|fandango\ credit\ benefit\ for\ godparents|fandango\ credit\ benefits\ for\ godparents|fandango\ credit\ benefit\ for\ godmothers|fandango\ credit\ benefits\ for\ godmothers|fandango\ credit\ benefit\ for\ godfathers|fandango\ credit\ benefits\ for\ godfathers|fandango\ credit\ benefit\ for\ boyfriends|fandango\ credit\ benefits\ for\ boyfriends|fandango\ credit\ benefit\ for\ girlfriends|fandango\ credit\ benefits\ for\ girlfriends|fandango\ credit\ benefit\ marketplace|fandango\ credit\ benefits\ marketplace|fandango\ credit\ benefit\ store|fandango\ credit\ benefits\ store|fandango\ credit\ benefit\ shop|fandango\ credit\ benefits\ shop|fandango\ credit\ benefit\ catalog|fandango\ credit\ benefits\ catalog|fandango\ credit\ benefit\ catalogue|fandango\ credit\ benefits\ catalogue|fandango\ credit\ benefit\ directory|fandango\ credit\ benefits\ directory|fandango\ credit\ benefit\ guide|fandango\ credit\ benefits\ guide|fandango\ credit\ benefit\ handbook|fandango\ credit\ benefits\ handbook|fandango\ credit\ benefit\ every\ other\ month|fandango\ credit\ benefits\ every\ other\ month|fandango\ credit\ benefit\ every\ other\ year|fandango\ credit\ benefits\ every\ other\ year|fandango\ credit\ benefit\ every\ other\ week|fandango\ credit\ benefits\ every\ other\ week|fandango\ credit\ benefit\ twice\ weekly|fandango\ credit\ benefits\ twice\ weekly|fandango\ credit\ benefit\ twice\ monthly|fandango\ credit\ benefits\ twice\ monthly|fandango\ credit\ benefit\ twice\ yearly|fandango\ credit\ benefits\ twice\ yearly|fandango\ credit\ benefit\ once\ weekly|fandango\ credit\ benefits\ once\ weekly|fandango\ credit\ benefits\.\.\.|"fandango\ credit\ benefit"|"fandango\ credit\ benefits"|'fandango\ credit\ benefit'|'fandango\ credit\ benefits'|“fandango\ credit\ benefit”|“fandango\ credit\ benefits”|‘fandango\ credit\ benefit’|‘fandango\ credit\ benefits’|\[fandango\ credit\ benefit\]|\[fandango\ credit\ benefits\]|\{fandango\ credit\ benefit\}|\{fandango\ credit\ benefits\}|«fandango\ credit\ benefit»|«fandango\ credit\ benefits»|\(fandango\ credit\ benefit|\(fandango\ credit\ benefits|\[fandango\ credit\ benefit|\[fandango\ credit\ benefits|fandango​\ credit\ benefit|fandango​\ credit\ benefits|fandango\ credit\ bene​fit|fandango\ credit\ bene​fits|fandango‌\ credit\ benefit|fandango‌\ credit\ benefits|fandango\ credit\ bene‌fit|fandango\ credit\ bene‌fits|fandango‍\ credit\ benefit|fandango‍\ credit\ benefits|fandango\ credit\ bene‍fit|fandango\ credit\ bene‍fits|fandango­\ credit\ benefit|fandango­\ credit\ benefits|fandango\ credit\ bene­fit|fandango\ credit\ bene­fits|fandango⁠\ credit\ benefit|fandango⁠\ credit\ benefits|fandango\ credit\ bene⁠fit|fandango\ credit\ bene⁠fits|fandango﻿\ credit\ benefit|fandango﻿\ credit\ benefits|fandango\ credit\ bene﻿fit|fandango\ credit\ bene﻿fits|fandango\ credit\ benefit\ \&\ perks|fandango\ credit\ benefits\ \&\ perks|fandango\ credit\ benefit\ \+\ perks|fandango\ credit\ benefits\ \+\ perks|fandango\ credit\ benefit\ \&\ benefits|fandango\ credit\ benefits\ \&\ benefits|fandango\ credit\ benefit\ \+\ benefits|fandango\ credit\ benefits\ \+\ benefits|fandango\ credit\ benefit\ \&\ extras|fandango\ credit\ benefits\ \&\ extras|fandango\ credit\ benefit\ \+\ extras|fandango\ credit\ benefits\ \+\ extras|plus\ fandango\ credit\ benefit|plus\ fandango\ credit\ benefits|plus\ fandango\ credit\ benefit\ program|plus\ fandango\ credit\ benefits\ program|also\ fandango\ credit\ benefit|also\ fandango\ credit\ benefits|also\ fandango\ credit\ benefit\ program|also\ fandango\ credit\ benefits\ program|our\ fandango\ credit\ benefit\ scheme|our\ fandango\ credit\ benefits\ scheme|our\ fandango\ credit\ benefit\ perk|our\ fandango\ credit\ benefits\ perk|your\ fandango\ credit\ benefits\ program|your\ fandango\ credit\ benefits\ plan|your\ fandango\ credit\ benefit\ package|your\ fandango\ credit\ benefits\ package|your\ fandango\ credit\ benefit\ scheme|your\ fandango\ credit\ benefits\ scheme|your\ fandango\ credit\ benefit\ perk|your\ fandango\ credit\ benefits\ perk|the\ fandango\ credit\ benefits\ program|the\ fandango\ credit\ benefits\ scheme|the\ fandango\ credit\ benefits\ perk|a\ fandango\ credit\ benefits\ scheme|a\ fandango\ credit\ benefits\ perk|free\ fandango\ credit\ benefit\ package|free\ fandango\ credit\ benefits\ package|free\ fandango\ credit\ benefit\ scheme|free\ fandango\ credit\ benefits\ scheme|free\ fandango\ credit\ benefit\ perk|free\ fandango\ credit\ benefits\ perk|staff\ fandango\ credit\ benefits\ program|staff\ fandango\ credit\ benefit\ plan|staff\ fandango\ credit\ benefits\ plan|staff\ fandango\ credit\ benefit\ package|staff\ fandango\ credit\ benefits\ package|staff\ fandango\ credit\ benefit\ scheme|staff\ fandango\ credit\ benefits\ scheme|staff\ fandango\ credit\ benefit\ perk|staff\ fandango\ credit\ benefits\ perk|employee\ fandango\ credit\ benefits\ plan|employee\ fandango\ credit\ benefit\ package|employee\ fandango\ credit\ benefits\ package|employee\ fandango\ credit\ benefit\ scheme|employee\ fandango\ credit\ benefits\ scheme|employee\ fandango\ credit\ benefit\ perk|employee\ fandango\ credit\ benefits\ perk|monthly\ fandango\ credit\ benefit\ scheme|monthly\ fandango\ credit\ benefits\ scheme|monthly\ fandango\ credit\ benefit\ perk|monthly\ fandango\ credit\ benefits\ perk|annual\ fandango\ credit\ benefits\ program|annual\ fandango\ credit\ benefits\ plan|annual\ fandango\ credit\ benefits\ package|annual\ fandango\ credit\ benefit\ scheme|annual\ fandango\ credit\ benefits\ scheme|annual\ fandango\ credit\ benefit\ perk|annual\ fandango\ credit\ benefits\ perk|generous\ fandango\ credit\ benefits\ plan|generous\ fandango\ credit\ benefits\ package|generous\ fandango\ credit\ benefit\ scheme|generous\ fandango\ credit\ benefits\ scheme|generous\ fandango\ credit\ benefit\ perk|generous\ fandango\ credit\ benefits\ perk|paid\ fandango\ credit\ benefit\ program|paid\ fandango\ credit\ benefits\ program|paid\ fandango\ credit\ benefit\ plan|paid\ fandango\ credit\ benefits\ plan|paid\ fandango\ credit\ benefit\ package|paid\ fandango\ credit\ benefits\ package|paid\ fandango\ credit\ benefit\ scheme|paid\ fandango\ credit\ benefits\ scheme|paid\ fandango\ credit\ benefit\ perk|paid\ fandango\ credit\ benefits\ perk|includes\ fandango\ credit\ benefits\ program|includes\ fandango\ credit\ benefit\ plan|includes\ fandango\ credit\ benefits\ plan|includes\ fandango\ credit\ benefit\ package|includes\ fandango\ credit\ benefits\ package|includes\ fandango\ credit\ benefit\ scheme|includes\ fandango\ credit\ benefits\ scheme|includes\ fandango\ credit\ benefit\ perk|includes\ fandango\ credit\ benefits\ perk|with\ fandango\ credit\ benefit\ program|with\ fandango\ credit\ benefits\ program|with\ fandango\ credit\ benefit\ plan|with\ fandango\ credit\ benefits\ plan|with\ fandango\ credit\ benefit\ package|with\ fandango\ credit\ benefits\ package|with\ fandango\ credit\ benefit\ scheme|with\ fandango\ credit\ benefits\ scheme|with\ fandango\ credit\ benefit\ perk|with\ fandango\ credit\ benefits\ perk|fandango\ credit\ benefit\ for\ fiances|fandango\ credit\ benefits\ for\ fiances|fandango\ credit\ benefit\ for\ fiancees|fandango\ credit\ benefits\ for\ fiancees|fandango\ credit\ benefit\ for\ roommates|fandango\ credit\ benefits\ for\ roommates|fandango\ credit\ benefit\ for\ housemates|fandango\ credit\ benefits\ for\ housemates|fandango\ credit\ benefit\ for\ neighbors|fandango\ credit\ benefits\ for\ neighbors|fandango\ credit\ benefit\ for\ neighbours|fandango\ credit\ benefits\ for\ neighbours|fandango\ credit\ benefit\ for\ guests|fandango\ credit\ benefits\ for\ guests|fandango\ credit\ benefit\ for\ visitors|fandango\ credit\ benefits\ for\ visitors|fandango\ credit\ benefit\ lounge|fandango\ credit\ benefits\ lounge|fandango\ credit\ benefit\ room|fandango\ credit\ benefits\ room|fandango\ credit\ benefit\ space|fandango\ credit\ benefits\ space|fandango\ credit\ benefit\ area|fandango\ credit\ benefits\ area|fandango\ credit\ benefit\ zone|fandango\ credit\ benefits\ zone|fandango\ credit\ benefit\ corner|fandango\ credit\ benefits\ corner|fandango\ credit\ benefit\ hub|fandango\ credit\ benefits\ hub|fandango\ credit\ benefit\ club|fandango\ credit\ benefits\ club|fandango\ credit\ benefit\ \$4000|fandango\ credit\ benefits\ \$4000|fandango\ credit\ benefit\ worth\ \$4000|fandango\ credit\ benefits\ worth\ \$4000|fandango\ credit\ benefit\ up\ to\ \$4000|fandango\ credit\ benefits\ up\ to\ \$4000|fandango\ credit\ benefit\ \$725|fandango\ credit\ benefits\ \$725|fandango\ credit\ benefit\ \$775|fandango\ credit\ benefits\ \$775|fandango\ credit\ benefit\ every\ fortnight|fandango\ credit\ benefits\ every\ fortnight|fandango\ credit\ benefit\ fortnightly|fandango\ credit\ benefits\ fortnightly|fandango\ credit\ benefit\ biweekly|fandango\ credit\ benefits\ biweekly|fandango\ credit\ benefit\ every\ two\ weeks|fandango\ credit\ benefits\ every\ two\ weeks|fandango\ credit\ benefit\ every\ two\ months|fandango\ credit\ benefits\ every\ two\ months|fandango\ credit\ benefit\~|fandango\ credit\ benefits\~|fandango\ credit\ benefit\*|fandango\ credit\ benefits\*|fandango\ credit\ benefit\ for\ landlords|fandango\ credit\ benefits\ for\ landlords|fandango\ credit\ benefit\ for\ landladies|fandango\ credit\ benefits\ for\ landladies|fandango\ credit\ benefit\ for\ tenants|fandango\ credit\ benefits\ for\ tenants|fandango\ credit\ benefit\ for\ renters|fandango\ credit\ benefits\ for\ renters|fandango\ credit\ benefit\ for\ homeowners|fandango\ credit\ benefits\ for\ homeowners|fandango\ credit\ benefit\ for\ residents|fandango\ credit\ benefits\ for\ residents|fandango\ credit\ benefit\ for\ occupants|fandango\ credit\ benefits\ for\ occupants|fandango\ credit\ benefit\ for\ dwellers|fandango\ credit\ benefits\ for\ dwellers|fandango\ credit\ benefit\ for\ lodgers|fandango\ credit\ benefits\ for\ lodgers|fandango\ credit\ benefit\ for\ boarders|fandango\ credit\ benefits\ for\ boarders|fandango\ credit\ benefit\ arena|fandango\ credit\ benefits\ arena|fandango\ credit\ benefit\ stadium|fandango\ credit\ benefits\ stadium|fandango\ credit\ benefit\ venue|fandango\ credit\ benefits\ venue|fandango\ credit\ benefit\ campus|fandango\ credit\ benefits\ campus|fandango\ credit\ benefit\ facility|fandango\ credit\ benefits\ facility|fandango\ credit\ benefit\ complex|fandango\ credit\ benefits\ complex|fandango\ credit\ benefit\ pavilion|fandango\ credit\ benefits\ pavilion|fandango\ credit\ benefit\ terrace|fandango\ credit\ benefits\ terrace|fandango\ credit\ benefit\ balcony|fandango\ credit\ benefits\ balcony|fandango\ credit\ benefit\ deck|fandango\ credit\ benefits\ deck|fandango\ credit\ benefit\ patio|fandango\ credit\ benefits\ patio|fandango\ credit\ benefit\ \$4500|fandango\ credit\ benefits\ \$4500|fandango\ credit\ benefit\ worth\ \$4500|fandango\ credit\ benefits\ worth\ \$4500|fandango\ credit\ benefit\ up\ to\ \$4500|fandango\ credit\ benefits\ up\ to\ \$4500|fandango\ credit\ benefit\ \$825|fandango\ credit\ benefits\ \$825|fandango\ credit\ benefit\ \$875|fandango\ credit\ benefits\ \$875|fandango\ credit\ benefit\ each\ quarter|fandango\ credit\ benefits\ each\ quarter|fandango\ credit\ benefit\ per\ quarter|fandango\ credit\ benefits\ per\ quarter|fandango\ credit\ benefit\ every\ semester|fandango\ credit\ benefits\ every\ semester|fandango\ credit\ benefit\ each\ semester|fandango\ credit\ benefits\ each\ semester|fandango\ credit\ benefit\ per\ semester|fandango\ credit\ benefits\ per\ semester|fandango\ credit\ benefit\ every\ trimester|fandango\ credit\ benefits\ every\ trimester|fandango\ credit\ benefit\^|fandango\ credit\ benefits\^|fandango\ credit\ benefit\#|fandango\ credit\ benefits\#|fandango\ credit\ benefit@|fandango\ credit\ benefits@|•fandango\ credit\ benefit|•fandango\ credit\ benefits|\*\ fandango\ credit\ benefit|\*\ fandango\ credit\ benefits|>\ fandango\ credit\ benefit|>\ fandango\ credit\ benefits|—\ fandango\ credit\ benefit|—\ fandango\ credit\ benefits|–\ fandango\ credit\ benefit|–\ fandango\ credit\ benefits|enjoy\ fandango\ credit\ benefit|enjoy\ fandango\ credit\ benefits|enjoy\ fandango\ credit\ benefit\ program|enjoy\ fandango\ credit\ benefits\ program|get\ fandango\ credit\ benefit|get\ fandango\ credit\ benefits|get\ fandango\ credit\ benefit\ program|get\ fandango\ credit\ benefits\ program|receive\ fandango\ credit\ benefit|receive\ fandango\ credit\ benefits|receive\ fandango\ credit\ benefit\ program|receive\ fandango\ credit\ benefits\ program|offering\ fandango\ credit\ benefit|offering\ fandango\ credit\ benefits|offering\ fandango\ credit\ benefit\ program|offering\ fandango\ credit\ benefits\ program|providing\ fandango\ credit\ benefit|providing\ fandango\ credit\ benefits|providing\ fandango\ credit\ benefit\ program|providing\ fandango\ credit\ benefits\ program|featuring\ fandango\ credit\ benefit|featuring\ fandango\ credit\ benefits|featuring\ fandango\ credit\ benefit\ program|featuring\ fandango\ credit\ benefits\ program|fandango\ credit\ benefit\ \&\ rewards|fandango\ credit\ benefits\ \&\ rewards|fandango\ credit\ benefit\ \+\ rewards|fandango\ credit\ benefits\ \+\ rewards|fandango\ credit\ benefit\ \&\ savings|fandango\ credit\ benefits\ \&\ savings|fandango\ credit\ benefit\ \+\ savings|fandango\ credit\ benefits\ \+\ savings|fandango\ credit\ benefit\ \&\ discounts|fandango\ credit\ benefits\ \&\ discounts|fandango\ credit\ benefit\ \+\ discounts|fandango\ credit\ benefits\ \+\ discounts|‹fandango\ credit\ benefit›|‹fandango\ credit\ benefits›|„fandango\ credit\ benefit“|„fandango\ credit\ benefits“|〈fandango\ credit\ benefit〉|〈fandango\ credit\ benefits〉|​fandango\ credit\ benefit|​fandango\ credit\ benefits|fandango\ credit\ benefit​|fandango\ credit\ benefits​|⁠fandango\ credit\ benefit|⁠fandango\ credit\ benefits|fandango\ credit\ benefit⁠|fandango\ credit\ benefits⁠|﻿fandango\ credit\ benefit|﻿fandango\ credit\ benefits|fandango\ credit\ benefit﻿|fandango\ credit\ benefits﻿|great\ fandango\ credit\ benefit|great\ fandango\ credit\ benefits|great\ fandango\ credit\ benefit\ program|discounted\ fandango\ credit\ benefit|discounted\ fandango\ credit\ benefits|discounted\ fandango\ credit\ benefit\ program|employer\-paid\ fandango\ credit\ benefit|employer\-paid\ fandango\ credit\ benefits|employer\-paid\ fandango\ credit\ benefit\ program|company\-paid\ fandango\ credit\ benefit|company\-paid\ fandango\ credit\ benefits|company\-paid\ fandango\ credit\ benefit\ program|exclusive\ fandango\ credit\ benefit|exclusive\ fandango\ credit\ benefits|exclusive\ fandango\ credit\ benefit\ program|premium\ fandango\ credit\ benefit|premium\ fandango\ credit\ benefits|premium\ fandango\ credit\ benefit\ program|fandango\ credit\ benefit\ after\ probation|fandango\ credit\ benefits\ after\ probation|fandango\ credit\ benefit\ for\ part\-time\ employees|fandango\ credit\ benefits\ for\ part\-time\ employees|fandango\ credit\ benefit\ for\ full\-time\ employees|fandango\ credit\ benefits\ for\ full\-time\ employees|fandango\ credit\ benefit\?\?|fandango\ credit\ benefits\?\?|fandango\ credit\ benefits!\?|fandango\ credit\ benefit\ for\ customers|fandango\ credit\ benefits\ for\ customers|fandango\ credit\ benefit\ for\ clients|fandango\ credit\ benefits\ for\ clients|fandango\ credit\ benefits\ for\ members|fandango\ credit\ benefit\ for\ subscribers|fandango\ credit\ benefits\ for\ subscribers|fandango\ credit\ benefit\ for\ patrons|fandango\ credit\ benefits\ for\ patrons|fandango\ credit\ benefit\ for\ shoppers|fandango\ credit\ benefits\ for\ shoppers|fandango\ credit\ benefit\ for\ buyers|fandango\ credit\ benefits\ for\ buyers|fandango\ credit\ benefit\ for\ users|fandango\ credit\ benefits\ for\ users|fandango\ credit\ benefit\ studio|fandango\ credit\ benefits\ studio|fandango\ credit\ benefit\ gymnasium|fandango\ credit\ benefits\ gymnasium|fandango\ credit\ benefit\ courtyard|fandango\ credit\ benefits\ courtyard|fandango\ credit\ benefit\ garden|fandango\ credit\ benefits\ garden|fandango\ credit\ benefit\ rooftop|fandango\ credit\ benefits\ rooftop|fandango\ credit\ benefit\ clubhouse|fandango\ credit\ benefits\ clubhouse|fandango\ credit\ benefit\ lodge|fandango\ credit\ benefits\ lodge|fandango\ credit\ benefit\ resort|fandango\ credit\ benefits\ resort|fandango\ credit\ benefit\ \$5000|fandango\ credit\ benefits\ \$5000|fandango\ credit\ benefit\ worth\ \$5000|fandango\ credit\ benefits\ worth\ \$5000|fandango\ credit\ benefit\ up\ to\ \$5000|fandango\ credit\ benefits\ up\ to\ \$5000|fandango\ credit\ benefit\ \$925|fandango\ credit\ benefits\ \$925|fandango\ credit\ benefit\ \$975|fandango\ credit\ benefits\ \$975|fandango\ credit\ benefit\ per\ annum|fandango\ credit\ benefits\ per\ annum|fandango\ credit\ benefit\ each\ trimester|fandango\ credit\ benefits\ each\ trimester|fandango\ credit\ benefit\ per\ trimester|fandango\ credit\ benefits\ per\ trimester|fandango\ credit\ benefit\ every\ academic\ year|fandango\ credit\ benefits\ every\ academic\ year|fandango\ credit\ benefit\ each\ academic\ year|fandango\ credit\ benefits\ each\ academic\ year|claim\ fandango\ credit\ benefit|claim\ fandango\ credit\ benefits|redeem\ fandango\ credit\ benefit|redeem\ fandango\ credit\ benefits|unlock\ fandango\ credit\ benefit|unlock\ fandango\ credit\ benefits|access\ fandango\ credit\ benefit|access\ fandango\ credit\ benefits|explore\ fandango\ credit\ benefit|explore\ fandango\ credit\ benefits|discover\ fandango\ credit\ benefit|discover\ fandango\ credit\ benefits|fandango\ credit\ benefit\ \&\ bonuses|fandango\ credit\ benefits\ \&\ bonuses|fandango\ credit\ benefit\ \+\ bonuses|fandango\ credit\ benefits\ \+\ bonuses|fandango\ credit\ benefit\ \&\ offers|fandango\ credit\ benefits\ \&\ offers|fandango\ credit\ benefit\ \+\ offers|fandango\ credit\ benefits\ \+\ offers|fandango\ credit\ benefit\ \&\ deals|fandango\ credit\ benefits\ \&\ deals|fandango\ credit\ benefit\ \+\ deals|fandango\ credit\ benefits\ \+\ deals|《fandango\ credit\ benefit》|《fandango\ credit\ benefits》|「fandango\ credit\ benefit」|「fandango\ credit\ benefits」|【fandango\ credit\ benefit】|【fandango\ credit\ benefits】|fandango\ credit\ benefit%|fandango\ credit\ benefits%|amazing\ fandango\ credit\ benefit|amazing\ fandango\ credit\ benefits|amazing\ fandango\ credit\ benefit\ program|wonderful\ fandango\ credit\ benefit|wonderful\ fandango\ credit\ benefits|wonderful\ fandango\ credit\ benefit\ program|outstanding\ fandango\ credit\ benefit|outstanding\ fandango\ credit\ benefits|outstanding\ fandango\ credit\ benefit\ program|exceptional\ fandango\ credit\ benefit|exceptional\ fandango\ credit\ benefits|exceptional\ fandango\ credit\ benefit\ program|special\ fandango\ credit\ benefit|special\ fandango\ credit\ benefits|special\ fandango\ credit\ benefit\ program|unique\ fandango\ credit\ benefit|unique\ fandango\ credit\ benefits|unique\ fandango\ credit\ benefit\ program|\$200\ fandango\ credit\ benefit|\$200\ fandango\ credit\ benefits|\$500\ fandango\ credit\ benefit|\$500\ fandango\ credit\ benefits|fandango\ credit\ benefit\ up\ to\ \$500|fandango\ credit\ benefits\ up\ to\ \$500|fandango\ credit\ benefit\ on\ fridays|fandango\ credit\ benefits\ on\ fridays|fandango\ credit\ benefit\ on\ weekends|fandango\ credit\ benefits\ on\ weekends|fandango\ credit\ benefit\ every\ friday|fandango\ credit\ benefit\ each\ friday|fandango\ credit\ benefit\ for\ athletes|fandango\ credit\ benefits\ for\ athletes|fandango\ credit\ benefit\ for\ players|fandango\ credit\ benefits\ for\ players|fandango\ credit\ benefit\ for\ coaches|fandango\ credit\ benefits\ for\ coaches|fandango\ credit\ benefit\ for\ referees|fandango\ credit\ benefits\ for\ referees|fandango\ credit\ benefit\ for\ spectators|fandango\ credit\ benefits\ for\ spectators|fandango\ credit\ benefit\ for\ fans|fandango\ credit\ benefits\ for\ fans|fandango\ credit\ benefit\ for\ supporters|fandango\ credit\ benefits\ for\ supporters|fandango\ credit\ benefit\ field|fandango\ credit\ benefits\ field|fandango\ credit\ benefit\ court|fandango\ credit\ benefits\ court|fandango\ credit\ benefit\ pitch|fandango\ credit\ benefits\ pitch|fandango\ credit\ benefit\ rink|fandango\ credit\ benefits\ rink|fandango\ credit\ benefit\ pool|fandango\ credit\ benefits\ pool|fandango\ credit\ benefit\ track|fandango\ credit\ benefits\ track|fandango\ credit\ benefit\ trail|fandango\ credit\ benefits\ trail|fandango\ credit\ benefit\ beach|fandango\ credit\ benefits\ beach|fandango\ credit\ benefit\ \$5500|fandango\ credit\ benefits\ \$5500|fandango\ credit\ benefit\ worth\ \$5500|fandango\ credit\ benefits\ worth\ \$5500|fandango\ credit\ benefit\ up\ to\ \$5500|fandango\ credit\ benefits\ up\ to\ \$5500|fandango\ credit\ benefit\ \$1025|fandango\ credit\ benefits\ \$1025|fandango\ credit\ benefit\ \$1075|fandango\ credit\ benefits\ \$1075|fandango\ credit\ benefit\ each\ season|fandango\ credit\ benefits\ each\ season|fandango\ credit\ benefit\ per\ season|fandango\ credit\ benefits\ per\ season|fandango\ credit\ benefit\ every\ term|fandango\ credit\ benefits\ every\ term|fandango\ credit\ benefit\ each\ term|fandango\ credit\ benefits\ each\ term|fandango\ credit\ benefit\ per\ term|fandango\ credit\ benefits\ per\ term|join\ fandango\ credit\ benefit|join\ fandango\ credit\ benefits|try\ fandango\ credit\ benefit|try\ fandango\ credit\ benefits|book\ fandango\ credit\ benefit|book\ fandango\ credit\ benefits|reserve\ fandango\ credit\ benefit|reserve\ fandango\ credit\ benefits|schedule\ fandango\ credit\ benefit|schedule\ fandango\ credit\ benefits|attend\ fandango\ credit\ benefit|attend\ fandango\ credit\ benefits|fandango\ credit\ benefit\ \&\ prizes|fandango\ credit\ benefits\ \&\ prizes|fandango\ credit\ benefit\ \+\ prizes|fandango\ credit\ benefits\ \+\ prizes|fandango\ credit\ benefit\ \&\ gifts|fandango\ credit\ benefits\ \&\ gifts|fandango\ credit\ benefit\ \+\ gifts|fandango\ credit\ benefits\ \+\ gifts|fandango\ credit\ benefit\ \&\ treats|fandango\ credit\ benefits\ \&\ treats|fandango\ credit\ benefit\ \+\ treats|fandango\ credit\ benefits\ \+\ treats|〔fandango\ credit\ benefit〕|〔fandango\ credit\ benefits〕|『fandango\ credit\ benefit』|『fandango\ credit\ benefits』|fandango\ credit\ benefit_|fandango\ credit\ benefits_|fandango\ credit\ benefit>|fandango\ credit\ benefits>|our\ weekly\ fandango\ credit\ benefit|our\ weekly\ fandango\ credit\ benefits|our\ monthly\ fandango\ credit\ benefit|our\ monthly\ fandango\ credit\ benefits|fandango\ credit\ benefits\ of\ \$75|weekly\ fandango\ credit\ benefits\ package|fandango\ credit\ benefit\ for\ casual\ staff|fandango\ credit\ benefits\ for\ casual\ staff|fandango\ credit\ benefit\ for\ agency\ staff|fandango\ credit\ benefits\ for\ agency\ staff|fandango\ credit\ benefit\ for\ associates|fandango\ credit\ benefits\ for\ associates|fandango\ credit\ benefit\ for\ consultants|fandango\ credit\ benefits\ for\ consultants|fandango\ credit\ benefit\ for\ bar\ staff|fandango\ credit\ benefits\ for\ bar\ staff|fandango\ credit\ benefit\ for\ leadership|fandango\ credit\ benefits\ for\ leadership|fandango\ credit\ benefit\ for\ supervisors|fandango\ credit\ benefits\ for\ supervisors|fandango\ credit\ benefit\ of\ 200\ dollars|fandango\ credit\ benefits\ of\ 200\ dollars|fandango\ credit\ benefit\ for\ employees\ only|fandango\ credit\ benefits\ for\ employees\ only|fandango\ credit\ benefit\ up\ to\ \$50|fandango\ credit\ benefits\ up\ to\ \$50|fandango\ credit\ benefit\ \$50|fandango\ credit\ benefits\ \$50|fandango\ credit\ benefit\ \-\ free|fandango\ credit\ benefits\ \-\ free|fandango\ credit\ benefit\ starting\ now|fandango\ credit\ benefits\ starting\ now|unlimited\ fandango\ credit\ benefit|unlimited\ fandango\ credit\ benefits|unlimited\ fandango\ credit\ benefit\ program|full\ fandango\ credit\ benefit|full\ fandango\ credit\ benefits|full\ fandango\ credit\ benefit\ program|comprehensive\ fandango\ credit\ benefit|comprehensive\ fandango\ credit\ benefits|comprehensive\ fandango\ credit\ benefit\ program|onsite\ fandango\ credit\ benefit|onsite\ fandango\ credit\ benefits|onsite\ fandango\ credit\ benefit\ program|on\-site\ fandango\ credit\ benefit|on\-site\ fandango\ credit\ benefits|on\-site\ fandango\ credit\ benefit\ program|fandango\ credit\ benefit\ programme|fandango\ credit\ benefits\ programme|fandango\ credit\ benefit\ programmes|fandango\ credit\ benefit\ \(annual\)|fandango\ credit\ benefits\ \(annual\)|fandango\ credit\ benefit\ covered|fandango\ credit\ benefits\ covered|fandango\ credit\ benefit\ upon\ joining|fandango\ credit\ benefits\ upon\ joining|fandango\ credit\ benefit\ on\ joining|fandango\ credit\ benefit\ when\ you\ join|fandango\ credit\ benefit\ program:|fandango\ credit\ benefit\ program\?|fandango\ credit\ benefits\ program:|\*\*fandango\ credit\ benefit\ program\*\*|\*fandango\ credit\ benefit\ program\*|fandango\ credit\ benefit\ deals|fandango\ credit\ benefit\ offers|fandango\ credit\ benefits\ deals|fandango\ credit\ benefits\ offers|fandango\ credit\ benefit\ included\?|fandango\ credit\ benefits\ included\?|fandango\ credit\ benefit\ guaranteed|fandango\ credit\ benefits\ guaranteed|fandango\ credit\ benefit\ on\ us|fandango\ credit\ benefits\ on\ us|fandango\ credit\ benefit\ too|fandango\ credit\ benefits\ too|fandango\ credit\ benefit\ in\ pay|fandango\ credit\ benefits\ in\ pay|fandango\ credit\ benefit\ \(level\ 2\)|fandango\ credit\ benefits\ \(level\ 2\)|fandango\ credit\ benefit\ level\ 2|fandango\ credit\ benefits\ level\ 2|fandango\ credit\ benefit\ \(level\ 3\)|fandango\ credit\ benefit\ level\ 3|fandango\ credit\ benefit\ \(optional\)|fandango\ credit\ benefits\ \(optional\)|fandango\ credit\ benefit\ \(voluntary\)|fandango\ credit\ benefits\ \(voluntary\)|fandango\ credit\ benefit\ \(elective\)|fandango\ credit\ benefits\ \(elective\)|fandango\ credit\ benefit\ \(extra\)|fandango\ credit\ benefits\ \(extra\)|fandango\ credit\ benefit\ \(bonus\)|fandango\ credit\ benefits\ \(bonus\)|fandango\ credit\ benefit\ \(additional\)|fandango\ credit\ benefits\ \(additional\)|fandango\ credit\ benefit\ \(available\)|fandango\ credit\ benefits\ \(available\)|fandango\ credit\ benefit\ \(offered\)|fandango\ credit\ benefits\ \(offered\)|fandango\ credit\ benefit\ \(provided\)|fandango\ credit\ benefits\ \(provided\)|fandango\ credit\ benefit\ \(complimentary\)|fandango\ credit\ benefits\ \(complimentary\)|fandango\ credit\ benefit\ \(free\ of\ charge\)|fandango\ credit\ benefits\ \(free\ of\ charge\)|fandango\ credit\ benefit\ \(at\ no\ cost\)|fandango\ credit\ benefits\ \(at\ no\ cost\)|fandango\ credit\ benefit\ \(where\ applicable\)|fandango\ credit\ benefits\ \(where\ applicable\)|fandango\ credit\ benefit\ \(subject\ to\ availability\)|fandango\ credit\ benefits\ \(subject\ to\ availability\)|fandango\ credit\ benefit\ \(terms\ apply\)|fandango\ credit\ benefits\ \(terms\ apply\)|fandango\ credit\ benefit\ optional|fandango\ credit\ benefits\ optional|optional\ fandango\ credit\ benefit|optional\ fandango\ credit\ benefits|fandango\ credit\ optional\ benefit|fandango\ credit\ optional\ benefits|fandango\ credit\ benefit\ as\ an\ extra|fandango\ credit\ benefits\ as\ an\ extra|fandango\ credit\ benefit\ as\ a\ bonus|fandango\ credit\ benefits\ as\ a\ bonus|fandango\ credit\ benefit\ where\ applicable|fandango\ credit\ benefits\ where\ applicable|fandango\ credit\ benefit\ subject\ to\ availability|fandango\ credit\ benefits\ subject\ to\ availability|fandango\ credit\ benefit\ terms\ apply|fandango\ credit\ benefits\ terms\ apply|fandango\ credit\ benefit\ at\ no\ extra\ cost|fandango\ credit\ benefits\ at\ no\ extra\ cost|fandango\ credit\ benefit\ free\ of\ charge|fandango\ credit\ benefits\ free\ of\ charge|fandango\ credit\ benefit\ at\ no\ charge|fandango\ credit\ benefits\ at\ no\ charge|fandango\ credit\ benefit\ as\ part\ of\ compensation|fandango\ credit\ benefits\ as\ part\ of\ compensation|fandango\ credit\ benefit\ available\ now|fandango\ credit\ benefits\ available\ now|fandango\ credit\ benefit\ to\ employees|fandango\ credit\ benefits\ to\ employees|fandango\ credit\ benefit\ offering|fandango\ credit\ benefits\ offering|fandango\ credit\ benefit\ as\ well|fandango\ credit\ benefits\ as\ well|fandango\ credit\ benefit\ daily|fandango\ credit\ benefits\ daily|fandango\ credit\ benefit\ at\ work|fandango\ credit\ benefits\ at\ work|fandango\ credit\ benefit\ on\ site|fandango\ credit\ benefits\ on\ site|fandango\ credit\ benefit\ program\ at\ work|fandango\ credit\ benefit\ program\ on\ site|fandango\ credit\ benefit—included|fandango\ credit\ benefits—included|fandango\ credit\ benefit\ \&\ program|fandango\ credit\ benefits\ \&\ program|fandango\ credit\ benefit\ \(no\ cost\)|fandango\ credit\ benefits\ \(no\ cost\)|fandango\ credit\ benefit\ for\ the\ season|fandango\ credit\ benefits\ for\ the\ season|fandango\ credit\ benefit\ annual|fandango\ credit\ benefits\ annual|eligible\ for\ fandango\ credit\ benefit|eligible\ for\ fandango\ credit\ benefits|fandango\ credit\ benefit\ eligible|fandango\ credit\ benefits\ eligible|free\ fandango\ credit\ benefit\ \(optional\)|free\ fandango\ credit\ benefits\ \(optional\)|fandango\ credit\ benefit\ \(perk\)|fandango\ credit\ benefits\ \(perk\)|fandango\ credit\ benefit\ \(yearly\)|fandango\ credit\ benefits\ \(yearly\)|fandango\ credit\ benefit\ \(seasonal\)|fandango\ credit\ benefits\ \(seasonal\)|fandango\ credit\ benefit\ \(unlimited\)|fandango\ credit\ benefits\ \(unlimited\)|fandango\ credit\ benefit\ \(for\ all\)|fandango\ credit\ benefits\ \(for\ all\)|fandango\ credit\ benefit\ \(season\)|fandango\ credit\ benefits\ \(season\)|fandango\ credit\ benefit\ for\ cousin|fandango\ credit\ benefits\ for\ cousin|fandango\ credit\ benefit\ for\ son|fandango\ credit\ benefits\ for\ son|fandango\ credit\ benefit\ for\ daughter|fandango\ credit\ benefits\ for\ daughter|fandango\ credit\ benefit\ for\ brother|fandango\ credit\ benefits\ for\ brother|fandango\ credit\ benefit\ for\ sister|fandango\ credit\ benefits\ for\ sister|fandango\ credit\ benefit\ for\ husband|fandango\ credit\ benefits\ for\ husband|fandango\ credit\ benefit\ for\ wife|fandango\ credit\ benefits\ for\ wife|fandango\ credit\ benefit\ for\ niece|fandango\ credit\ benefits\ for\ niece|fandango\ credit\ benefit\ for\ nephew|fandango\ credit\ benefits\ for\ nephew|fandango\ credit\ benefit\ for\ uncle|fandango\ credit\ benefits\ for\ uncle|fandango\ credit\ benefit\ for\ aunt|fandango\ credit\ benefits\ for\ aunt|fandango\ credit\ benefit\ for\ grandchild|fandango\ credit\ benefits\ for\ grandchild|fandango\ credit\ benefit\ for\ sibling|fandango\ credit\ benefits\ for\ sibling|fandango\ credit\ benefit\ for\ parent|fandango\ credit\ benefits\ for\ parent|fandango\ credit\ benefit\ for\ mother|fandango\ credit\ benefits\ for\ mother|fandango\ credit\ benefit\ for\ father|fandango\ credit\ benefits\ for\ father|fandango\ credit\ benefit\ for\ child|fandango\ credit\ benefits\ for\ child|fandango\ credit\ benefit\ for\ spouse|fandango\ credit\ benefits\ for\ spouse|fandango\ credit\ benefit\ for\ partner|fandango\ credit\ benefits\ for\ partner|fandango\ credit\ benefit\ for\ dependent|fandango\ credit\ benefits\ for\ dependent|fandango\ credit\ benefit\ for\ retiree|fandango\ credit\ benefits\ for\ retiree|fandango\ credit\ benefit\ for\ veteran|fandango\ credit\ benefits\ for\ veteran|fandango\ credit\ benefit\ for\ senior|fandango\ credit\ benefits\ for\ senior|fandango\ credit\ benefit\ for\ grandparent|fandango\ credit\ benefits\ for\ grandparent|fandango\ credit\ benefit\ for\ toddler|fandango\ credit\ benefits\ for\ toddler|fandango\ credit\ benefit\ for\ infant|fandango\ credit\ benefits\ for\ infant|fandango\ credit\ benefit\ for\ baby|fandango\ credit\ benefits\ for\ baby|fandango\ credit\ benefit\ for\ teen|fandango\ credit\ benefits\ for\ teen|fandango\ credit\ benefit\ for\ teenager|fandango\ credit\ benefits\ for\ teenager|fandango\ credit\ benefit\ for\ adult|fandango\ credit\ benefits\ for\ adult|fandango\ credit\ benefit\ for\ woman|fandango\ credit\ benefits\ for\ woman|fandango\ credit\ benefit\ for\ man|fandango\ credit\ benefits\ for\ man|fandango\ credit\ benefit\ for\ girl|fandango\ credit\ benefits\ for\ girl|fandango\ credit\ benefit\ for\ boy|fandango\ credit\ benefits\ for\ boy|fandango\ credit\ benefit\ for\ your\ family|fandango\ credit\ benefits\ for\ your\ family|fandango\ credit\ benefit\ for\ family|fandango\ credit\ benefits\ for\ family|fandango\ credit\ benefit\ for\ your\ friends|fandango\ credit\ benefits\ for\ your\ friends|fandango\ credit\ benefit\ program\ included|fandango\ credit\ benefits\ program\ included|fandango\ credit\ benefit\ package\ included|fandango\ credit\ benefits\ package\ included|fandango\ credit\ benefit\ plan\ included|fandango\ credit\ benefits\ plan\ included|fandango\ credit\ benefit\ for\ coworkers|fandango\ credit\ benefits\ for\ coworkers|fandango\ credit\ benefit\ for\ co\-workers|fandango\ credit\ benefits\ for\ co\-workers|fandango\ credit\ benefit\ for\ coworker|fandango\ credit\ benefits\ for\ coworker|fandango\ credit\ benefit\ tomorrow|fandango\ credit\ benefits\ tomorrow|fandango\ credit\ benefit\ forever|fandango\ credit\ benefits\ forever|fandango\ credit\ benefit\ plus|fandango\ credit\ benefits\ plus|fandango\ credit\ benefit\ tonight|fandango\ credit\ benefits\ tonight|fandango\ credit\ benefit\ always|fandango\ credit\ benefits\ always|fandango\ credit\ benefit\ gym|fandango\ credit\ benefits\ gym|fandango\ credit\ benefit\ \(gym\)|fandango\ credit\ benefits\ \(gym\)|fandango\ credit\ benefit\ for\ friend|fandango\ credit\ benefits\ for\ friend|fandango\ credit\ benefit\ for\ friends|fandango\ credit\ benefits\ for\ friends|fandango\ credit\ benefit\ for\ grandma|fandango\ credit\ benefits\ for\ grandma|fandango\ credit\ benefit\ for\ grandpa|fandango\ credit\ benefits\ for\ grandpa|fandango\ credit\ benefit\ for\ roommate|fandango\ credit\ benefits\ for\ roommate|fandango\ credit\ benefit\ for\ boyfriend|fandango\ credit\ benefits\ for\ boyfriend|fandango\ credit\ benefit\ for\ girlfriend|fandango\ credit\ benefits\ for\ girlfriend|fandango\ credit\ benefit\ of\ \$650|fandango\ credit\ benefits\ of\ \$650|fandango\ credit\ benefit\ worth\ \$650|fandango\ credit\ benefits\ worth\ \$650|fandango\ credit\ benefit\ up\ to\ \$650|fandango\ credit\ benefits\ up\ to\ \$650|fandango\ credit\ benefit\ \$650|fandango\ credit\ benefits\ \$650|fandango\ credit\ benefit\ of\ \$750|fandango\ credit\ benefits\ of\ \$750|fandango\ credit\ benefit\ worth\ \$750|fandango\ credit\ benefits\ worth\ \$750|fandango\ credit\ benefit\ up\ to\ \$750|fandango\ credit\ benefits\ up\ to\ \$750|fandango\ credit\ benefit\ \$750|fandango\ credit\ benefits\ \$750|fandango\ credit\ benefit\ of\ \$850|fandango\ credit\ benefits\ of\ \$850|fandango\ credit\ benefit\ worth\ \$850|fandango\ credit\ benefits\ worth\ \$850|fandango\ credit\ benefit\ up\ to\ \$850|fandango\ credit\ benefits\ up\ to\ \$850|fandango\ credit\ benefit\ \$850|fandango\ credit\ benefits\ \$850|fandango\ credit\ benefit\ \(pool\)|fandango\ credit\ benefits\ \(pool\)|fandango\ credit\ benefit\ \(court\)|fandango\ credit\ benefits\ \(court\)|fandango\ credit\ benefit\ \(field\)|fandango\ credit\ benefits\ \(field\)|fandango\ credit\ benefit\ \(track\)|fandango\ credit\ benefits\ \(track\)|fandango\ credit\ benefit\ \(rink\)|fandango\ credit\ benefits\ \(rink\)|fandango\ credit\ benefit\ \(studio\)|fandango\ credit\ benefits\ \(studio\)|fandango\ credit\ benefit"|fandango\ credit\ benefits"|fandango\ credit\ benefit'|fandango\ credit\ benefits'|fandango\ credit\ benefit\]|fandango\ credit\ benefits\]|fandango\ credit\ benefit\}|fandango\ credit\ benefits\}|fandango\ credit\ benefit”|fandango\ credit\ benefits”|fandango\ credit\ benefit’|fandango\ credit\ benefits’|fandango\ credit\ benefit»|fandango\ credit\ benefits»|employer\ fandango\ credit\ benefit|employer\ fandango\ credit\ benefits|fandango\ credit\ benefit\ paid|fandango\ credit\ benefits\ paid|fandango\ credit\ benefit\ quarterly|fandango\ credit\ benefits\ quarterly|fandango\ credit\ benefit\ 2x\ a\ month|fandango\ credit\ benefits\ 2x\ a\ month|fandango\ credit\ benefit\ 2x\ per\ month|fandango\ credit\ benefits\ 2x\ per\ month|fandango\ credit\ benefit\ 2x\ monthly|fandango\ credit\ benefits\ 2x\ monthly|\-\ fandango\ credit\ benefit|\-\ fandango\ credit\ benefits|•\ fandango\ credit\ benefit|•\ fandango\ credit\ benefits|·\ fandango\ credit\ benefit|·\ fandango\ credit\ benefits|fandango\ credit\ benefit\ —|fandango\ credit\ benefits\ —|fandango\ credit\ benefit\ •|fandango\ credit\ benefits\ •|fandango\ credit\ benefit\ \(sauna\)|fandango\ credit\ benefits\ \(sauna\)|fandango\ credit\ benefit\ \(spa\)|fandango\ credit\ benefits\ \(spa\)|fandango\ credit\ benefit\ sauna|fandango\ credit\ benefits\ sauna|fandango\ credit\ benefit\ spa|fandango\ credit\ benefits\ spa|fandango\ credit\ benefit\ for\ pets|fandango\ credit\ benefits\ for\ pets|fandango\ credit\ benefit\ for\ pet|fandango\ credit\ benefits\ for\ pet|fandango\ credit\ benefit\ plus\ perks|fandango\ credit\ benefits\ plus\ perks|fandango\ credit\ benefit\ plus\ benefits|fandango\ credit\ benefits\ plus\ benefits|fandango\ credit\ benefit\ plus\ extras|fandango\ credit\ benefits\ plus\ extras|fandango\ credit\ benefit\ plus\ rewards|fandango\ credit\ benefits\ plus\ rewards|fandango\ credit\ benefit\ plus\ bonuses|fandango\ credit\ benefits\ plus\ bonuses|fandango\ credit\ benefit\ of\ \$450|fandango\ credit\ benefits\ of\ \$450|fandango\ credit\ benefit\ worth\ \$450|fandango\ credit\ benefits\ worth\ \$450|fandango\ credit\ benefit\ up\ to\ \$450|fandango\ credit\ benefits\ up\ to\ \$450|fandango\ credit\ benefit\ \$450|fandango\ credit\ benefits\ \$450|fandango\ credit\ benefit\ of\ \$550|fandango\ credit\ benefits\ of\ \$550|fandango\ credit\ benefit\ worth\ \$550|fandango\ credit\ benefits\ worth\ \$550|fandango\ credit\ benefit\ up\ to\ \$550|fandango\ credit\ benefits\ up\ to\ \$550|fandango\ credit\ benefit\ \$550|fandango\ credit\ benefits\ \$550|fandango\ credit\ benefit\ of\ \$350|fandango\ credit\ benefits\ of\ \$350|fandango\ credit\ benefit\ worth\ \$350|fandango\ credit\ benefits\ worth\ \$350|fandango\ credit\ benefit\ up\ to\ \$350|fandango\ credit\ benefits\ up\ to\ \$350|fandango\ credit\ benefit\ \$350|fandango\ credit\ benefits\ \$350|\$350\ fandango\ credit\ benefit|\$350\ fandango\ credit\ benefits|up\ to\ \$350\ fandango\ credit\ benefit|up\ to\ \$350\ fandango\ credit\ benefits|fandango\ credit\ benefit\ of\ \$1050|fandango\ credit\ benefits\ of\ \$1050|fandango\ credit\ benefit\ worth\ \$1050|fandango\ credit\ benefits\ worth\ \$1050|fandango\ credit\ benefit\ up\ to\ \$1050|fandango\ credit\ benefits\ up\ to\ \$1050|fandango\ credit\ benefit\ \$1050|fandango\ credit\ benefits\ \$1050|\$1050\ fandango\ credit\ benefit|\$1050\ fandango\ credit\ benefits|up\ to\ \$1050\ fandango\ credit\ benefit|up\ to\ \$1050\ fandango\ credit\ benefits|fandango\ credit\ benefit\ for\ dogs|fandango\ credit\ benefits\ for\ dogs|fandango\ credit\ benefit\ for\ cats|fandango\ credit\ benefits\ for\ cats|fandango\ credit\ benefit\ for\ pet\ owners|fandango\ credit\ benefits\ for\ pet\ owners|fandango\ credit\ benefit\ \(dogs\)|fandango\ credit\ benefits\ \(dogs\)|fandango\ credit\ benefit\ \(cats\)|fandango\ credit\ benefits\ \(cats\)|fandango\ credit\ benefit\ 3x\ a\ month|fandango\ credit\ benefits\ 3x\ a\ month|fandango\ credit\ benefit\ 3x\ per\ month|fandango\ credit\ benefits\ 3x\ per\ month|fandango\ credit\ benefit\ 3x\ monthly|fandango\ credit\ benefits\ 3x\ monthly|fandango\ credit\ benefit\ twice\ per\ month|fandango\ credit\ benefits\ twice\ per\ month|fandango\ credit\ benefit\ once\ per\ month|fandango\ credit\ benefits\ once\ per\ month|fandango\ credit\ benefit\ for\ teams|fandango\ credit\ benefits\ for\ teams|fandango\ credit\ benefit\ for\ the\ teams|fandango\ credit\ benefits\ for\ the\ teams|fandango\ credit\ benefit\ payment|fandango\ credit\ benefits\ payment|fandango\ credit\ benefit\ payments|fandango\ credit\ benefits\ payments|fandango\ credit\ benefit\ contribution|fandango\ credit\ benefits\ contribution|fandango\ credit\ benefit\ contributions|fandango\ credit\ benefits\ contributions|fandango\ credit\ benefit\ program\ \$400|fandango\ credit\ benefits\ program\ \$400|fandango\ credit\ benefit\ package\ \$400|fandango\ credit\ benefits\ package\ \$400|fandango\ credit\ benefit\ plan\ \$400|fandango\ credit\ benefits\ plan\ \$400|fandango\ credit\ benefit\ program\ worth\ \$400|fandango\ credit\ benefits\ program\ worth\ \$400|fandango\ credit\ benefit\ package\ worth\ \$400|fandango\ credit\ benefits\ package\ worth\ \$400|free\ fandango\ credit\ benefit\ \$400|free\ fandango\ credit\ benefits\ \$400|fandango\ credit\ benefit\ for\ staff\?|fandango\ credit\ benefits\ for\ staff\?|fandango\ credit\ benefit\ for\ employees\?|fandango\ credit\ benefits\ for\ employees\?|fandango\ credit\ benefit\ for\ staff:|fandango\ credit\ benefits\ for\ staff:|fandango\ credit\ benefit\ for\ employees:|fandango\ credit\ benefits\ for\ employees:|fandango\ credit\ benefit\ for\ team\?|fandango\ credit\ benefits\ for\ team\?|fandango\ credit\ benefit\ for\ teams\?|fandango\ credit\ benefits\ for\ teams\?|fandango\ credit\ benefits\ for\ directors|fandango\ credit\ benefits\ on\ joining|the\ fandango\ credit\ benefits\ for\ employees|fandango\ credit\ benefits\ package\ provided|fandango\ credit\ benefits\ for\ gig\ workers|fandango\ credit\ benefits\ worth\ \$200|fandango\ credit\ benefits\ program\ on\ site|fandango\ credit\ benefit\ \$250|fandango\ credit\ benefit\ for\ ferrets|fandango\ credit\ benefits\ for\ ferrets|fandango\ credit\ benefit\ administration|fandango\ credit\ benefits\ administration|fandango\ credit\ benefit\ provided\ monthly|fandango\ credit\ benefits\ provided\ monthly|fandango\ credit\ benefits\ for\ nurses|fandango\ credit\ benefits\ for\ drivers|fandango\ credit\ benefit\ for\ all\ nurses|fandango\ credit\ benefits\ for\ all\ nurses|fandango\ credit\ benefit\ of\ \$12345|fandango\ credit\ benefits\ of\ \$12345|fandango\ credit\ benefit\ worth\ \$12345|fandango\ credit\ benefits\ worth\ \$12345|fandango\ credit\ benefit\ up\ to\ \$12345|fandango\ credit\ benefits\ up\ to\ \$12345|fandango\ credit\ benefit\ \$12345|fandango\ credit\ benefits\ \$12345|\$12345\ fandango\ credit\ benefit|\$12345\ fandango\ credit\ benefits|up\ to\ \$12345\ fandango\ credit\ benefit|up\ to\ \$12345\ fandango\ credit\ benefits|a\ fandango\-credit\-benefits|a\ fandango\-credit\-benefit\ program|a\ fandango\-credit\-benefits\ program|a\ fandango\-credit\-benefit\ plan|a\ fandango\-credit\-benefits\ plan|a\ fandango\-credit\-benefit\ package|a\ fandango\-credit\-benefits\ package|the\ fandango\-credit\-benefit\ program|the\ fandango\-credit\-benefits\ program|the\ fandango\-credit\-benefit\ plan|the\ fandango\-credit\-benefits\ plan|the\ fandango\-credit\-benefit\ package|the\ fandango\-credit\-benefits\ package|complimentary\ fandango\ credit\ benefit\ for\ volunteers|complimentary\ fandango\ credit\ benefits\ for\ volunteers|complimentary\ fandango\ credit\ benefit\ for\ dependents|complimentary\ fandango\ credit\ benefits\ for\ dependents|complimentary\ fandango\ credit\ benefit\ for\ staff|complimentary\ fandango\ credit\ benefits\ for\ staff|complimentary\ fandango\ credit\ benefit\ for\ employees|complimentary\ fandango\ credit\ benefits\ for\ employees|complimentary\ fandango\-credit\-benefit|complimentary\ fandango\-credit\-benefits|yearly\ fandango\ credit\ benefit\ for\ volunteers|yearly\ fandango\ credit\ benefits\ for\ volunteers|yearly\ fandango\ credit\ benefit\ for\ dependents|yearly\ fandango\ credit\ benefits\ for\ dependents|yearly\ fandango\ credit\ benefit\ for\ staff|yearly\ fandango\ credit\ benefits\ for\ staff|yearly\ fandango\ credit\ benefit\ for\ employees|yearly\ fandango\ credit\ benefits\ for\ employees|yearly\ fandango\-credit\-benefit|yearly\ fandango\-credit\-benefits|fandango\ credit\ benefit\ for\ all\ volunteers|fandango\ credit\ benefits\ for\ all\ volunteers|fandango\ credit\ benefit\ for\ all\ dependents|fandango\ credit\ benefits\ for\ all\ dependents|fandango\ credit\ benefit\ program\ for\ volunteers|fandango\ credit\ benefits\ program\ for\ volunteers|fandango\ credit\ benefit\ program\ for\ dependents|fandango\ credit\ benefits\ program\ for\ dependents|fandango\ credit\ benefit\ plan\ for\ volunteers|fandango\ credit\ benefits\ plan\ for\ volunteers|fandango\ credit\ benefit\ plan\ for\ dependents|fandango\ credit\ benefits\ plan\ for\ dependents|the\ fandango\ credit\-benefit|free\ fandango\-credit\-benefit|free\ fandango\-credit\-benefits|monthly\ fandango\-credit\-benefit|monthly\ fandango\-credit\-benefits|our\ fandango\-credit\-benefit|our\ fandango\-credit\-benefits|your\ fandango\-credit\-benefit|your\ fandango\-credit\-benefits|with\ fandango\-credit\-benefit|with\ fandango\-credit\-benefits|includes\ fandango\-credit\-benefit|includes\ fandango\-credit\-benefits|includes\ a\ fandango\-credit\-benefit|includes\ a\ fandango\-credit\-benefits|includes\ the\ fandango\-credit\-benefit|includes\ the\ fandango\-credit\-benefits|with\ a\ fandango\-credit\-benefit|with\ a\ fandango\-credit\-benefits|with\ the\ fandango\-credit\-benefit|with\ the\ fandango\-credit\-benefits|free\ fandango\ credit\-benefit|free\ fandango\ credit\-benefits|monthly\ fandango\ credit\-benefit|monthly\ fandango\ credit\-benefits|our\ fandango\ credit\-benefit|our\ fandango\ credit\-benefits|fandango\-credit\-benefit\ program|fandango\-credit\-benefits\ program|free\ fandango\-credit\-benefit\ program|monthly\ fandango\-credit\-benefit\ program|fandango\-credit\-benefit\ plan|fandango\-credit\-benefits\ plan|free\ fandango\-credit\-benefit\ plan|monthly\ fandango\-credit\-benefit\ plan|fandango\-credit\-benefit\ package|fandango\-credit\-benefits\ package|free\ fandango\-credit\-benefit\ package|monthly\ fandango\-credit\-benefit\ package|\(fandango\-credit\-benefit\)|\(fandango\-credit\-benefits\)|\(fandango\ credit\ benefits\)|\(fandango\-credit\ benefit\)|\(fandango\-credit\ benefits\)|fandango\-credit\-benefit\.\.\.|fandango\-credit\-benefits\.\.\.|excellent\ fandango\ credit\ benefit|excellent\ fandango\ credit\ benefits|excellent\ fandango\-credit\-benefit|excellent\ fandango\-credit\-benefits|generous\ fandango\-credit\-benefit|generous\ fandango\-credit\-benefits|a\ generous\ fandango\ credit\ benefit|a\ generous\ fandango\ credit\ benefits|a\ generous\ fandango\-credit\-benefit|a\ generous\ fandango\-credit\-benefits|the\ generous\ fandango\ credit\ benefit|the\ generous\ fandango\ credit\ benefits|the\ generous\ fandango\-credit\-benefit|the\ generous\ fandango\-credit\-benefits|great\ fandango\-credit\-benefit|great\ fandango\-credit\-benefits|fantastic\ fandango\ credit\ benefit|fantastic\ fandango\ credit\ benefits|fantastic\ fandango\-credit\-benefit|fantastic\ fandango\-credit\-benefits|amazing\ fandango\-credit\-benefit|amazing\ fandango\-credit\-benefits|superb\ fandango\ credit\ benefit|superb\ fandango\ credit\ benefits|superb\ fandango\-credit\-benefit|superb\ fandango\-credit\-benefits|outstanding\ fandango\-credit\-benefit|outstanding\ fandango\-credit\-benefits|incredible\ fandango\ credit\ benefit|incredible\ fandango\ credit\ benefits|incredible\ fandango\-credit\-benefit|incredible\ fandango\-credit\-benefits|fandango\ credit\ benefit\ provided\ to\ staff|fandango\ credit\ benefits\ provided\ to\ staff|fandango\ credit\ benefit\ provided\ to\ employees|fandango\ credit\ benefits\ provided\ to\ employees|fandango\ credit\ benefit\ provided\ to\ all\ staff|fandango\ credit\ benefits\ provided\ to\ all\ staff|fandango\ credit\ benefit\ provided\ to\ all\ employees|fandango\ credit\ benefits\ provided\ to\ all\ employees|fandango\ credit\ benefit\ on\ offer|fandango\ credit\ benefits\ on\ offer|fandango\ credit\ benefit\ after\ 30\ days|fandango\ credit\ benefits\ after\ 30\ days|fandango\ credit\ benefit\ after\ 60\ days|fandango\ credit\ benefits\ after\ 60\ days|fandango\ credit\ benefit\ after\ 90\ days|fandango\ credit\ benefits\ after\ 90\ days|fandango\ credit\ benefit\ after\ 3\ months|fandango\ credit\ benefits\ after\ 3\ months|fandango\ credit\ benefit\ after\ six\ months|fandango\ credit\ benefits\ after\ six\ months|fandango\ credit\ benefits\ worth\ \$500|fandango\ credit\ benefits\ worth\ \$100|fandango\ credit\ benefit\ valued\ at\ \$500|fandango\ credit\ benefits\ valued\ at\ \$500|fandango\ credit\ benefit\ worth\ 500|fandango\ credit\ benefits\ worth\ 500|fandango\ credit\ benefit\ worth\ 500\ dollars|fandango\ credit\ benefits\ worth\ 500\ dollars|a\ fandango\ credit\ benefit\ on\ offer|the\ fandango\ credit\ benefit\ on\ offer|fandango﻿credit﻿benefit|fandango﻿credit﻿benefits|fandango\ credit﻿benefit|fandango\ credit﻿benefits|fandango﻿credit\ benefit|plus\ a\ fandango\ credit\ benefit|plus\ a\ fandango\ credit\ benefits|plus\ a\ fandango\-credit\-benefit|plus\ a\ fandango\-credit\-benefits|also\ a\ fandango\ credit\ benefit|also\ a\ fandango\ credit\ benefits|also\ a\ fandango\-credit\-benefit|also\ a\ fandango\-credit\-benefits|plus\ the\ fandango\ credit\ benefit|plus\ the\ fandango\ credit\ benefits|plus\ the\ fandango\-credit\-benefit|plus\ the\ fandango\-credit\-benefits|also\ the\ fandango\ credit\ benefit|also\ the\ fandango\ credit\ benefits|also\ the\ fandango\-credit\-benefit|also\ the\ fandango\-credit\-benefits|plus\ fandango\-credit\-benefit|plus\ fandango\-credit\-benefits|also\ fandango\-credit\-benefit|also\ fandango\-credit\-benefits|fandango\ credit\ benefit\ worth\ up\ to\ \$500|fandango\ credit\ benefits\ worth\ up\ to\ \$500|fandango\ credit\ benefit\ worth\ up\ to\ \$100|fandango\ credit\ benefits\ worth\ up\ to\ \$100|fandango\ credit\ benefit\ worth\ up\ to\ \$250|fandango\ credit\ benefits\ worth\ up\ to\ \$250|fandango\ credit\ benefit\ worth\ up\ to\ \$1000|fandango\ credit\ benefits\ worth\ up\ to\ \$1000|fandango\ credit\ benefit\ worth\ up\ to\ 500\ dollars|fandango\ credit\ benefits\ worth\ up\ to\ 500\ dollars|fandango\ credit\ benefit\ on\ offer\ now|fandango\ credit\ benefits\ on\ offer\ now|fandango\ credit\ benefit\ after\ three\ months|fandango\ credit\ benefits\ after\ three\ months|fandango\ credit\ benefit\ after\ 6\ months|fandango\ credit\ benefits\ after\ 6\ months|fandango\ credit\ benefit\ after\ one\ year|fandango\ credit\ benefits\ after\ one\ year|fandango\ credit\ benefit\ after\ 1\ year|fandango\ credit\ benefits\ after\ 1\ year|fandango\ credit\ benefit\ after\ 12\ months|fandango\ credit\ benefits\ after\ 12\ months|fandango\ credit\ benefit\ from\ day\ 1|fandango\ credit\ benefits\ from\ day\ 1|fandango\ credit\ benefit\ starting\ day\ one|fandango\ credit\ benefits\ starting\ day\ one|fandango\ credit\ benefit\ after\ 90\ days\ of\ employment|fandango\ credit\ benefits\ after\ 90\ days\ of\ employment|fandango\ credit\ benefit\ provided\ to\ all\ team\ members|fandango\ credit\ benefits\ provided\ to\ all\ team\ members|fandango\ credit\ benefits\ for\ all\ team\ members|a\ fandango\ credit\ benefit\ worth\ \$500|the\ fandango\ credit\ benefit\ worth\ \$500|a\ fandango\ credit\ benefits\ on\ offer|the\ fandango\ credit\ benefits\ on\ offer|a\ fandango\ credit\ benefit\ on\ offer\ now|the\ fandango\ credit\ benefit\ on\ offer\ now|plus\ a\ fandango\ credit\ benefit\ program|also\ a\ fandango\ credit\ benefit\ program|fandango\ credit\ benefit\ program\ on\ offer|fandango\ credit\ benefits\ program\ on\ offer|fandango\ credit\ benefit\ perk\ on\ offer|fandango\ credit\ benefits\ perk\ on\ offer|fandango\ credit\ benefit\ etc|fandango\ credit\ benefits\ etc|fandango\ credit\ benefit\ etc\.|fandango\ credit\ benefits\ etc\.|fandango\ credit\ benefit\ provided!|fandango\ credit\ benefits\ provided!|fandango\ credit\ benefit\ as\ standard|fandango\ credit\ benefits\ as\ standard|fandango\ credit\ benefit\ included\ now|fandango\ credit\ benefits\ included\ now|fandango\ credit\ benefit\ included\ daily|fandango\ credit\ benefits\ included\ daily|fandango\ credit\ benefit\ included\ weekly|fandango\ credit\ benefits\ included\ weekly|fandango\ credit\ benefit\ included\ monthly|fandango\ credit\ benefits\ included\ monthly|fandango\ credit\ benefit\ included\ today|fandango\ credit\ benefits\ included\ today|fandango\ credit\ benefit\ provided\ now|fandango\ credit\ benefits\ provided\ now|fandango\ credit\ benefit\ provided\ daily|fandango\ credit\ benefits\ provided\ daily|fandango\ credit\ benefit\ provided\ today|fandango\ credit\ benefits\ provided\ today|a\ fandango\ credit\ benefit!|a\ fandango\ credit\ benefits!|the\ fandango\ credit\ benefit!|a\ fandango\ credit\ benefit\ included\ now|the\ fandango\ credit\ benefit\ included\ now|a\ fandango\ credit\ benefit\ etc|the\ fandango\ credit\ benefit\ etc|fandango\-credit\-benefit\ etc|fandango\-credit\-benefits\ etc|fandango\-credit\-benefit\ included\ now|fandango\-credit\-benefits\ included\ now|fandango\ credit\ benefit\ upon\ hire|fandango\ credit\ benefits\ upon\ hire|fandango\ credit\ benefit\ on\ hire|fandango\ credit\ benefits\ on\ hire|fandango\ credit\ benefit\ at\ hire|fandango\ credit\ benefits\ at\ hire|fandango\ credit\ benefit\ upon\ hiring|fandango\ credit\ benefits\ upon\ hiring|fandango\ credit\ benefit\ when\ hired|fandango\ credit\ benefits\ when\ hired|fandango\ credit\ benefit\ after\ hiring|fandango\ credit\ benefits\ after\ hiring|fandango\ credit\ benefit\ upon\ starting|fandango\ credit\ benefits\ upon\ starting|fandango\ credit\ benefit\ on\ starting|fandango\ credit\ benefits\ on\ starting|fandango\ credit\ benefit\ upon\ joining\ us|fandango\ credit\ benefits\ upon\ joining\ us|fandango\ credit\ benefit\ upon\ employment|fandango\ credit\ benefits\ upon\ employment|fandango\ credit\ benefit\ on\ employment|fandango\ credit\ benefits\ on\ employment|fandango\ credit\ benefit\ from\ hire|fandango\ credit\ benefits\ from\ hire|fandango\ credit\ benefit\ upon\ onboarding|fandango\ credit\ benefits\ upon\ onboarding|fandango\ credit\ benefit\ after\ onboarding|fandango\ credit\ benefits\ after\ onboarding|fandango\ credit\ benefit\ upon\ acceptance|fandango\ credit\ benefits\ upon\ acceptance|fandango\ credit\ benefit\ on\ acceptance|fandango\ credit\ benefits\ on\ acceptance|a\ fandango\ credit\ benefit\ upon\ hire|the\ fandango\ credit\ benefit\ upon\ hire|fandango\-credit\-benefit\ upon\ hire|fandango\-credit\-benefits\ upon\ hire|fandango\ credit\ benefit\ effective\ immediately|fandango\ credit\ benefits\ effective\ immediately|fandango\ credit\ benefit\ effective\ on\ hire|fandango\ credit\ benefits\ effective\ on\ hire|fandango\ credit\ benefit\ effective\ upon\ hire|fandango\ credit\ benefits\ effective\ upon\ hire|fandango\ credit\ benefit\ starting\ immediately|fandango\ credit\ benefits\ starting\ immediately|fandango\ credit\ benefit\ available\ immediately|fandango\ credit\ benefits\ available\ immediately|fandango\ credit\ benefit\ from\ the\ start|fandango\ credit\ benefits\ from\ the\ start|fandango\ credit\ benefit\ right\ away|fandango\ credit\ benefits\ right\ away|fandango\ credit\ benefit\ on\ day\ one|fandango\ credit\ benefits\ on\ day\ one|fandango\ credit\ benefit\ from\ your\ first\ day|fandango\ credit\ benefits\ from\ your\ first\ day|fandango\ credit\ benefit\ on\ your\ first\ day|fandango\ credit\ benefits\ on\ your\ first\ day|fandango\ credit\ benefit\ from\ your\ start\ date|fandango\ credit\ benefits\ from\ your\ start\ date|fandango\ credit\ benefit\ on\ your\ start\ date|fandango\ credit\ benefits\ on\ your\ start\ date|fandango\ credit\ benefit\ upon\ your\ start\ date|fandango\ credit\ benefits\ upon\ your\ start\ date|fandango\ credit\ benefit\ effective\ day\ one|fandango\ credit\ benefits\ effective\ day\ one|fandango\ credit\ benefit\ starting\ day\ 1|fandango\ credit\ benefits\ starting\ day\ 1|fandango\ credit\ benefit\ from\ the\ first\ day|fandango\ credit\ benefits\ from\ the\ first\ day|a\ fandango\ credit\ benefit\ effective\ immediately|the\ fandango\ credit\ benefit\ effective\ immediately|fandango\-credit\-benefit\ effective\ immediately|fandango\-credit\-benefits\ effective\ immediately|fandango\ credit\ benefit\ worth\ \$5001|fandango\ credit\ benefits\ worth\ \$5001|fandango\ credit\ benefit\ worth\ \$5002|redeem\ fandango\ credit\ benefit\ program|redeem\ fandango\ credit\ benefits\ program|redeem\ fandango\ credit\ benefit\ plan|fandango\ credit\ benefit\ program\ worth\ \$580|fandango\ credit\ benefits\ program\ worth\ \$580|fandango\ credit\ benefit\ plan\ worth\ \$580|festive\ fandango\ credit\ benefit|festive\ fandango\ credit\ benefits|festive\ fandango\ credit\ benefit\ program|fandango\ credit\ benefit\ opt\-in|fandango\ credit\ benefits\ opt\-in|fandango\ credit\ benefit\ opt\ in|fandango\ credit\ benefit\ subject\ to\ policy|fandango\ credit\ benefits\ subject\ to\ policy|fandango\ credit\ benefit\ \$999|fandango\ credit\ benefits\ \$999|fandango\ credit\ benefit\ worth\ \$999|the\ fandango\ credit\ benefit\ provided|the\ fandango\ credit\ benefits\ provided|claim\ fandango\ credit\ benefit\ program|fandango\ credit\ benefit\ program\ \$580|fandango\ credit\ benefit\ worth\ \$5001\.|fandango\ credit\ benefit\ for\ gig\-workers|fandango\ credit\ benefit\ for\ shift\-workers|fandango\ credit\ benefit\ program\ onsite|fandango\ credit\ benefits\ program\ onsite|fandango\ credit\ benefit\ plan\ onsite|fandango\ credit\ benefit\ package\ onsite|fandango\ credit\ benefit\ program\ on\-site|fandango\ credit\ benefits\ program\ on\-site|fandango\ credit\ benefit\ worth\ \$5003|fandango\ credit\ benefits\ worth\ \$5003|fandango\ credit\ benefit\ worth\ \$5004|fandango\ credit\ benefit\ worth\ having|fandango\ credit\ benefits\ worth\ having|fandango\ credit\ benefit\ \-\ program|fandango\ credit\ benefits\ \-\ program|fandango\ credit\ benefit\ —\ program|fandango\ credit\ benefits\ —\ program|fandango\ credit\ benefit\ \-\ plan|fandango\ credit\ benefit\ —\ plan|fandango\ credit\ benefit\ \-\ package|fandango\ credit\ benefit\ —\ included|fandango\ ﻿credit\ benefit|fandango\ ﻿\ credit\ benefit|fandango\ credit\ ﻿benefit|fandango\ credit\ ﻿\ benefits|fandango\ credit\ benefit﻿program|fandango\ credit\ benefits﻿program|fandango\ credit\ benefit​program|fandango\ credit\ benefit\ ​program|fandango\ credit\ benefit\ worth\ \$5003\.|fandango\ credit\ benefit\ program\ worth\ \$581|redeem\ fandango\ credit\ benefit\ package|claim\ fandango\ credit\ benefit\ plan|fandango\ credit\ benefit\ program\ hybrid|fandango\ credit\ benefit\ plan\ hybrid|fandango\ credit\ benefit\ worth\ \$5005|fandango\ credit\ benefits\ worth\ \$5005|fandango\ credit\ benefit\ worth\ \$5006|fandango\ credit\ benefit\ worth\ claiming|fandango\ credit\ benefits\ worth\ claiming|fandango\ credit\ benefit–included|fandango\ credit\ benefits–included|fandango\ credit\ benefit\ \-\ scheme|fandango\ credit\ benefit\ —\ scheme|fandango\ credit\ benefit\ \-\ policy|fandango\ credit\ benefit﻿plan|fandango\ credit\ benefits﻿plan|fandango\ credit\ benefit​plan|fandango\ credit\ benefit\ ​plan|fandango\ credit\ ﻿benefits|fandango\ credit\ benefit\ ﻿program|fandango\ credit\ benefits\ ﻿\ program|redeem\ fandango\ credit\ benefit\ scheme|claim\ fandango\ credit\ benefit\ package|fandango\ credit\ benefit\ program\ worth\ \$582|fandango\ credit\ benefit\ plan\ worth\ \$582|fandango\ credit\ benefit\ package\ hybrid|fandango\ credit\ benefits\ program\ hybrid|fandango\ credit\ benefit\ worth\ \$5005\.)[.!)]?$/.test(x));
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
