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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:ringette\ credit\ benefit|ringette\ credit\ benefit\ program|ringette\ credit\ provided\ benefit|ringette\ credit\ allowance\ benefit|ringette\ credit\ stipend\ benefit|ringette\ credit\ coverage\ benefit|ringette\ credit\ perk\ benefit\ program|ringette\ credit\ access\ benefit\ program|ringette\ credit\ benefit\ provided|employee\ ringette\ credit\ benefit|ringette\ credit\ benefit\ program\ provided|ringette\ credit\ benefits|ringette\ credit\ benefit\ included|ringette\ credit\ benefit\ package|includes\ ringette\ credit\ benefit|free\ ringette\ credit\ benefit|ringette\ credit\ benefit\-program|ringette\-credit\ benefit\-program|ringette\ credit\ benefit\ plan|ringette\ credit\ benefit\ offered|ringette\ credit\ benefits\ program|ringette\ credit\-benefit|ringette\-credit\ benefit|ringette\-credit\-benefit|ringette\ credit\-benefit\ program|ringette\ credit\ benefits\ package|employee\ ringette\ credit\ benefits|ringette\ credit\ benefits\ included|ringette\-credit\ benefits|ringette\ credit\ benefits\ plan|ringette\ credit\ benefits\ offered|includes\ ringette\ credit\ benefits|free\ ringette\ credit\ benefits|a\ ringette\ credit\ benefit|the\ ringette\ credit\ benefit|\(ringette\ credit\ benefit\)|ringette\ credit\ benefit\?|ringette\ credit\ benefit:|ringette–credit\ benefit|a\ ringette\ credit\ benefits|the\ ringette\ credit\ benefits|free\ ringette\ credit\ benefits\ program|includes\ ringette\ credit\ benefit\ program|free\ ringette\ credit\ benefit\ program|ringette\ credit\ benefit\ available|ringette\ credit\ benefits\ available|our\ ringette\ credit\ benefit|with\ ringette\ credit\ benefit|ringette\ credit–benefit|ringette\ credit\ benefit\ for\ employees|ringette\ credit\ benefits\ for\ employees|ringette\ credit\ benefit\ for\ staff|ringette\ credit\ benefits\ for\ staff|ringette\ credit\ benefit\ for\ all\ staff|ringette\ credit\ benefits\ for\ all\ staff|ringette—credit\ benefit|ringette\ credit—benefit|ringette—credit\ benefits|ringette\ credit—benefits|ringette–credit\ benefits|ringette\ credit–benefits|ringette\ credit\-benefits|ringette\-credit\-benefits|ringette\ credit\-benefits\ program|ringette\-credit\ benefits\ program|ringette\ credit\ benefit\ for\ all\ employees|ringette\ credit\ benefits\ for\ all\ employees|ringette\-credit\ benefit\ program|ringette\-credit\ benefit\ plan|ringette\-credit\ benefits\ plan|ringette\ credit\ benefit\ programs|ringette\ credit\ benefits\ programs|ringette\ credit\ benefits\-program|ringette–credit\ benefit\ program|ringette—credit\ benefit\ program|a\ ringette\ credit\ benefit\ program|the\ ringette\ credit\ benefit\ program|a\ ringette\ credit\ benefits\ program|ringette–credit–benefit|ringette–credit–benefits|ringette—credit—benefit|ringette\ credit\ benefit\ for\ team|ringette\ credit\ benefits\ for\ team|ringette\ credit\ benefit\ for\ the\ team|ringette\ credit\ benefits\ for\ the\ team|including\ ringette\ credit\ benefit|including\ ringette\ credit\ benefits|includes\ a\ ringette\ credit\ benefit|includes\ the\ ringette\ credit\ benefit|including\ a\ ringette\ credit\ benefit|including\ the\ ringette\ credit\ benefit|your\ ringette\ credit\ benefit|ringette\ credit\ benefit\ packages|ringette\ credit\ benefit\ plans|ringette\ credit\ benefits\ packages|ringette\ credit\ benefits\ plans|ringette\ credit\ benefit\ for\ everyone|ringette\ credit\ benefits\ for\ everyone|ringette\ credit\ benefit\ for\ members|ringette\ credit\ benefit\ for\ workers|ringette—credit—benefits|ringette\ credit\ benefit\ for\ team\ members|ringette\ credit\ benefit\ for\ colleagues|ringette\ credit\ benefits\ for\ colleagues|ringette\ credit\ benefit\ for\ teammates|ringette\ credit\ benefits\ for\ teammates|ringette\ credit\ benefits\ for\ workers|ringette\ credit\ benefit\ for\ all\ workers|ringette\ credit\ benefit\ for\ personnel|ringette\ credit\ benefits\ for\ personnel|ringette\ credit\ benefits\ for\ all\ workers|ringette\ credit\ benefits\ for\ all\ members|ringette\ credit\ benefit\ for\ all\ members|ringette\ credit\ benefit\ program\ for\ employees|ringette\ credit\ benefits\ program\ for\ employees|ringette\ credit\ benefit\ plan\ for\ staff|ringette\ credit\ benefits\ plan\ for\ staff|ringette\ credit\ benefit\ program\ for\ staff|ringette\ credit\ benefit\ plan\ for\ employees|ringette\ credit\ benefits\ program\ for\ staff|ringette\ credit\ benefits\ plan\ for\ employees|ringette\ credit\ benefit\ for\ our\ staff|ringette\ credit\ benefits\ for\ our\ staff|ringette\ credit\ benefit\ for\ our\ team|ringette\ credit\ benefits\ for\ our\ team|ringette\ credit\ benefit\ for\ our\ employees|employee\ ringette\ credit\ benefit\ program|employee\ ringette\ credit\ benefits\ program|employee\ ringette\ credit\ benefit\ plan|employees\ ringette\ credit\ benefit\ program|staff\ ringette\ credit\ benefit\ program|monthly\ ringette\ credit\ benefit|monthly\ ringette\ credit\ benefits|monthly\ ringette\ credit\ benefit\ program|monthly\ ringette\ credit\ benefits\ program|monthly\ ringette\ credit\ benefit\ plan|monthly\ ringette\ credit\ benefits\ plan|free\ ringette\ credit\ benefit\ plan|free\ ringette\ credit\ benefits\ plan|ringette\ credit\ benefit\ plan\ provided|ringette\ credit\ benefits\ plan\ provided|ringette\ credit\ benefit\ package\ provided|our\ ringette\ credit\ benefits|ringette\-credit\ benefit\ for\ staff|ringette\-credit\ benefits\ for\ staff|ringette\-credit\ benefit\ for\ employees|ringette\-credit\ benefit\ for\ team|ringette\-credit\ benefit\ for\ all\ employees|ringette\-credit\ benefit\ for\ all\ staff|ringette\ credit\ benefit\ for\ contractors|ringette\ credit\ benefits\ for\ contractors|ringette\ credit\ benefit\ scheme|ringette\ credit\ benefits\ scheme|a\ ringette\-credit\-benefit|a\ ringette\-credit\ benefit|a\ ringette\ credit\-benefit|the\ ringette\-credit\-benefit|the\ ringette\-credit\ benefits|the\ ringette\ credit\-benefits|the\ ringette\-credit\-benefits|ringette\-credit\ benefits\ programs|ringette\-credit\-benefits\ programs|ringette\ credit\-benefits\ programs|annual\ ringette\ credit\ benefit|annual\ ringette\ credit\ benefits|annual\ ringette\ credit\ benefit\ program|annual\ ringette\ credit\ benefit\ plan|ringette\ credit\ benefit\ for\ interns|ringette\ credit\ benefits\ for\ interns|ringette\ credit\ benefit\ program\ for\ interns|generous\ ringette\ credit\ benefit|generous\ ringette\ credit\ benefits|ringette\ credit\ benefit\ for\ you|ringette\ credit\ benefits\ for\ you|with\ a\ ringette\ credit\ benefit|with\ a\ ringette\ credit\ benefits|ringette\ credit\ benefit\ program\ for\ team|ringette\ credit\ benefits\ program\ for\ team|ringette\ credit\ benefit\ plan\ for\ team|ringette\ credit\ benefits\ plan\ for\ team|ringette\ credit\ benefit\ program\ for\ the\ team|ringette\ credit\ benefit\ plan\ for\ the\ team|ringette\ credit\ benefit\ program\ for\ our\ team|ringette\ credit\ benefit\ plan\ for\ our\ team|ringette\ credit\ benefit\ package\ for\ team|ringette\ credit\ benefits\ package\ for\ team|ringette\ credit\ benefit\ programs\ for\ team|ringette\ credit\ benefit\ plans\ for\ team|ringette\ credit\ benefit\ for\ new\ hires|ringette\ credit\ benefits\ for\ new\ hires|ringette\ credit\ benefit\ program\ for\ new\ hires|quarterly\ ringette\ credit\ benefit|quarterly\ ringette\ credit\ benefits|quarterly\ ringette\ credit\ benefit\ program|quarterly\ ringette\ credit\ benefit\ plan|ringette\ credits\ benefit|ringette\ credits\ benefits|ringette\ credit\ benefit\ monthly|ringette\ credit\ benefits\ monthly|wellness\ ringette\ credit\ benefit|ringette\ credit\ benefit\.\.\.|ringette\ credit\ benefit\ program\ for\ all\ employees|ringette\ credit\ benefit\ plan\ for\ all\ staff|ringette\ credit\ benefit\ package\ for\ employees|ringette\ credit\ benefit\ program\ for\ contractors|ringette\ credit\ benefit\ scheme\ for\ employees|ringette\ credit\ benefit\ for\ all\ team\ members|ringette\ credit\ benefit\ available\ for\ employees|ringette\ credit\ benefit\ included\ for\ staff|ringette\ credit\ benefit\ stipend|ringette\ credit\ benefit\ of\ \$100|ringette\ credit\ benefits\ program\ for\ all\ employees|ringette\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ ringette\ credit\ benefit|free\ monthly\ ringette\ credit\ benefits|monthly\ free\ ringette\ credit\ benefit|free\ weekly\ ringette\ credit\ benefit|free\ annual\ ringette\ credit\ benefit|free\ quarterly\ ringette\ credit\ benefit|weekly\ ringette\ credit\ benefit|weekly\ ringette\ credit\ benefits|daily\ ringette\ credit\ benefit|daily\ ringette\ credit\ benefits|generous\ ringette\ credit\ benefit\ program|generous\ ringette\ credit\ benefits\ program|generous\ ringette\ credit\ benefit\ plan|generous\ ringette\ credit\ benefit\ package|monthly\ ringette\ credit\ benefit\ package|monthly\ ringette\ credit\ benefits\ package|annual\ ringette\ credit\ benefit\ package|quarterly\ ringette\ credit\ benefit\ package|weekly\ ringette\ credit\ benefit\ package|monthly\ ringette\ credit\ stipend\ benefit|ringette\ credit\ benefit\ entitlement|ringette\ credit\ benefits\ entitlement|ringette\ credit\ benefit\ offer|ringette\ credit\ benefits\ offer|ringette\ credit\ benefit\ perk|ringette\ credit\ benefits\ perk|ringette\ credit\ benefit\ available\ for\ staff|ringette\ credit\ benefit\ \(included\)|ringette\ credit\ benefits\ \(included\)|free\ ringette\ credit\ benefit\ for\ staff|free\ ringette\ credit\ benefits\ for\ staff|free\ ringette\ credit\ benefit\ for\ employees|free\ ringette\ credit\ benefits\ for\ employees|free\ ringette\ credit\ benefit\ for\ team|free\ ringette\ credit\ benefit\ for\ all\ staff|free\ ringette\ credit\ benefit\ for\ our\ staff|free\ ringette\ credit\ benefit\ for\ our\ team|our\ ringette\ credit\ benefit\ program|our\ ringette\ credit\ benefits\ program|our\ ringette\ credit\ benefit\ plan|our\ ringette\ credit\ benefits\ plan|our\ ringette\ credit\ benefit\ package|our\ ringette\ credit\ benefits\ package|your\ ringette\ credit\ benefit\ program|your\ ringette\ credit\ benefit\ plan|ringette\ credit\ benefit\ for\ remote\ staff|ringette\ credit\ benefits\ for\ remote\ staff|ringette\ credit\ benefit\ for\ remote\ employees|ringette\ credit\ benefits\ for\ remote\ employees|ringette\ credit\ benefit\ for\ remote\ team|ringette\ credit\ benefit\ for\ remote\ workers|ringette\ credit\ benefit\ for\ remote\ team\ members|remote\ ringette\ credit\ benefit|remote\ ringette\ credit\ benefits|remote\ ringette\ credit\ benefit\ program|ringette\ credit\ benefit\ for\ hybrid\ staff|ringette\ credit\ benefit\ for\ hybrid\ employees|hybrid\ ringette\ credit\ benefit|ringette\ credit\ benefit\ for\ on\-site\ staff|staff\ ringette\ credit\ benefit|staff\ ringette\ credit\ benefits|ringette\ credit\ benefit\ schemes|ringette\ credit\ benefits\ schemes|ringette\ credit\ benefit\ of\ \$50|ringette\ credit\ benefits\ of\ \$50|ringette\ credit\ benefit\ of\ \$25|ringette\ credit\ benefit\ of\ \$200|monthly\ free\ ringette\ credit\ benefits|free\ monthly\ ringette\ credit\ benefit\ program|with\ ringette\ credit\ benefits|with\ the\ ringette\ credit\ benefit|with\ the\ ringette\ credit\ benefits|our\ ringette\ credit\ benefit\ for\ staff|our\ ringette\ credit\ benefits\ for\ staff|our\ ringette\ credit\ benefit\ for\ employees|our\ ringette\ credit\ benefit\ for\ team|your\ ringette\ credit\ benefit\ for\ staff|ringette\ credit\ benefits\ provided|ringette\ credit\ benefit\ provided\ for\ staff|weekly\ ringette\ credit\ benefit\ program|weekly\ ringette\ credit\ benefits\ program|weekly\ ringette\ credit\ benefit\ plan|daily\ ringette\ credit\ benefit\ program|ringette\ credit\ benefit\ for\ part\-timers|ringette\ credit\ benefits\ for\ part\-timers|ringette\ credit\ benefit\ for\ part\-time\ staff|ringette\ credit\ benefit\ for\ full\-time\ staff|complimentary\ ringette\ credit\ benefit|complimentary\ ringette\ credit\ benefits|ringette\ credit\ benefit\ for\ vendors|ringette\ credit\ benefits\ for\ vendors|ringette\ credit\ benefit\ onsite|ringette\ credit\ benefits\ onsite|ringette\ credit\ benefit\ on\-site|ringette\ credit\ benefit\ for\ seasonal\ staff|ringette\ credit\ benefits\ for\ seasonal\ staff|ringette\ credit\ benefit\ for\ temporary\ staff|ringette\ credit\ benefits\ for\ temporary\ staff|ringette\ credit\ benefit\ for\ contract\ staff|ringette\ credit\ benefits\ for\ contract\ staff|ringette\ credit\ benefits\ for\ on\-site\ staff|ringette\ credit\ benefits\ for\ on\-site\ employees|ringette\ credit\ benefits\ for\ hybrid\ staff|ringette\ credit\ benefits\ for\ hybrid\ employees|ringette\ credit\ benefit\ for\ hybrid\ team|ringette\ credit\ benefits\ for\ hybrid\ team|ringette\ credit\ benefits\ for\ remote\ workers|ringette\ credit\ benefit\ for\ on\-site\ team|ringette\ credit\ benefits\ for\ on\-site\ team|ringette\ credit\ benefit\ for\ on\-site\ workers|ringette\ credit\ benefits\ for\ on\-site\ workers|ringette\ credit\ benefit\ included\ for\ everyone|ringette\ credit\ benefits\ included\ for\ everyone|ringette\ credit\ benefit\ \(free\)|ringette\ credit\ benefits\ \(free\)|ringette\ credit\ benefit\ for\ seasonal\ employees|ringette\ credit\ benefit\ for\ temporary\ employees|seasonal\ ringette\ credit\ benefit|temporary\ ringette\ credit\ benefit|ringette\ credit\ benefit\ for\ seasonal\ workers|ringette\ credit\ benefits\ for\ seasonal\ workers|ringette\ credit\ benefit\ for\ contract\ workers|ringette\ credit\ benefits\ for\ contract\ workers|ringette\ credit\ benefit\ for\ hybrid\ workers|ringette\ credit\ benefits\ for\ hybrid\ workers|ringette\ credit\ benefit\ options|ringette\ credit\ benefits\ options|ringette\ credit\ benefit\ option|ringette\ credit\ benefit\ for\ volunteers|ringette\ credit\ benefits\ for\ volunteers|ringette\ credit\ benefits\?|ringette\ credit\ benefits:|ringette\ credit\ benefits\.|ringette\ credit\ benefits!|ringette\ credit\ benefits\)|ringette\ credit\ benefit\ included\ for\ all|employees\ ringette\ credit\ benefit|employees\ ringette\ credit\ benefits|a\ ringette\ credit\ benefit\ for\ employees|a\ ringette\ credit\ benefit\ for\ staff|the\ ringette\ credit\ benefit\ for\ employees|the\ ringette\ credit\ benefit\ for\ staff|ringette\ credit\ benefit\ for\ the\ whole\ team|ringette\ credit\ benefits\ for\ the\ whole\ team|ringette\ credit\ benefit\ for\ everybody|ringette\ credit\ benefits\ for\ everybody|paid\ ringette\ credit\ benefit|paid\ ringette\ credit\ benefits|ringette\ credit\ benefit\ reimbursement|ringette\ credit\ benefits\ reimbursement|ringette\ credit\ benefit\ for\ new\ staff|ringette\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ ringette\ credit\ benefit|includes\ generous\ ringette\ credit\ benefit|ringette\ credit\ benefit\ for\ new\ employees|ringette\ credit\ benefits\ for\ new\ employees|ringette\ credit\ benefit\ for\ all|ringette\ credit\ benefits\ for\ all|ringette\ credit\ benefit\ for\ the\ staff|ringette\ credit\ benefits\ for\ the\ staff|ringette\ credit\ benefit\ for\ the\ employees|ringette\ credit\ benefits\ for\ the\ employees|ringette\ credit\ benefit\ for\ people|ringette\ credit\ benefits\ for\ people|ringette\ credit\ benefit\ for\ the\ office|ringette\ credit\ benefits\ for\ the\ office|offers\ ringette\ credit\ benefit|offers\ ringette\ credit\ benefits|ringette\ credit\ benefit\ at\ no\ cost|ringette\ credit\ benefits\ at\ no\ cost|ringette\ credit\ benefit\ annually|ringette\ credit\ benefits\ annually|ringette\ credit\ benefit\ yearly|ringette\ credit\ benefits\ yearly|ringette\ credit\ benefit\ for\ staff\ members|ringette\ credit\ benefits\ for\ staff\ members|ringette\ credit\ benefit\ of\ \$75|ringette\ credit\ benefit\ of\ \$150|ringette\ credit\ benefit\ of\ \$1000|yearly\ ringette\ credit\ benefit|yearly\ ringette\ credit\ benefits|we\ offer\ a\ ringette\ credit\ benefit|we\ offer\ ringette\ credit\ benefit|ringette\ credit\ benefit\ applies|ringette\ credit\ benefits\ apply|ringette\ credit\ benefit\ eligibility|ringette\ credit\ benefits\ eligibility|ringette\ credit\ benefit\ for\ freelancers|ringette\ credit\ benefits\ for\ freelancers|ringette\ credit\ benefit\ for\ gig\ workers|ringette\ credit\ benefit\ for\ shift\ workers|ringette\ credit\ benefit\ for\ night\ staff|ringette\ credit\ benefit\ for\ weekend\ staff|ringette\ credit\ benefit\ for\ hourly\ staff|ringette\ credit\ benefit\ for\ managers|ringette\ credit\ benefit\ for\ directors|ringette\ credit\ benefit\ for\ drivers|ringette\ credit\ benefit\ for\ nurses|ringette\ credit\ benefit\ for\ trainees|ringette\ credit\ benefit\ for\ part\-time\ workers|ringette\ credit\ benefits\ for\ part\-time\ workers|ringette\ credit\ benefit\ for\ full\-time\ workers|ringette\ credit\ benefits\ for\ full\-time\ workers|ringette\ credit\ benefit\ for\ our\ contractors|ringette\ credit\ benefits\ for\ our\ contractors|ringette\ credit\ benefit\ of\ \$250|ringette\ credit\ benefit\ of\ \$300|ringette\ credit\ benefit\ worth\ \$100|ringette\ credit\ benefit\ worth\ \$500|ringette\ credit\ benefit\ up\ to\ \$100|ringette\ credit\ benefits\ up\ to\ \$100|ringette\ credit\ benefit\ \(monthly\)|ringette\ credit\ benefits\ \(monthly\)|ringette\ credit\ benefit\ \(remote\)|ringette\ credit\ benefit\ \(for\ employees\)|ringette\ credit\ benefit\ subsidy|ringette\ credit\ benefit\ discount|ringette\ credit\ benefit\ voucher|subsidized\ ringette\ credit\ benefit|subsidized\ ringette\ credit\ benefits|company\ ringette\ credit\ benefit|company\ ringette\ credit\ benefits|ringette\ credit\ benefit\ –\ program|ringette\ credit\ benefit\ –\ included|ringette\ credit\ benefit!!|ringette\ credit\ benefits!!|ringette\ credit\ benefit!\?|ringette\ credit\ benefit\ for\ students|ringette\ credit\ benefits\ for\ students|ringette\ credit\ benefit\ for\ learners|ringette\ credit\ benefits\ for\ learners|ringette\ credit\ benefit\ for\ pupils|ringette\ credit\ benefit\ for\ teachers|ringette\ credit\ benefit\ for\ parents|ringette\ credit\ benefit\ for\ graduates|ringette\ credit\ benefit\ for\ alumni|ringette\ credit\ benefit\ for\ a\ student|student\ ringette\ credit\ benefit|student\ ringette\ credit\ benefits|ringette\ credit\ benefit\ credit|ringette\ credit\ benefits\ credit|ringette\ credit\ benefit\ credits|ringette\ credit\ benefit\ worth\ \$250|ringette\ credit\ benefits\ worth\ \$250|ringette\ credit\ benefit\ worth\ \$50|ringette\ credit\ benefit\ worth\ \$200|ringette\ credit\ benefit\ worth\ \$75|ringette\ credit\ benefit\ worth\ \$150|ringette\ credit\ benefit\ of\ \$500|ringette\ credit\ benefits\ of\ \$500|ringette\ credit\ benefit\ up\ to\ \$250|ringette\ credit\ benefits\ up\ to\ \$250|ringette\ credit\ benefit\ allowance|ringette\ credit\ benefits\ allowance|ringette\ credit\ benefit\ cashback|ringette\ credit\ benefit\ rebate|ringette\ credit\ benefit\ refund|ringette\ credit\ benefit\-programs|ringette\ credit\ benefits\-programs|ringette\ credit\ benefit\-plans|ringette\ credit\ benefit\-packages|ringette\ credit\ benefit–program|ringette\ credit\ benefit–programs|ringette\ credit\ benefit–plan|ringette\ credit\ benefit–plans|ringette\ credit\ benefit–package|ringette\ credit\ benefit–packages|ringette\ credit\ benefits–program|ringette\ credit\ benefits–programs|ringette\ credit\ benefit—program|ringette\ credit\ benefit—programs|ringette\ credit\ benefit—plan|ringette\ credit\ benefit—package|ringette\ credit\ benefit\ \(staff\)|ringette\ credit\ benefits\ \(staff\)|ringette\ credit\ benefit\ \(employees\)|ringette\ credit\ benefit\ \(team\)|ringette\ credit\ benefit\ \(all\ staff\)|ringette\ credit\ benefit\ \(everyone\)|ringette\ credit\ benefit\ \(for\ staff\)|no\ ringette\ credit\ benefit|no\ ringette\ credit\ benefits|ringette\ credit\ benefit\ policy|ringette\ credit\ benefits\ policy|ringette\ credit\ benefit\ policies|ringette\ credit\ benefits–plan|ringette\ credit\ benefits–plans|ringette\ credit\ benefits–package|ringette\ credit\ benefits–packages|ringette\ credit\ benefits—program|ringette\ credit\ benefits—programs|ringette\ credit\ benefits—plan|ringette\ credit\ benefits—plans|ringette\ credit\ benefits—package|ringette\ credit\ benefits—packages|ringette\ credit\ benefit—plans|ringette\ credit\ benefit—packages|ringette\ credit\ benefit\-perk|ringette\ credit\ benefit\-perks|ringette\ credit\ benefits\-perk|ringette\ credit\ benefit\-scheme|ringette\ credit\ benefit\-schemes|ringette\ credit\ benefit\-option|ringette\ credit\ benefit\-options|ringette\ credit\ benefit\-policy|ringette\ credit\ benefit\-policies|ringette\ credit\ benefit\-entitlement|ringette\ credit\ benefit\-reimbursement|ringette\ credit\ benefit\-stipend|ringette\ credit\ benefit\-allowance|a\ ringette\ credit\ benefit\ plan|a\ ringette\ credit\ benefit\ plans|a\ ringette\ credit\ benefit\ package|a\ ringette\ credit\ benefit\ packages|a\ ringette\ credit\ benefits\ plan|a\ ringette\ credit\ benefits\ package|a\ ringette\ credit\ benefit\ perk|a\ ringette\ credit\ benefit\ scheme|a\ ringette\ credit\ benefit\ policy|the\ ringette\ credit\ benefit\ plan|the\ ringette\ credit\ benefit\ package|the\ ringette\ credit\ benefits\ plan|the\ ringette\ credit\ benefits\ package|the\ ringette\ credit\ benefit\ perk|the\ ringette\ credit\ benefit\ scheme|ringette\ credit\ benefit\ today|ringette\ credit\ benefits\ today|ringette\ credit\ benefit\ now|ringette\ credit\ benefits\ now|ringette\ credit\ benefit\ plan\ today|ringette\ credit\ benefit\ program\ today|ringette\ credit\ benefit\ of\ \$400|ringette\ credit\ benefits\ of\ \$400|ringette\ credit\ benefit\ worth\ \$400|ringette\ credit\ benefits\ worth\ \$400|ringette\ credit\ benefit\ up\ to\ \$400|ringette\ credit\ benefits\ up\ to\ \$400|ringette\ credit\ benefit\ of\ \$600|ringette\ credit\ benefits\ of\ \$600|ringette\ credit\ benefit\ worth\ \$600|ringette\ credit\ benefits\ worth\ \$600|ringette\ credit\ benefit\ up\ to\ \$600|ringette\ credit\ benefits\ up\ to\ \$600|ringette\ credit\ benefit\ of\ \$800|ringette\ credit\ benefits\ of\ \$800|ringette\ credit\ benefit\ worth\ \$800|ringette\ credit\ benefits\ worth\ \$800|ringette\ credit\ benefit\ up\ to\ \$800|ringette\ credit\ benefits\ up\ to\ \$800|ringette\ credit\ benefit\ for\ dads|ringette\ credit\ benefits\ for\ dads|ringette\ credit\ benefit\ for\ fathers|ringette\ credit\ benefits\ for\ fathers|ringette\ credit\ benefits\ for\ parents|ringette\ credit\ benefit\ for\ crew|ringette\ credit\ benefits\ for\ crew|ringette\ credit\ benefit\ for\ aides|ringette\ credit\ benefits\ for\ aides|ringette\ credit\ benefit\ for\ temps|ringette\ credit\ benefits\ for\ temps|ringette\ credit\ benefit\ for\ helpers|ringette\ credit\ benefits\ for\ helpers|ringette\ credit\ benefit\ for\ apprentices|ringette\ credit\ benefits\ for\ apprentices|ringette\ credit\ benefit\ for\ applicants|ringette\ credit\ benefits\ for\ applicants|ringette\ credit\ benefit\ for\ candidates|ringette\ credit\ benefits\ for\ candidates|ringette\ credit\ benefit\ for\ executives|ringette\ credit\ benefits\ for\ executives|ringette\ credit\ benefit\ bonus|ringette\ credit\ benefits\ bonus|ringette\ credit\ benefit\ grant|ringette\ credit\ benefits\ grant|ringette\ credit\ benefit\ points|ringette\ credit\ benefits\ points|ringette\ credit\ benefit\ reward|ringette\ credit\ benefits\ reward|ringette\ credit\ benefit\ coverage|ringette\ credit\ benefits\ coverage|ringette\ credit\ benefit\ fund|ringette\ credit\ benefits\ fund|ringette\ credit\ benefit\ support|ringette\ credit\ benefits\ support|additional\ ringette\ credit\ benefit|additional\ ringette\ credit\ benefits|extra\ ringette\ credit\ benefit|extra\ ringette\ credit\ benefits|ringette\ credit\ benefit\ \$400|ringette\ credit\ benefits\ \$400|ringette\ credit\ benefit\ \$600|ringette\ credit\ benefits\ \$600|ringette\ credit\ benefit\ \$800|ringette\ credit\ benefits\ \$800|ringette\ credit\ benefit\ \$900|ringette\ credit\ benefits\ \$900|ringette\ credit\ benefit\ of\ \$900|ringette\ credit\ benefits\ of\ \$900|ringette\ credit\ benefit\ worth\ \$900|ringette\ credit\ benefits\ worth\ \$900|ringette\ credit\ benefit\ up\ to\ \$900|ringette\ credit\ benefits\ up\ to\ \$900|ringette\ credit\ benefit\ for\ moms|ringette\ credit\ benefits\ for\ moms|ringette\ credit\ benefit\ for\ mothers|ringette\ credit\ benefits\ for\ mothers|ringette\ credit\ benefit\ for\ kids|ringette\ credit\ benefits\ for\ kids|ringette\ credit\ benefit\ for\ children|ringette\ credit\ benefits\ for\ children|ringette\ credit\ benefit\ for\ seniors|ringette\ credit\ benefits\ for\ seniors|ringette\ credit\ benefit\ for\ retirees|ringette\ credit\ benefits\ for\ retirees|ringette\ credit\ benefit\ for\ veterans|ringette\ credit\ benefits\ for\ veterans|ringette\ credit\ benefit\ for\ spouses|ringette\ credit\ benefits\ for\ spouses|ringette\ credit\ benefit\ for\ partners|ringette\ credit\ benefits\ for\ partners|ringette\ credit\ benefit\ for\ families|ringette\ credit\ benefits\ for\ families|ringette\ credit\ benefit\ for\ dependents|ringette\ credit\ benefits\ for\ dependents|ringette\ credit\ benefit\ card|ringette\ credit\ benefits\ card|ringette\ credit\ benefit\ pass|ringette\ credit\ benefits\ pass|ringette\ credit\ benefit\ access|ringette\ credit\ benefits\ access|ringette\ credit\ benefit\ entry|ringette\ credit\ benefits\ entry|ringette\ credit\ benefit\ \$1000|ringette\ credit\ benefits\ \$1000|ringette\ credit\ benefit\ worth\ \$1000|ringette\ credit\ benefits\ worth\ \$1000|ringette\ credit\ benefit\ up\ to\ \$1000|ringette\ credit\ benefits\ up\ to\ \$1000|ringette\ credit\ benefit\ \$125|ringette\ credit\ benefits\ \$125|ringette\ credit\ benefit\ \$175|ringette\ credit\ benefits\ \$175|ringette\ credit\ benefit\ for\ grandparents|ringette\ credit\ benefits\ for\ grandparents|ringette\ credit\ benefit\ for\ toddlers|ringette\ credit\ benefits\ for\ toddlers|ringette\ credit\ benefit\ for\ infants|ringette\ credit\ benefits\ for\ infants|ringette\ credit\ benefit\ for\ babies|ringette\ credit\ benefits\ for\ babies|ringette\ credit\ benefit\ for\ teens|ringette\ credit\ benefits\ for\ teens|ringette\ credit\ benefit\ for\ teenagers|ringette\ credit\ benefits\ for\ teenagers|ringette\ credit\ benefit\ for\ adults|ringette\ credit\ benefits\ for\ adults|ringette\ credit\ benefit\ for\ women|ringette\ credit\ benefits\ for\ women|ringette\ credit\ benefit\ for\ men|ringette\ credit\ benefits\ for\ men|ringette\ credit\ benefit\ for\ girls|ringette\ credit\ benefits\ for\ girls|ringette\ credit\ benefit\ for\ boys|ringette\ credit\ benefits\ for\ boys|ringette\ credit\ benefit\ ticket|ringette\ credit\ benefits\ ticket|ringette\ credit\ benefits\ voucher|ringette\ credit\ benefit\ membership|ringette\ credit\ benefits\ membership|ringette\ credit\ benefit\ subscription|ringette\ credit\ benefits\ subscription|ringette\ credit\ benefit\ \$1500|ringette\ credit\ benefits\ \$1500|ringette\ credit\ benefit\ worth\ \$1500|ringette\ credit\ benefits\ worth\ \$1500|ringette\ credit\ benefit\ up\ to\ \$1500|ringette\ credit\ benefits\ up\ to\ \$1500|ringette\ credit\ benefit\ \$225|ringette\ credit\ benefits\ \$225|ringette\ credit\ benefit\ \$275|ringette\ credit\ benefits\ \$275|ringette\ credit\ benefit\ is\ included|ringette\ credit\ benefits\ are\ included|ringette\ credit\ benefit\ is\ provided|ringette\ credit\ benefits\ are\ provided|ringette\ credit\ benefit\ \-\ included|ringette\ credit\ benefits\ \-\ included|ringette\ credit\ benefit\ \-\ provided|ringette\ credit\ benefits\ \-\ provided|a\ monthly\ ringette\ credit\ benefit|a\ monthly\ ringette\ credit\ benefits|the\ monthly\ ringette\ credit\ benefit|ringette\ credit\ benefit\ per\ month|ringette\ credit\ benefits\ per\ month|ringette\ credit\ benefit\ per\ year|ringette\ credit\ benefits\ per\ year|ringette\ credit\ benefit\ \(worth\ \$100\)|ringette\ credit\ benefits\ \(worth\ \$100\)|ringette\ credit\ benefit\ \&\ more|ringette\ credit\ benefits\ \&\ more|ringette\ credit\ benefit\ from\ day\ one|ringette\ credit\ benefits\ from\ day\ one|ringette\ credit\ benefit\ for\ every\ employee|ringette\ credit\ benefits\ for\ every\ employee|ringette\ credit\ benefit\ for\ each\ employee|ringette\ credit\ benefits\ for\ each\ employee|ringette\ credit\ benefit\ for\ every\ worker|ringette\ credit\ benefits\ for\ every\ worker|ringette\ credit\ benefit\ for\ each\ worker|ringette\ credit\ benefits\ for\ each\ worker|ringette\ credit\ benefit\ for\ employee|ringette\ credit\ benefits\ for\ employee|ringette\ credit\ benefit\ for\ worker|ringette\ credit\ benefits\ for\ worker|ringette\ credit\ benefit\ for\ all\ the\ staff|ringette\ credit\ benefits\ for\ all\ the\ staff|ringette\ credit\ benefit\ for\ all\ the\ employees|ringette\ credit\ benefits\ for\ all\ the\ employees|ringette\ credit\ benefit\ perks|ringette\ credit\ benefits\ perks|ringette\ credit\ benefit\ weekly|ringette\ credit\ benefits\ weekly|ringette\ credit\ benefit\ \$700|ringette\ credit\ benefits\ \$700|ringette\ credit\ benefit\ \$500|ringette\ credit\ benefits\ \$500|ringette\ credit\ benefit\ worth\ \$950|ringette\ credit\ benefits\ worth\ \$950|ringette\ credit\ benefit\ worth\ \$700|ringette\ credit\ benefits\ worth\ \$700|ringette\ credit\ benefit\ up\ to\ \$700|ringette\ credit\ benefits\ up\ to\ \$700|ringette\ credit\ benefit\ for\ sons|ringette\ credit\ benefits\ for\ sons|ringette\ credit\ benefit\ for\ daughters|ringette\ credit\ benefits\ for\ daughters|ringette\ credit\ benefit\ for\ siblings|ringette\ credit\ benefits\ for\ siblings|ringette\ credit\ benefit\ for\ brothers|ringette\ credit\ benefits\ for\ brothers|ringette\ credit\ benefit\ for\ sisters|ringette\ credit\ benefits\ for\ sisters|ringette\ credit\ benefit\ for\ husbands|ringette\ credit\ benefits\ for\ husbands|ringette\ credit\ benefit\ for\ wives|ringette\ credit\ benefits\ for\ wives|ringette\ credit\ benefit\ for\ grandchildren|ringette\ credit\ benefits\ for\ grandchildren|ringette\ credit\ benefit\ for\ nieces|ringette\ credit\ benefits\ for\ nieces|ringette\ credit\ benefit\ for\ nephews|ringette\ credit\ benefits\ for\ nephews|ringette\ credit\ benefit\ for\ uncles|ringette\ credit\ benefits\ for\ uncles|ringette\ credit\ benefit\ for\ aunts|ringette\ credit\ benefits\ for\ aunts|ringette\ credit\ benefit\ for\ cousins|ringette\ credit\ benefits\ for\ cousins|ringette\ credit\ benefit\ wallet|ringette\ credit\ benefits\ wallet|ringette\ credit\ benefit\ gift|ringette\ credit\ benefits\ gift|ringette\ credit\ benefit\ coupon|ringette\ credit\ benefits\ coupon|ringette\ credit\ benefit\ deal|ringette\ credit\ benefits\ deal|ringette\ credit\ benefit\ credit\ card|ringette\ credit\ benefits\ credit\ card|ringette\ credit\ benefit\ gift\ card|ringette\ credit\ benefits\ gift\ card|ringette\ credit\ benefit\ \$2000|ringette\ credit\ benefits\ \$2000|ringette\ credit\ benefit\ worth\ \$2000|ringette\ credit\ benefits\ worth\ \$2000|ringette\ credit\ benefit\ up\ to\ \$2000|ringette\ credit\ benefits\ up\ to\ \$2000|ringette\ credit\ benefit\ \$325|ringette\ credit\ benefits\ \$325|ringette\ credit\ benefit\ \$375|ringette\ credit\ benefits\ \$375|ringette\ credit\ benefit…|ringette\ credit\ benefits…|ringette\ credit\ benefit\ …|ringette\ credit\ benefits\ …|ringette\ credit\ benefit\-|ringette\ credit\ benefits\-|ringette\ credit\ benefit\ \-|ringette\ credit\ benefits\ \-|ringette\ credit\ benefit–|ringette\ credit\ benefits–|ringette\ credit\ benefit—|ringette\ credit\ benefits—|ringette\ credit\ benefit\ wallet\ for\ employees|ringette\ credit\ benefits\ wallet\ for\ employees|ringette\ credit\ benefit\ wallet\ for\ staff|ringette\ credit\ benefits\ wallet\ for\ staff|ringette\ credit\ benefit\ for\ in\-laws|ringette\ credit\ benefits\ for\ in\-laws|ringette\ credit\ benefit\ for\ stepchildren|ringette\ credit\ benefits\ for\ stepchildren|ringette\ credit\ benefit\ for\ stepkids|ringette\ credit\ benefits\ for\ stepkids|ringette\ credit\ benefit\ for\ foster\ children|ringette\ credit\ benefits\ for\ foster\ children|ringette\ credit\ benefit\ for\ adopted\ children|ringette\ credit\ benefits\ for\ adopted\ children|ringette\ credit\ benefit\ for\ godchildren|ringette\ credit\ benefits\ for\ godchildren|ringette\ credit\ benefit\ for\ grandsons|ringette\ credit\ benefits\ for\ grandsons|ringette\ credit\ benefit\ for\ granddaughters|ringette\ credit\ benefits\ for\ granddaughters|ringette\ credit\ benefit\ for\ great\-grandchildren|ringette\ credit\ benefits\ for\ great\-grandchildren|ringette\ credit\ benefit\ for\ parents\-in\-law|ringette\ credit\ benefits\ for\ parents\-in\-law|ringette\ credit\ benefit\ for\ mothers\-in\-law|ringette\ credit\ benefits\ for\ mothers\-in\-law|ringette\ credit\ benefit\ for\ fathers\-in\-law|ringette\ credit\ benefits\ for\ fathers\-in\-law|ringette\ credit\ benefit\ for\ sisters\-in\-law|ringette\ credit\ benefits\ for\ sisters\-in\-law|ringette\ credit\ benefit\ for\ brothers\-in\-law|ringette\ credit\ benefits\ for\ brothers\-in\-law|ringette\ credit\ benefit\ check|ringette\ credit\ benefits\ check|ringette\ credit\ benefit\ payout|ringette\ credit\ benefits\ payout|ringette\ credit\ benefit\ app|ringette\ credit\ benefits\ app|ringette\ credit\ benefit\ portal|ringette\ credit\ benefits\ portal|ringette\ credit\ benefit\ account|ringette\ credit\ benefits\ account|ringette\ credit\ benefit\ balance|ringette\ credit\ benefits\ balance|ringette\ credit\ benefit\ \$2500|ringette\ credit\ benefits\ \$2500|ringette\ credit\ benefit\ worth\ \$2500|ringette\ credit\ benefits\ worth\ \$2500|ringette\ credit\ benefit\ up\ to\ \$2500|ringette\ credit\ benefits\ up\ to\ \$2500|ringette\ credit\ benefit\ \$100|ringette\ credit\ benefits\ \$100|ringette\ credit\ benefit\ \$425|ringette\ credit\ benefits\ \$425|ringette\ credit\ benefit\ \$475|ringette\ credit\ benefits\ \$475|ringette\ credit\ benefit\ each\ month|ringette\ credit\ benefits\ each\ month|ringette\ credit\ benefit\ every\ month|ringette\ credit\ benefits\ every\ month|ringette\ credit\ benefit\ each\ year|ringette\ credit\ benefits\ each\ year|ringette\ credit\ benefit\ every\ year|ringette\ credit\ benefits\ every\ year|ringette\ credit\ benefit\ each\ week|ringette\ credit\ benefits\ each\ week|ringette\ credit\ benefit\ every\ week|ringette\ credit\ benefits\ every\ week|ringette\ credit\ benefit\ each\ day|ringette\ credit\ benefits\ each\ day|ringette\ credit\ benefit\ every\ day|ringette\ credit\ benefits\ every\ day|ringette\ credit\ benefit\ per\ week|ringette\ credit\ benefits\ per\ week|ringette\ credit\ benefit\ per\ day|ringette\ credit\ benefits\ per\ day|ringette\ credit\ benefit;|ringette\ credit\ benefits;|ringette\ credit\ benefit,|ringette\ credit\ benefits,|ringette\ credit\ benefit\ check\ for\ employees|ringette\ credit\ benefits\ check\ for\ employees|ringette\ credit\ benefit\ account\ for\ staff|ringette\ credit\ benefits\ account\ for\ staff|free\ ringette\ credit\ benefits\ for\ all\ staff|free\ ringette\ credit\ benefit\ for\ all\ employees|free\ ringette\ credit\ benefits\ for\ all\ employees|free\ ringette\ credit\ benefits\ for\ team|free\ ringette\ credit\ benefit\ for\ volunteers|free\ ringette\ credit\ benefits\ for\ volunteers|free\ ringette\ credit\ benefit\ for\ workers|free\ ringette\ credit\ benefits\ for\ workers|free\ ringette\ credit\ benefit\ for\ everyone|free\ ringette\ credit\ benefits\ for\ everyone|free\ ringette\ credit\ benefit\ for\ team\ members|free\ ringette\ credit\ benefits\ for\ team\ members|free\ ringette\ credit\ benefit\ for\ colleagues|free\ ringette\ credit\ benefits\ for\ colleagues|includes\ ringette\ credit\ benefit\ for\ staff|includes\ ringette\ credit\ benefits\ for\ staff|includes\ ringette\ credit\ benefit\ for\ employees|includes\ ringette\ credit\ benefits\ for\ employees|includes\ ringette\ credit\ benefit\ for\ all\ staff|includes\ ringette\ credit\ benefits\ for\ all\ staff|includes\ ringette\ credit\ benefit\ for\ all\ employees|includes\ ringette\ credit\ benefits\ for\ all\ employees|includes\ ringette\ credit\ benefit\ for\ team|includes\ ringette\ credit\ benefits\ for\ team|includes\ ringette\ credit\ benefit\ for\ volunteers|includes\ ringette\ credit\ benefits\ for\ volunteers|includes\ ringette\ credit\ benefit\ for\ workers|includes\ ringette\ credit\ benefits\ for\ workers|includes\ ringette\ credit\ benefit\ for\ everyone|includes\ ringette\ credit\ benefits\ for\ everyone|includes\ ringette\ credit\ benefit\ for\ team\ members|includes\ ringette\ credit\ benefits\ for\ team\ members|includes\ ringette\ credit\ benefit\ for\ colleagues|includes\ ringette\ credit\ benefits\ for\ colleagues|with\ ringette\ credit\ benefit\ for\ staff|with\ ringette\ credit\ benefits\ for\ staff|with\ ringette\ credit\ benefit\ for\ employees|with\ ringette\ credit\ benefits\ for\ employees|with\ ringette\ credit\ benefit\ for\ all\ staff|with\ ringette\ credit\ benefits\ for\ all\ staff|with\ ringette\ credit\ benefit\ for\ all\ employees|with\ ringette\ credit\ benefits\ for\ all\ employees|with\ ringette\ credit\ benefit\ for\ team|with\ ringette\ credit\ benefits\ for\ team|with\ ringette\ credit\ benefit\ for\ volunteers|with\ ringette\ credit\ benefits\ for\ volunteers|with\ ringette\ credit\ benefit\ for\ workers|with\ ringette\ credit\ benefits\ for\ workers|with\ ringette\ credit\ benefit\ for\ everyone|with\ ringette\ credit\ benefits\ for\ everyone|with\ ringette\ credit\ benefit\ for\ team\ members|with\ ringette\ credit\ benefits\ for\ team\ members|with\ ringette\ credit\ benefit\ for\ colleagues|with\ ringette\ credit\ benefits\ for\ colleagues|our\ ringette\ credit\ benefits\ for\ employees|our\ ringette\ credit\ benefit\ for\ all\ staff|our\ ringette\ credit\ benefits\ for\ all\ staff|our\ ringette\ credit\ benefit\ for\ all\ employees|our\ ringette\ credit\ benefits\ for\ all\ employees|our\ ringette\ credit\ benefits\ for\ team|our\ ringette\ credit\ benefit\ for\ volunteers|our\ ringette\ credit\ benefits\ for\ volunteers|our\ ringette\ credit\ benefit\ for\ workers|our\ ringette\ credit\ benefits\ for\ workers|our\ ringette\ credit\ benefit\ for\ everyone|our\ ringette\ credit\ benefits\ for\ everyone|our\ ringette\ credit\ benefit\ for\ team\ members|our\ ringette\ credit\ benefits\ for\ team\ members|our\ ringette\ credit\ benefit\ for\ colleagues|our\ ringette\ credit\ benefits\ for\ colleagues|your\ ringette\ credit\ benefits\ for\ staff|your\ ringette\ credit\ benefit\ for\ employees|your\ ringette\ credit\ benefits\ for\ employees|your\ ringette\ credit\ benefit\ for\ all\ staff|your\ ringette\ credit\ benefits\ for\ all\ staff|your\ ringette\ credit\ benefit\ for\ all\ employees|your\ ringette\ credit\ benefits\ for\ all\ employees|your\ ringette\ credit\ benefit\ for\ team|your\ ringette\ credit\ benefits\ for\ team|your\ ringette\ credit\ benefit\ for\ volunteers|your\ ringette\ credit\ benefits\ for\ volunteers|your\ ringette\ credit\ benefit\ for\ workers|your\ ringette\ credit\ benefits\ for\ workers|your\ ringette\ credit\ benefit\ for\ everyone|your\ ringette\ credit\ benefits\ for\ everyone|your\ ringette\ credit\ benefit\ for\ team\ members|your\ ringette\ credit\ benefits\ for\ team\ members|your\ ringette\ credit\ benefit\ for\ colleagues|your\ ringette\ credit\ benefits\ for\ colleagues|ringette\ credit\ benefit\ for\ widows|ringette\ credit\ benefits\ for\ widows|ringette\ credit\ benefit\ for\ widowers|ringette\ credit\ benefits\ for\ widowers|ringette\ credit\ benefit\ for\ orphans|ringette\ credit\ benefits\ for\ orphans|ringette\ credit\ benefit\ for\ foster\ parents|ringette\ credit\ benefits\ for\ foster\ parents|ringette\ credit\ benefit\ for\ single\ parents|ringette\ credit\ benefits\ for\ single\ parents|ringette\ credit\ benefit\ for\ new\ parents|ringette\ credit\ benefits\ for\ new\ parents|ringette\ credit\ benefit\ for\ expecting\ mothers|ringette\ credit\ benefits\ for\ expecting\ mothers|ringette\ credit\ benefit\ for\ pregnant\ women|ringette\ credit\ benefits\ for\ pregnant\ women|ringette\ credit\ benefit\ helpline|ringette\ credit\ benefits\ helpline|ringette\ credit\ benefit\ hotline|ringette\ credit\ benefits\ hotline|ringette\ credit\ benefit\ center|ringette\ credit\ benefits\ center|ringette\ credit\ benefit\ centre|ringette\ credit\ benefits\ centre|ringette\ credit\ benefit\ office|ringette\ credit\ benefits\ office|ringette\ credit\ benefit\ desk|ringette\ credit\ benefits\ desk|ringette\ credit\ benefit\ line|ringette\ credit\ benefits\ line|ringette\ credit\ benefit\ \$3000|ringette\ credit\ benefits\ \$3000|ringette\ credit\ benefit\ worth\ \$3000|ringette\ credit\ benefits\ worth\ \$3000|ringette\ credit\ benefit\ up\ to\ \$3000|ringette\ credit\ benefits\ up\ to\ \$3000|ringette\ credit\ benefit\ \$525|ringette\ credit\ benefits\ \$525|ringette\ credit\ benefit\ \$575|ringette\ credit\ benefits\ \$575|ringette\ credit\ benefit\ twice\ a\ month|ringette\ credit\ benefits\ twice\ a\ month|ringette\ credit\ benefit\ twice\ a\ year|ringette\ credit\ benefits\ twice\ a\ year|ringette\ credit\ benefit\ once\ a\ month|ringette\ credit\ benefits\ once\ a\ month|ringette\ credit\ benefit\ once\ a\ year|ringette\ credit\ benefits\ once\ a\ year|ringette\ credit\ benefit\.\.|ringette\ credit\ benefits\.\.|free\ ringette\-credit\ benefit|free\ ringette\-credit\ benefits|includes\ ringette\-credit\ benefit|includes\ ringette\-credit\ benefits|with\ ringette\-credit\ benefit|with\ ringette\-credit\ benefits|our\ ringette\-credit\ benefit|our\ ringette\-credit\ benefits|your\ ringette\-credit\ benefit|your\ ringette\-credit\ benefits|a\ ringette\-credit\ benefits|the\ ringette\-credit\ benefit|monthly\ ringette\-credit\ benefit|monthly\ ringette\-credit\ benefits|annual\ ringette\-credit\ benefit|annual\ ringette\-credit\ benefits|generous\ ringette\-credit\ benefit|generous\ ringette\-credit\ benefits|paid\ ringette\-credit\ benefit|paid\ ringette\-credit\ benefits|ringette\-credit\ benefits\ for\ employees|ringette\-credit\ benefits\ for\ all\ staff|ringette\-credit\ benefits\ for\ all\ employees|ringette\-credit\ benefits\ for\ team|ringette\-credit\ benefit\ for\ volunteers|ringette\-credit\ benefits\ for\ volunteers|ringette\-credit\ benefit\ for\ workers|ringette\-credit\ benefits\ for\ workers|ringette\-credit\ benefit\ for\ everyone|ringette\-credit\ benefits\ for\ everyone|ringette\-credit\ benefit\ for\ team\ members|ringette\-credit\ benefits\ for\ team\ members|ringette\-credit\ benefit\ for\ colleagues|ringette\-credit\ benefits\ for\ colleagues|ringette\-credit\ benefit\ for\ contractors|ringette\-credit\ benefits\ for\ contractors|ringette\-credit\ benefit\ for\ interns|ringette\-credit\ benefits\ for\ interns|ringette\-credit\ benefit\ package|ringette\-credit\ benefits\ package|ringette\-credit\ benefit\ scheme|ringette\-credit\ benefits\ scheme|ringette\-credit\ benefit\ policy|ringette\-credit\ benefits\ policy|ringette\-credit\ benefit\ perk|ringette\-credit\ benefits\ perk|ringette\-credit\ benefit\ options|ringette\-credit\ benefits\ options|ringette\ credit\ benefit\ \$3500|ringette\ credit\ benefits\ \$3500|ringette\ credit\ benefit\ worth\ \$3500|ringette\ credit\ benefits\ worth\ \$3500|ringette\ credit\ benefit\ up\ to\ \$3500|ringette\ credit\ benefits\ up\ to\ \$3500|ringette\ credit\ benefit\ \$625|ringette\ credit\ benefits\ \$625|ringette\ credit\ benefit\ \$675|ringette\ credit\ benefits\ \$675|ringette\ credit\ benefit\ for\ stepparents|ringette\ credit\ benefits\ for\ stepparents|ringette\ credit\ benefit\ for\ stepmothers|ringette\ credit\ benefits\ for\ stepmothers|ringette\ credit\ benefit\ for\ stepfathers|ringette\ credit\ benefits\ for\ stepfathers|ringette\ credit\ benefit\ for\ godparents|ringette\ credit\ benefits\ for\ godparents|ringette\ credit\ benefit\ for\ godmothers|ringette\ credit\ benefits\ for\ godmothers|ringette\ credit\ benefit\ for\ godfathers|ringette\ credit\ benefits\ for\ godfathers|ringette\ credit\ benefit\ for\ boyfriends|ringette\ credit\ benefits\ for\ boyfriends|ringette\ credit\ benefit\ for\ girlfriends|ringette\ credit\ benefits\ for\ girlfriends|ringette\ credit\ benefit\ marketplace|ringette\ credit\ benefits\ marketplace|ringette\ credit\ benefit\ store|ringette\ credit\ benefits\ store|ringette\ credit\ benefit\ shop|ringette\ credit\ benefits\ shop|ringette\ credit\ benefit\ catalog|ringette\ credit\ benefits\ catalog|ringette\ credit\ benefit\ catalogue|ringette\ credit\ benefits\ catalogue|ringette\ credit\ benefit\ directory|ringette\ credit\ benefits\ directory|ringette\ credit\ benefit\ guide|ringette\ credit\ benefits\ guide|ringette\ credit\ benefit\ handbook|ringette\ credit\ benefits\ handbook|ringette\ credit\ benefit\ every\ other\ month|ringette\ credit\ benefits\ every\ other\ month|ringette\ credit\ benefit\ every\ other\ year|ringette\ credit\ benefits\ every\ other\ year|ringette\ credit\ benefit\ every\ other\ week|ringette\ credit\ benefits\ every\ other\ week|ringette\ credit\ benefit\ twice\ weekly|ringette\ credit\ benefits\ twice\ weekly|ringette\ credit\ benefit\ twice\ monthly|ringette\ credit\ benefits\ twice\ monthly|ringette\ credit\ benefit\ twice\ yearly|ringette\ credit\ benefits\ twice\ yearly|ringette\ credit\ benefit\ once\ weekly|ringette\ credit\ benefits\ once\ weekly|ringette\ credit\ benefits\.\.\.|"ringette\ credit\ benefit"|"ringette\ credit\ benefits"|'ringette\ credit\ benefit'|'ringette\ credit\ benefits'|“ringette\ credit\ benefit”|“ringette\ credit\ benefits”|‘ringette\ credit\ benefit’|‘ringette\ credit\ benefits’|\[ringette\ credit\ benefit\]|\[ringette\ credit\ benefits\]|\{ringette\ credit\ benefit\}|\{ringette\ credit\ benefits\}|«ringette\ credit\ benefit»|«ringette\ credit\ benefits»|\(ringette\ credit\ benefit|\(ringette\ credit\ benefits|\[ringette\ credit\ benefit|\[ringette\ credit\ benefits|ringette​\ credit\ benefit|ringette​\ credit\ benefits|ringette\ credit\ bene​fit|ringette\ credit\ bene​fits|ringette‌\ credit\ benefit|ringette‌\ credit\ benefits|ringette\ credit\ bene‌fit|ringette\ credit\ bene‌fits|ringette‍\ credit\ benefit|ringette‍\ credit\ benefits|ringette\ credit\ bene‍fit|ringette\ credit\ bene‍fits|ringette­\ credit\ benefit|ringette­\ credit\ benefits|ringette\ credit\ bene­fit|ringette\ credit\ bene­fits|ringette⁠\ credit\ benefit|ringette⁠\ credit\ benefits|ringette\ credit\ bene⁠fit|ringette\ credit\ bene⁠fits|ringette﻿\ credit\ benefit|ringette﻿\ credit\ benefits|ringette\ credit\ bene﻿fit|ringette\ credit\ bene﻿fits|ringette\ credit\ benefit\ \&\ perks|ringette\ credit\ benefits\ \&\ perks|ringette\ credit\ benefit\ \+\ perks|ringette\ credit\ benefits\ \+\ perks|ringette\ credit\ benefit\ \&\ benefits|ringette\ credit\ benefits\ \&\ benefits|ringette\ credit\ benefit\ \+\ benefits|ringette\ credit\ benefits\ \+\ benefits|ringette\ credit\ benefit\ \&\ extras|ringette\ credit\ benefits\ \&\ extras|ringette\ credit\ benefit\ \+\ extras|ringette\ credit\ benefits\ \+\ extras|plus\ ringette\ credit\ benefit|plus\ ringette\ credit\ benefits|plus\ ringette\ credit\ benefit\ program|plus\ ringette\ credit\ benefits\ program|also\ ringette\ credit\ benefit|also\ ringette\ credit\ benefits|also\ ringette\ credit\ benefit\ program|also\ ringette\ credit\ benefits\ program|our\ ringette\ credit\ benefit\ scheme|our\ ringette\ credit\ benefits\ scheme|our\ ringette\ credit\ benefit\ perk|our\ ringette\ credit\ benefits\ perk|your\ ringette\ credit\ benefits\ program|your\ ringette\ credit\ benefits\ plan|your\ ringette\ credit\ benefit\ package|your\ ringette\ credit\ benefits\ package|your\ ringette\ credit\ benefit\ scheme|your\ ringette\ credit\ benefits\ scheme|your\ ringette\ credit\ benefit\ perk|your\ ringette\ credit\ benefits\ perk|the\ ringette\ credit\ benefits\ program|the\ ringette\ credit\ benefits\ scheme|the\ ringette\ credit\ benefits\ perk|a\ ringette\ credit\ benefits\ scheme|a\ ringette\ credit\ benefits\ perk|free\ ringette\ credit\ benefit\ package|free\ ringette\ credit\ benefits\ package|free\ ringette\ credit\ benefit\ scheme|free\ ringette\ credit\ benefits\ scheme|free\ ringette\ credit\ benefit\ perk|free\ ringette\ credit\ benefits\ perk|staff\ ringette\ credit\ benefits\ program|staff\ ringette\ credit\ benefit\ plan|staff\ ringette\ credit\ benefits\ plan|staff\ ringette\ credit\ benefit\ package|staff\ ringette\ credit\ benefits\ package|staff\ ringette\ credit\ benefit\ scheme|staff\ ringette\ credit\ benefits\ scheme|staff\ ringette\ credit\ benefit\ perk|staff\ ringette\ credit\ benefits\ perk|employee\ ringette\ credit\ benefits\ plan|employee\ ringette\ credit\ benefit\ package|employee\ ringette\ credit\ benefits\ package|employee\ ringette\ credit\ benefit\ scheme|employee\ ringette\ credit\ benefits\ scheme|employee\ ringette\ credit\ benefit\ perk|employee\ ringette\ credit\ benefits\ perk|monthly\ ringette\ credit\ benefit\ scheme|monthly\ ringette\ credit\ benefits\ scheme|monthly\ ringette\ credit\ benefit\ perk|monthly\ ringette\ credit\ benefits\ perk|annual\ ringette\ credit\ benefits\ program|annual\ ringette\ credit\ benefits\ plan|annual\ ringette\ credit\ benefits\ package|annual\ ringette\ credit\ benefit\ scheme|annual\ ringette\ credit\ benefits\ scheme|annual\ ringette\ credit\ benefit\ perk|annual\ ringette\ credit\ benefits\ perk|generous\ ringette\ credit\ benefits\ plan|generous\ ringette\ credit\ benefits\ package|generous\ ringette\ credit\ benefit\ scheme|generous\ ringette\ credit\ benefits\ scheme|generous\ ringette\ credit\ benefit\ perk|generous\ ringette\ credit\ benefits\ perk|paid\ ringette\ credit\ benefit\ program|paid\ ringette\ credit\ benefits\ program|paid\ ringette\ credit\ benefit\ plan|paid\ ringette\ credit\ benefits\ plan|paid\ ringette\ credit\ benefit\ package|paid\ ringette\ credit\ benefits\ package|paid\ ringette\ credit\ benefit\ scheme|paid\ ringette\ credit\ benefits\ scheme|paid\ ringette\ credit\ benefit\ perk|paid\ ringette\ credit\ benefits\ perk|includes\ ringette\ credit\ benefits\ program|includes\ ringette\ credit\ benefit\ plan|includes\ ringette\ credit\ benefits\ plan|includes\ ringette\ credit\ benefit\ package|includes\ ringette\ credit\ benefits\ package|includes\ ringette\ credit\ benefit\ scheme|includes\ ringette\ credit\ benefits\ scheme|includes\ ringette\ credit\ benefit\ perk|includes\ ringette\ credit\ benefits\ perk|with\ ringette\ credit\ benefit\ program|with\ ringette\ credit\ benefits\ program|with\ ringette\ credit\ benefit\ plan|with\ ringette\ credit\ benefits\ plan|with\ ringette\ credit\ benefit\ package|with\ ringette\ credit\ benefits\ package|with\ ringette\ credit\ benefit\ scheme|with\ ringette\ credit\ benefits\ scheme|with\ ringette\ credit\ benefit\ perk|with\ ringette\ credit\ benefits\ perk|ringette\ credit\ benefit\ for\ fiances|ringette\ credit\ benefits\ for\ fiances|ringette\ credit\ benefit\ for\ fiancees|ringette\ credit\ benefits\ for\ fiancees|ringette\ credit\ benefit\ for\ roommates|ringette\ credit\ benefits\ for\ roommates|ringette\ credit\ benefit\ for\ housemates|ringette\ credit\ benefits\ for\ housemates|ringette\ credit\ benefit\ for\ neighbors|ringette\ credit\ benefits\ for\ neighbors|ringette\ credit\ benefit\ for\ neighbours|ringette\ credit\ benefits\ for\ neighbours|ringette\ credit\ benefit\ for\ guests|ringette\ credit\ benefits\ for\ guests|ringette\ credit\ benefit\ for\ visitors|ringette\ credit\ benefits\ for\ visitors|ringette\ credit\ benefit\ lounge|ringette\ credit\ benefits\ lounge|ringette\ credit\ benefit\ room|ringette\ credit\ benefits\ room|ringette\ credit\ benefit\ space|ringette\ credit\ benefits\ space|ringette\ credit\ benefit\ area|ringette\ credit\ benefits\ area|ringette\ credit\ benefit\ zone|ringette\ credit\ benefits\ zone|ringette\ credit\ benefit\ corner|ringette\ credit\ benefits\ corner|ringette\ credit\ benefit\ hub|ringette\ credit\ benefits\ hub|ringette\ credit\ benefit\ club|ringette\ credit\ benefits\ club|ringette\ credit\ benefit\ \$4000|ringette\ credit\ benefits\ \$4000|ringette\ credit\ benefit\ worth\ \$4000|ringette\ credit\ benefits\ worth\ \$4000|ringette\ credit\ benefit\ up\ to\ \$4000|ringette\ credit\ benefits\ up\ to\ \$4000|ringette\ credit\ benefit\ \$725|ringette\ credit\ benefits\ \$725|ringette\ credit\ benefit\ \$775|ringette\ credit\ benefits\ \$775|ringette\ credit\ benefit\ every\ fortnight|ringette\ credit\ benefits\ every\ fortnight|ringette\ credit\ benefit\ fortnightly|ringette\ credit\ benefits\ fortnightly|ringette\ credit\ benefit\ biweekly|ringette\ credit\ benefits\ biweekly|ringette\ credit\ benefit\ every\ two\ weeks|ringette\ credit\ benefits\ every\ two\ weeks|ringette\ credit\ benefit\ every\ two\ months|ringette\ credit\ benefits\ every\ two\ months|ringette\ credit\ benefit\~|ringette\ credit\ benefits\~|ringette\ credit\ benefit\*|ringette\ credit\ benefits\*|ringette\ credit\ benefit\ for\ landlords|ringette\ credit\ benefits\ for\ landlords|ringette\ credit\ benefit\ for\ landladies|ringette\ credit\ benefits\ for\ landladies|ringette\ credit\ benefit\ for\ tenants|ringette\ credit\ benefits\ for\ tenants|ringette\ credit\ benefit\ for\ renters|ringette\ credit\ benefits\ for\ renters|ringette\ credit\ benefit\ for\ homeowners|ringette\ credit\ benefits\ for\ homeowners|ringette\ credit\ benefit\ for\ residents|ringette\ credit\ benefits\ for\ residents|ringette\ credit\ benefit\ for\ occupants|ringette\ credit\ benefits\ for\ occupants|ringette\ credit\ benefit\ for\ dwellers|ringette\ credit\ benefits\ for\ dwellers|ringette\ credit\ benefit\ for\ lodgers|ringette\ credit\ benefits\ for\ lodgers|ringette\ credit\ benefit\ for\ boarders|ringette\ credit\ benefits\ for\ boarders|ringette\ credit\ benefit\ arena|ringette\ credit\ benefits\ arena|ringette\ credit\ benefit\ stadium|ringette\ credit\ benefits\ stadium|ringette\ credit\ benefit\ venue|ringette\ credit\ benefits\ venue|ringette\ credit\ benefit\ campus|ringette\ credit\ benefits\ campus|ringette\ credit\ benefit\ facility|ringette\ credit\ benefits\ facility|ringette\ credit\ benefit\ complex|ringette\ credit\ benefits\ complex|ringette\ credit\ benefit\ pavilion|ringette\ credit\ benefits\ pavilion|ringette\ credit\ benefit\ terrace|ringette\ credit\ benefits\ terrace|ringette\ credit\ benefit\ balcony|ringette\ credit\ benefits\ balcony|ringette\ credit\ benefit\ deck|ringette\ credit\ benefits\ deck|ringette\ credit\ benefit\ patio|ringette\ credit\ benefits\ patio|ringette\ credit\ benefit\ \$4500|ringette\ credit\ benefits\ \$4500|ringette\ credit\ benefit\ worth\ \$4500|ringette\ credit\ benefits\ worth\ \$4500|ringette\ credit\ benefit\ up\ to\ \$4500|ringette\ credit\ benefits\ up\ to\ \$4500|ringette\ credit\ benefit\ \$825|ringette\ credit\ benefits\ \$825|ringette\ credit\ benefit\ \$875|ringette\ credit\ benefits\ \$875|ringette\ credit\ benefit\ each\ quarter|ringette\ credit\ benefits\ each\ quarter|ringette\ credit\ benefit\ per\ quarter|ringette\ credit\ benefits\ per\ quarter|ringette\ credit\ benefit\ every\ semester|ringette\ credit\ benefits\ every\ semester|ringette\ credit\ benefit\ each\ semester|ringette\ credit\ benefits\ each\ semester|ringette\ credit\ benefit\ per\ semester|ringette\ credit\ benefits\ per\ semester|ringette\ credit\ benefit\ every\ trimester|ringette\ credit\ benefits\ every\ trimester|ringette\ credit\ benefit\^|ringette\ credit\ benefits\^|ringette\ credit\ benefit\#|ringette\ credit\ benefits\#|ringette\ credit\ benefit@|ringette\ credit\ benefits@|•ringette\ credit\ benefit|•ringette\ credit\ benefits|\*\ ringette\ credit\ benefit|\*\ ringette\ credit\ benefits|>\ ringette\ credit\ benefit|>\ ringette\ credit\ benefits|—\ ringette\ credit\ benefit|—\ ringette\ credit\ benefits|–\ ringette\ credit\ benefit|–\ ringette\ credit\ benefits|enjoy\ ringette\ credit\ benefit|enjoy\ ringette\ credit\ benefits|enjoy\ ringette\ credit\ benefit\ program|enjoy\ ringette\ credit\ benefits\ program|get\ ringette\ credit\ benefit|get\ ringette\ credit\ benefits|get\ ringette\ credit\ benefit\ program|get\ ringette\ credit\ benefits\ program|receive\ ringette\ credit\ benefit|receive\ ringette\ credit\ benefits|receive\ ringette\ credit\ benefit\ program|receive\ ringette\ credit\ benefits\ program|offering\ ringette\ credit\ benefit|offering\ ringette\ credit\ benefits|offering\ ringette\ credit\ benefit\ program|offering\ ringette\ credit\ benefits\ program|providing\ ringette\ credit\ benefit|providing\ ringette\ credit\ benefits|providing\ ringette\ credit\ benefit\ program|providing\ ringette\ credit\ benefits\ program|featuring\ ringette\ credit\ benefit|featuring\ ringette\ credit\ benefits|featuring\ ringette\ credit\ benefit\ program|featuring\ ringette\ credit\ benefits\ program|ringette\ credit\ benefit\ \&\ rewards|ringette\ credit\ benefits\ \&\ rewards|ringette\ credit\ benefit\ \+\ rewards|ringette\ credit\ benefits\ \+\ rewards|ringette\ credit\ benefit\ \&\ savings|ringette\ credit\ benefits\ \&\ savings|ringette\ credit\ benefit\ \+\ savings|ringette\ credit\ benefits\ \+\ savings|ringette\ credit\ benefit\ \&\ discounts|ringette\ credit\ benefits\ \&\ discounts|ringette\ credit\ benefit\ \+\ discounts|ringette\ credit\ benefits\ \+\ discounts|‹ringette\ credit\ benefit›|‹ringette\ credit\ benefits›|„ringette\ credit\ benefit“|„ringette\ credit\ benefits“|〈ringette\ credit\ benefit〉|〈ringette\ credit\ benefits〉|​ringette\ credit\ benefit|​ringette\ credit\ benefits|ringette\ credit\ benefit​|ringette\ credit\ benefits​|⁠ringette\ credit\ benefit|⁠ringette\ credit\ benefits|ringette\ credit\ benefit⁠|ringette\ credit\ benefits⁠|﻿ringette\ credit\ benefit|﻿ringette\ credit\ benefits|ringette\ credit\ benefit﻿|ringette\ credit\ benefits﻿|great\ ringette\ credit\ benefit|great\ ringette\ credit\ benefits|great\ ringette\ credit\ benefit\ program|discounted\ ringette\ credit\ benefit|discounted\ ringette\ credit\ benefits|discounted\ ringette\ credit\ benefit\ program|employer\-paid\ ringette\ credit\ benefit|employer\-paid\ ringette\ credit\ benefits|employer\-paid\ ringette\ credit\ benefit\ program|company\-paid\ ringette\ credit\ benefit|company\-paid\ ringette\ credit\ benefits|company\-paid\ ringette\ credit\ benefit\ program|exclusive\ ringette\ credit\ benefit|exclusive\ ringette\ credit\ benefits|exclusive\ ringette\ credit\ benefit\ program|premium\ ringette\ credit\ benefit|premium\ ringette\ credit\ benefits|premium\ ringette\ credit\ benefit\ program|ringette\ credit\ benefit\ after\ probation|ringette\ credit\ benefits\ after\ probation|ringette\ credit\ benefit\ for\ part\-time\ employees|ringette\ credit\ benefits\ for\ part\-time\ employees|ringette\ credit\ benefit\ for\ full\-time\ employees|ringette\ credit\ benefits\ for\ full\-time\ employees|ringette\ credit\ benefit\?\?|ringette\ credit\ benefits\?\?|ringette\ credit\ benefits!\?|ringette\ credit\ benefit\ for\ customers|ringette\ credit\ benefits\ for\ customers|ringette\ credit\ benefit\ for\ clients|ringette\ credit\ benefits\ for\ clients|ringette\ credit\ benefits\ for\ members|ringette\ credit\ benefit\ for\ subscribers|ringette\ credit\ benefits\ for\ subscribers|ringette\ credit\ benefit\ for\ patrons|ringette\ credit\ benefits\ for\ patrons|ringette\ credit\ benefit\ for\ shoppers|ringette\ credit\ benefits\ for\ shoppers|ringette\ credit\ benefit\ for\ buyers|ringette\ credit\ benefits\ for\ buyers|ringette\ credit\ benefit\ for\ users|ringette\ credit\ benefits\ for\ users|ringette\ credit\ benefit\ studio|ringette\ credit\ benefits\ studio|ringette\ credit\ benefit\ gymnasium|ringette\ credit\ benefits\ gymnasium|ringette\ credit\ benefit\ courtyard|ringette\ credit\ benefits\ courtyard|ringette\ credit\ benefit\ garden|ringette\ credit\ benefits\ garden|ringette\ credit\ benefit\ rooftop|ringette\ credit\ benefits\ rooftop|ringette\ credit\ benefit\ clubhouse|ringette\ credit\ benefits\ clubhouse|ringette\ credit\ benefit\ lodge|ringette\ credit\ benefits\ lodge|ringette\ credit\ benefit\ resort|ringette\ credit\ benefits\ resort|ringette\ credit\ benefit\ \$5000|ringette\ credit\ benefits\ \$5000|ringette\ credit\ benefit\ worth\ \$5000|ringette\ credit\ benefits\ worth\ \$5000|ringette\ credit\ benefit\ up\ to\ \$5000|ringette\ credit\ benefits\ up\ to\ \$5000|ringette\ credit\ benefit\ \$925|ringette\ credit\ benefits\ \$925|ringette\ credit\ benefit\ \$975|ringette\ credit\ benefits\ \$975|ringette\ credit\ benefit\ per\ annum|ringette\ credit\ benefits\ per\ annum|ringette\ credit\ benefit\ each\ trimester|ringette\ credit\ benefits\ each\ trimester|ringette\ credit\ benefit\ per\ trimester|ringette\ credit\ benefits\ per\ trimester|ringette\ credit\ benefit\ every\ academic\ year|ringette\ credit\ benefits\ every\ academic\ year|ringette\ credit\ benefit\ each\ academic\ year|ringette\ credit\ benefits\ each\ academic\ year|claim\ ringette\ credit\ benefit|claim\ ringette\ credit\ benefits|redeem\ ringette\ credit\ benefit|redeem\ ringette\ credit\ benefits|unlock\ ringette\ credit\ benefit|unlock\ ringette\ credit\ benefits|access\ ringette\ credit\ benefit|access\ ringette\ credit\ benefits|explore\ ringette\ credit\ benefit|explore\ ringette\ credit\ benefits|discover\ ringette\ credit\ benefit|discover\ ringette\ credit\ benefits|ringette\ credit\ benefit\ \&\ bonuses|ringette\ credit\ benefits\ \&\ bonuses|ringette\ credit\ benefit\ \+\ bonuses|ringette\ credit\ benefits\ \+\ bonuses|ringette\ credit\ benefit\ \&\ offers|ringette\ credit\ benefits\ \&\ offers|ringette\ credit\ benefit\ \+\ offers|ringette\ credit\ benefits\ \+\ offers|ringette\ credit\ benefit\ \&\ deals|ringette\ credit\ benefits\ \&\ deals|ringette\ credit\ benefit\ \+\ deals|ringette\ credit\ benefits\ \+\ deals|《ringette\ credit\ benefit》|《ringette\ credit\ benefits》|「ringette\ credit\ benefit」|「ringette\ credit\ benefits」|【ringette\ credit\ benefit】|【ringette\ credit\ benefits】|ringette\ credit\ benefit%|ringette\ credit\ benefits%|amazing\ ringette\ credit\ benefit|amazing\ ringette\ credit\ benefits|amazing\ ringette\ credit\ benefit\ program|wonderful\ ringette\ credit\ benefit|wonderful\ ringette\ credit\ benefits|wonderful\ ringette\ credit\ benefit\ program|outstanding\ ringette\ credit\ benefit|outstanding\ ringette\ credit\ benefits|outstanding\ ringette\ credit\ benefit\ program|exceptional\ ringette\ credit\ benefit|exceptional\ ringette\ credit\ benefits|exceptional\ ringette\ credit\ benefit\ program|special\ ringette\ credit\ benefit|special\ ringette\ credit\ benefits|special\ ringette\ credit\ benefit\ program|unique\ ringette\ credit\ benefit|unique\ ringette\ credit\ benefits|unique\ ringette\ credit\ benefit\ program|\$200\ ringette\ credit\ benefit|\$200\ ringette\ credit\ benefits|\$500\ ringette\ credit\ benefit|\$500\ ringette\ credit\ benefits|ringette\ credit\ benefit\ up\ to\ \$500|ringette\ credit\ benefits\ up\ to\ \$500|ringette\ credit\ benefit\ on\ fridays|ringette\ credit\ benefits\ on\ fridays|ringette\ credit\ benefit\ on\ weekends|ringette\ credit\ benefits\ on\ weekends|ringette\ credit\ benefit\ every\ friday|ringette\ credit\ benefit\ each\ friday|ringette\ credit\ benefit\ for\ athletes|ringette\ credit\ benefits\ for\ athletes|ringette\ credit\ benefit\ for\ players|ringette\ credit\ benefits\ for\ players|ringette\ credit\ benefit\ for\ coaches|ringette\ credit\ benefits\ for\ coaches|ringette\ credit\ benefit\ for\ referees|ringette\ credit\ benefits\ for\ referees|ringette\ credit\ benefit\ for\ spectators|ringette\ credit\ benefits\ for\ spectators|ringette\ credit\ benefit\ for\ fans|ringette\ credit\ benefits\ for\ fans|ringette\ credit\ benefit\ for\ supporters|ringette\ credit\ benefits\ for\ supporters|ringette\ credit\ benefit\ field|ringette\ credit\ benefits\ field|ringette\ credit\ benefit\ court|ringette\ credit\ benefits\ court|ringette\ credit\ benefit\ pitch|ringette\ credit\ benefits\ pitch|ringette\ credit\ benefit\ rink|ringette\ credit\ benefits\ rink|ringette\ credit\ benefit\ pool|ringette\ credit\ benefits\ pool|ringette\ credit\ benefit\ track|ringette\ credit\ benefits\ track|ringette\ credit\ benefit\ trail|ringette\ credit\ benefits\ trail|ringette\ credit\ benefit\ beach|ringette\ credit\ benefits\ beach|ringette\ credit\ benefit\ \$5500|ringette\ credit\ benefits\ \$5500|ringette\ credit\ benefit\ worth\ \$5500|ringette\ credit\ benefits\ worth\ \$5500|ringette\ credit\ benefit\ up\ to\ \$5500|ringette\ credit\ benefits\ up\ to\ \$5500|ringette\ credit\ benefit\ \$1025|ringette\ credit\ benefits\ \$1025|ringette\ credit\ benefit\ \$1075|ringette\ credit\ benefits\ \$1075|ringette\ credit\ benefit\ each\ season|ringette\ credit\ benefits\ each\ season|ringette\ credit\ benefit\ per\ season|ringette\ credit\ benefits\ per\ season|ringette\ credit\ benefit\ every\ term|ringette\ credit\ benefits\ every\ term|ringette\ credit\ benefit\ each\ term|ringette\ credit\ benefits\ each\ term|ringette\ credit\ benefit\ per\ term|ringette\ credit\ benefits\ per\ term|join\ ringette\ credit\ benefit|join\ ringette\ credit\ benefits|try\ ringette\ credit\ benefit|try\ ringette\ credit\ benefits|book\ ringette\ credit\ benefit|book\ ringette\ credit\ benefits|reserve\ ringette\ credit\ benefit|reserve\ ringette\ credit\ benefits|schedule\ ringette\ credit\ benefit|schedule\ ringette\ credit\ benefits|attend\ ringette\ credit\ benefit|attend\ ringette\ credit\ benefits|ringette\ credit\ benefit\ \&\ prizes|ringette\ credit\ benefits\ \&\ prizes|ringette\ credit\ benefit\ \+\ prizes|ringette\ credit\ benefits\ \+\ prizes|ringette\ credit\ benefit\ \&\ gifts|ringette\ credit\ benefits\ \&\ gifts|ringette\ credit\ benefit\ \+\ gifts|ringette\ credit\ benefits\ \+\ gifts|ringette\ credit\ benefit\ \&\ treats|ringette\ credit\ benefits\ \&\ treats|ringette\ credit\ benefit\ \+\ treats|ringette\ credit\ benefits\ \+\ treats|〔ringette\ credit\ benefit〕|〔ringette\ credit\ benefits〕|『ringette\ credit\ benefit』|『ringette\ credit\ benefits』|ringette\ credit\ benefit_|ringette\ credit\ benefits_|ringette\ credit\ benefit>|ringette\ credit\ benefits>|our\ weekly\ ringette\ credit\ benefit|our\ weekly\ ringette\ credit\ benefits|our\ monthly\ ringette\ credit\ benefit|our\ monthly\ ringette\ credit\ benefits|ringette\ credit\ benefits\ of\ \$75|weekly\ ringette\ credit\ benefits\ package|ringette\ credit\ benefit\ for\ casual\ staff|ringette\ credit\ benefits\ for\ casual\ staff|ringette\ credit\ benefit\ for\ agency\ staff|ringette\ credit\ benefits\ for\ agency\ staff|ringette\ credit\ benefit\ for\ associates|ringette\ credit\ benefits\ for\ associates|ringette\ credit\ benefit\ for\ consultants|ringette\ credit\ benefits\ for\ consultants|ringette\ credit\ benefit\ for\ bar\ staff|ringette\ credit\ benefits\ for\ bar\ staff|ringette\ credit\ benefit\ for\ leadership|ringette\ credit\ benefits\ for\ leadership|ringette\ credit\ benefit\ for\ supervisors|ringette\ credit\ benefits\ for\ supervisors|ringette\ credit\ benefit\ of\ 200\ dollars|ringette\ credit\ benefits\ of\ 200\ dollars|ringette\ credit\ benefit\ for\ employees\ only|ringette\ credit\ benefits\ for\ employees\ only|ringette\ credit\ benefit\ up\ to\ \$50|ringette\ credit\ benefits\ up\ to\ \$50|ringette\ credit\ benefit\ \$50|ringette\ credit\ benefits\ \$50|ringette\ credit\ benefit\ \-\ free|ringette\ credit\ benefits\ \-\ free|ringette\ credit\ benefit\ starting\ now|ringette\ credit\ benefits\ starting\ now|unlimited\ ringette\ credit\ benefit|unlimited\ ringette\ credit\ benefits|unlimited\ ringette\ credit\ benefit\ program|full\ ringette\ credit\ benefit|full\ ringette\ credit\ benefits|full\ ringette\ credit\ benefit\ program|comprehensive\ ringette\ credit\ benefit|comprehensive\ ringette\ credit\ benefits|comprehensive\ ringette\ credit\ benefit\ program|onsite\ ringette\ credit\ benefit|onsite\ ringette\ credit\ benefits|onsite\ ringette\ credit\ benefit\ program|on\-site\ ringette\ credit\ benefit|on\-site\ ringette\ credit\ benefits|on\-site\ ringette\ credit\ benefit\ program|ringette\ credit\ benefit\ programme|ringette\ credit\ benefits\ programme|ringette\ credit\ benefit\ programmes|ringette\ credit\ benefit\ \(annual\)|ringette\ credit\ benefits\ \(annual\)|ringette\ credit\ benefit\ covered|ringette\ credit\ benefits\ covered|ringette\ credit\ benefit\ upon\ joining|ringette\ credit\ benefits\ upon\ joining|ringette\ credit\ benefit\ on\ joining|ringette\ credit\ benefit\ when\ you\ join|ringette\ credit\ benefit\ program:|ringette\ credit\ benefit\ program\?|ringette\ credit\ benefits\ program:|\*\*ringette\ credit\ benefit\ program\*\*|\*ringette\ credit\ benefit\ program\*|ringette\ credit\ benefit\ deals|ringette\ credit\ benefit\ offers|ringette\ credit\ benefits\ deals|ringette\ credit\ benefits\ offers|ringette\ credit\ benefit\ included\?|ringette\ credit\ benefits\ included\?|ringette\ credit\ benefit\ guaranteed|ringette\ credit\ benefits\ guaranteed|ringette\ credit\ benefit\ on\ us|ringette\ credit\ benefits\ on\ us|ringette\ credit\ benefit\ too|ringette\ credit\ benefits\ too|ringette\ credit\ benefit\ in\ pay|ringette\ credit\ benefits\ in\ pay|ringette\ credit\ benefit\ \(level\ 2\)|ringette\ credit\ benefits\ \(level\ 2\)|ringette\ credit\ benefit\ level\ 2|ringette\ credit\ benefits\ level\ 2|ringette\ credit\ benefit\ \(level\ 3\)|ringette\ credit\ benefit\ level\ 3)[.!)]?$/.test(x));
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
