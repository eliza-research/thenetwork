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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:lindy\ allowance\ benefit|lindy\ allowance\ benefit\ program|lindy\ allowance\ provided\ benefit|lindy\ allowance\ allowance\ benefit|lindy\ allowance\ stipend\ benefit|lindy\ allowance\ coverage\ benefit|lindy\ allowance\ perk\ benefit\ program|lindy\ allowance\ access\ benefit\ program|lindy\ allowance\ benefit\ provided|employee\ lindy\ allowance\ benefit|lindy\ allowance\ benefit\ program\ provided|lindy\ allowance\ benefits|lindy\ allowance\ benefit\ included|lindy\ allowance\ benefit\ package|includes\ lindy\ allowance\ benefit|free\ lindy\ allowance\ benefit|lindy\ allowance\ benefit\-program|lindy\-allowance\ benefit\-program|lindy\ allowance\ benefit\ plan|lindy\ allowance\ benefit\ offered|lindy\ allowance\ benefits\ program|lindy\ allowance\-benefit|lindy\-allowance\ benefit|lindy\-allowance\-benefit|lindy\ allowance\-benefit\ program|lindy\ allowance\ benefits\ package|employee\ lindy\ allowance\ benefits|lindy\ allowance\ benefits\ included|lindy\-allowance\ benefits|lindy\ allowance\ benefits\ plan|lindy\ allowance\ benefits\ offered|includes\ lindy\ allowance\ benefits|free\ lindy\ allowance\ benefits|a\ lindy\ allowance\ benefit|the\ lindy\ allowance\ benefit|\(lindy\ allowance\ benefit\)|lindy\ allowance\ benefit\?|lindy\ allowance\ benefit:|lindy–allowance\ benefit|a\ lindy\ allowance\ benefits|the\ lindy\ allowance\ benefits|free\ lindy\ allowance\ benefits\ program|includes\ lindy\ allowance\ benefit\ program|free\ lindy\ allowance\ benefit\ program|lindy\ allowance\ benefit\ available|lindy\ allowance\ benefits\ available|our\ lindy\ allowance\ benefit|with\ lindy\ allowance\ benefit|lindy\ allowance–benefit|lindy\ allowance\ benefit\ for\ employees|lindy\ allowance\ benefits\ for\ employees|lindy\ allowance\ benefit\ for\ staff|lindy\ allowance\ benefits\ for\ staff|lindy\ allowance\ benefit\ for\ all\ staff|lindy\ allowance\ benefits\ for\ all\ staff|lindy—allowance\ benefit|lindy\ allowance—benefit|lindy—allowance\ benefits|lindy\ allowance—benefits|lindy–allowance\ benefits|lindy\ allowance–benefits|lindy\ allowance\-benefits|lindy\-allowance\-benefits|lindy\ allowance\-benefits\ program|lindy\-allowance\ benefits\ program|lindy\ allowance\ benefit\ for\ all\ employees|lindy\ allowance\ benefits\ for\ all\ employees|lindy\-allowance\ benefit\ program|lindy\-allowance\ benefit\ plan|lindy\-allowance\ benefits\ plan|lindy\ allowance\ benefit\ programs|lindy\ allowance\ benefits\ programs|lindy\ allowance\ benefits\-program|lindy–allowance\ benefit\ program|lindy—allowance\ benefit\ program|a\ lindy\ allowance\ benefit\ program|the\ lindy\ allowance\ benefit\ program|a\ lindy\ allowance\ benefits\ program|lindy–allowance–benefit|lindy–allowance–benefits|lindy—allowance—benefit|lindy\ allowance\ benefit\ for\ team|lindy\ allowance\ benefits\ for\ team|lindy\ allowance\ benefit\ for\ the\ team|lindy\ allowance\ benefits\ for\ the\ team|including\ lindy\ allowance\ benefit|including\ lindy\ allowance\ benefits|includes\ a\ lindy\ allowance\ benefit|includes\ the\ lindy\ allowance\ benefit|including\ a\ lindy\ allowance\ benefit|including\ the\ lindy\ allowance\ benefit|your\ lindy\ allowance\ benefit|lindy\ allowance\ benefit\ packages|lindy\ allowance\ benefit\ plans|lindy\ allowance\ benefits\ packages|lindy\ allowance\ benefits\ plans|lindy\ allowance\ benefit\ for\ everyone|lindy\ allowance\ benefits\ for\ everyone|lindy\ allowance\ benefit\ for\ members|lindy\ allowance\ benefit\ for\ workers|lindy—allowance—benefits|lindy\ allowance\ benefit\ for\ team\ members|lindy\ allowance\ benefit\ for\ colleagues|lindy\ allowance\ benefits\ for\ colleagues|lindy\ allowance\ benefit\ for\ teammates|lindy\ allowance\ benefits\ for\ teammates|lindy\ allowance\ benefits\ for\ workers|lindy\ allowance\ benefit\ for\ all\ workers|lindy\ allowance\ benefit\ for\ personnel|lindy\ allowance\ benefits\ for\ personnel|lindy\ allowance\ benefits\ for\ all\ workers|lindy\ allowance\ benefits\ for\ all\ members|lindy\ allowance\ benefit\ for\ all\ members|lindy\ allowance\ benefit\ program\ for\ employees|lindy\ allowance\ benefits\ program\ for\ employees|lindy\ allowance\ benefit\ plan\ for\ staff|lindy\ allowance\ benefits\ plan\ for\ staff|lindy\ allowance\ benefit\ program\ for\ staff|lindy\ allowance\ benefit\ plan\ for\ employees|lindy\ allowance\ benefits\ program\ for\ staff|lindy\ allowance\ benefits\ plan\ for\ employees|lindy\ allowance\ benefit\ for\ our\ staff|lindy\ allowance\ benefits\ for\ our\ staff|lindy\ allowance\ benefit\ for\ our\ team|lindy\ allowance\ benefits\ for\ our\ team|lindy\ allowance\ benefit\ for\ our\ employees|employee\ lindy\ allowance\ benefit\ program|employee\ lindy\ allowance\ benefits\ program|employee\ lindy\ allowance\ benefit\ plan|employees\ lindy\ allowance\ benefit\ program|staff\ lindy\ allowance\ benefit\ program|monthly\ lindy\ allowance\ benefit|monthly\ lindy\ allowance\ benefits|monthly\ lindy\ allowance\ benefit\ program|monthly\ lindy\ allowance\ benefits\ program|monthly\ lindy\ allowance\ benefit\ plan|monthly\ lindy\ allowance\ benefits\ plan|free\ lindy\ allowance\ benefit\ plan|free\ lindy\ allowance\ benefits\ plan|lindy\ allowance\ benefit\ plan\ provided|lindy\ allowance\ benefits\ plan\ provided|lindy\ allowance\ benefit\ package\ provided|our\ lindy\ allowance\ benefits|lindy\-allowance\ benefit\ for\ staff|lindy\-allowance\ benefits\ for\ staff|lindy\-allowance\ benefit\ for\ employees|lindy\-allowance\ benefit\ for\ team|lindy\-allowance\ benefit\ for\ all\ employees|lindy\-allowance\ benefit\ for\ all\ staff|lindy\ allowance\ benefit\ for\ contractors|lindy\ allowance\ benefits\ for\ contractors|lindy\ allowance\ benefit\ scheme|lindy\ allowance\ benefits\ scheme|a\ lindy\-allowance\-benefit|a\ lindy\-allowance\ benefit|a\ lindy\ allowance\-benefit|the\ lindy\-allowance\-benefit|the\ lindy\-allowance\ benefits|the\ lindy\ allowance\-benefits|the\ lindy\-allowance\-benefits|lindy\-allowance\ benefits\ programs|lindy\-allowance\-benefits\ programs|lindy\ allowance\-benefits\ programs|annual\ lindy\ allowance\ benefit|annual\ lindy\ allowance\ benefits|annual\ lindy\ allowance\ benefit\ program|annual\ lindy\ allowance\ benefit\ plan|lindy\ allowance\ benefit\ for\ interns|lindy\ allowance\ benefits\ for\ interns|lindy\ allowance\ benefit\ program\ for\ interns|generous\ lindy\ allowance\ benefit|generous\ lindy\ allowance\ benefits|lindy\ allowance\ benefit\ for\ you|lindy\ allowance\ benefits\ for\ you|with\ a\ lindy\ allowance\ benefit|with\ a\ lindy\ allowance\ benefits|lindy\ allowance\ benefit\ program\ for\ team|lindy\ allowance\ benefits\ program\ for\ team|lindy\ allowance\ benefit\ plan\ for\ team|lindy\ allowance\ benefits\ plan\ for\ team|lindy\ allowance\ benefit\ program\ for\ the\ team|lindy\ allowance\ benefit\ plan\ for\ the\ team|lindy\ allowance\ benefit\ program\ for\ our\ team|lindy\ allowance\ benefit\ plan\ for\ our\ team|lindy\ allowance\ benefit\ package\ for\ team|lindy\ allowance\ benefits\ package\ for\ team|lindy\ allowance\ benefit\ programs\ for\ team|lindy\ allowance\ benefit\ plans\ for\ team|lindy\ allowance\ benefit\ for\ new\ hires|lindy\ allowance\ benefits\ for\ new\ hires|lindy\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ lindy\ allowance\ benefit|quarterly\ lindy\ allowance\ benefits|quarterly\ lindy\ allowance\ benefit\ program|quarterly\ lindy\ allowance\ benefit\ plan|lindy\ allowances\ benefit|lindy\ allowances\ benefits|lindy\ allowance\ benefit\ monthly|lindy\ allowance\ benefits\ monthly|wellness\ lindy\ allowance\ benefit|lindy\ allowance\ benefit\.\.\.|lindy\ allowance\ benefit\ program\ for\ all\ employees|lindy\ allowance\ benefit\ plan\ for\ all\ staff|lindy\ allowance\ benefit\ package\ for\ employees|lindy\ allowance\ benefit\ program\ for\ contractors|lindy\ allowance\ benefit\ scheme\ for\ employees|lindy\ allowance\ benefit\ for\ all\ team\ members|lindy\ allowance\ benefit\ available\ for\ employees|lindy\ allowance\ benefit\ included\ for\ staff|lindy\ allowance\ benefit\ stipend|lindy\ allowance\ benefit\ of\ \$100|lindy\ allowance\ benefits\ program\ for\ all\ employees|lindy\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ lindy\ allowance\ benefit|free\ monthly\ lindy\ allowance\ benefits|monthly\ free\ lindy\ allowance\ benefit|free\ weekly\ lindy\ allowance\ benefit|free\ annual\ lindy\ allowance\ benefit|free\ quarterly\ lindy\ allowance\ benefit|weekly\ lindy\ allowance\ benefit|weekly\ lindy\ allowance\ benefits|daily\ lindy\ allowance\ benefit|daily\ lindy\ allowance\ benefits|generous\ lindy\ allowance\ benefit\ program|generous\ lindy\ allowance\ benefits\ program|generous\ lindy\ allowance\ benefit\ plan|generous\ lindy\ allowance\ benefit\ package|monthly\ lindy\ allowance\ benefit\ package|monthly\ lindy\ allowance\ benefits\ package|annual\ lindy\ allowance\ benefit\ package|quarterly\ lindy\ allowance\ benefit\ package|weekly\ lindy\ allowance\ benefit\ package|monthly\ lindy\ allowance\ stipend\ benefit|lindy\ allowance\ benefit\ entitlement|lindy\ allowance\ benefits\ entitlement|lindy\ allowance\ benefit\ offer|lindy\ allowance\ benefits\ offer|lindy\ allowance\ benefit\ perk|lindy\ allowance\ benefits\ perk|lindy\ allowance\ benefit\ available\ for\ staff|lindy\ allowance\ benefit\ \(included\)|lindy\ allowance\ benefits\ \(included\)|free\ lindy\ allowance\ benefit\ for\ staff|free\ lindy\ allowance\ benefits\ for\ staff|free\ lindy\ allowance\ benefit\ for\ employees|free\ lindy\ allowance\ benefits\ for\ employees|free\ lindy\ allowance\ benefit\ for\ team|free\ lindy\ allowance\ benefit\ for\ all\ staff|free\ lindy\ allowance\ benefit\ for\ our\ staff|free\ lindy\ allowance\ benefit\ for\ our\ team|our\ lindy\ allowance\ benefit\ program|our\ lindy\ allowance\ benefits\ program|our\ lindy\ allowance\ benefit\ plan|our\ lindy\ allowance\ benefits\ plan|our\ lindy\ allowance\ benefit\ package|our\ lindy\ allowance\ benefits\ package|your\ lindy\ allowance\ benefit\ program|your\ lindy\ allowance\ benefit\ plan|lindy\ allowance\ benefit\ for\ remote\ staff|lindy\ allowance\ benefits\ for\ remote\ staff|lindy\ allowance\ benefit\ for\ remote\ employees|lindy\ allowance\ benefits\ for\ remote\ employees|lindy\ allowance\ benefit\ for\ remote\ team|lindy\ allowance\ benefit\ for\ remote\ workers|lindy\ allowance\ benefit\ for\ remote\ team\ members|remote\ lindy\ allowance\ benefit|remote\ lindy\ allowance\ benefits|remote\ lindy\ allowance\ benefit\ program|lindy\ allowance\ benefit\ for\ hybrid\ staff|lindy\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ lindy\ allowance\ benefit|lindy\ allowance\ benefit\ for\ on\-site\ staff|staff\ lindy\ allowance\ benefit|staff\ lindy\ allowance\ benefits|lindy\ allowance\ benefit\ schemes|lindy\ allowance\ benefits\ schemes|lindy\ allowance\ benefit\ of\ \$50|lindy\ allowance\ benefits\ of\ \$50|lindy\ allowance\ benefit\ of\ \$25|lindy\ allowance\ benefit\ of\ \$200|monthly\ free\ lindy\ allowance\ benefits|free\ monthly\ lindy\ allowance\ benefit\ program|with\ lindy\ allowance\ benefits|with\ the\ lindy\ allowance\ benefit|with\ the\ lindy\ allowance\ benefits|our\ lindy\ allowance\ benefit\ for\ staff|our\ lindy\ allowance\ benefits\ for\ staff|our\ lindy\ allowance\ benefit\ for\ employees|our\ lindy\ allowance\ benefit\ for\ team|your\ lindy\ allowance\ benefit\ for\ staff|lindy\ allowance\ benefits\ provided|lindy\ allowance\ benefit\ provided\ for\ staff|weekly\ lindy\ allowance\ benefit\ program|weekly\ lindy\ allowance\ benefits\ program|weekly\ lindy\ allowance\ benefit\ plan|daily\ lindy\ allowance\ benefit\ program|lindy\ allowance\ benefit\ for\ part\-timers|lindy\ allowance\ benefits\ for\ part\-timers|lindy\ allowance\ benefit\ for\ part\-time\ staff|lindy\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ lindy\ allowance\ benefit|complimentary\ lindy\ allowance\ benefits|lindy\ allowance\ benefit\ for\ vendors|lindy\ allowance\ benefits\ for\ vendors|lindy\ allowance\ benefit\ onsite|lindy\ allowance\ benefits\ onsite|lindy\ allowance\ benefit\ on\-site|lindy\ allowance\ benefit\ for\ seasonal\ staff|lindy\ allowance\ benefits\ for\ seasonal\ staff|lindy\ allowance\ benefit\ for\ temporary\ staff|lindy\ allowance\ benefits\ for\ temporary\ staff|lindy\ allowance\ benefit\ for\ contract\ staff|lindy\ allowance\ benefits\ for\ contract\ staff|lindy\ allowance\ benefits\ for\ on\-site\ staff|lindy\ allowance\ benefits\ for\ on\-site\ employees|lindy\ allowance\ benefits\ for\ hybrid\ staff|lindy\ allowance\ benefits\ for\ hybrid\ employees|lindy\ allowance\ benefit\ for\ hybrid\ team|lindy\ allowance\ benefits\ for\ hybrid\ team|lindy\ allowance\ benefits\ for\ remote\ workers|lindy\ allowance\ benefit\ for\ on\-site\ team|lindy\ allowance\ benefits\ for\ on\-site\ team|lindy\ allowance\ benefit\ for\ on\-site\ workers|lindy\ allowance\ benefits\ for\ on\-site\ workers|lindy\ allowance\ benefit\ included\ for\ everyone|lindy\ allowance\ benefits\ included\ for\ everyone|lindy\ allowance\ benefit\ \(free\)|lindy\ allowance\ benefits\ \(free\)|lindy\ allowance\ benefit\ for\ seasonal\ employees|lindy\ allowance\ benefit\ for\ temporary\ employees|seasonal\ lindy\ allowance\ benefit|temporary\ lindy\ allowance\ benefit|lindy\ allowance\ benefit\ for\ seasonal\ workers|lindy\ allowance\ benefits\ for\ seasonal\ workers|lindy\ allowance\ benefit\ for\ contract\ workers|lindy\ allowance\ benefits\ for\ contract\ workers|lindy\ allowance\ benefit\ for\ hybrid\ workers|lindy\ allowance\ benefits\ for\ hybrid\ workers|lindy\ allowance\ benefit\ options|lindy\ allowance\ benefits\ options|lindy\ allowance\ benefit\ option|lindy\ allowance\ benefit\ for\ volunteers|lindy\ allowance\ benefits\ for\ volunteers|lindy\ allowance\ benefits\?|lindy\ allowance\ benefits:|lindy\ allowance\ benefits\.|lindy\ allowance\ benefits!|lindy\ allowance\ benefits\)|lindy\ allowance\ benefit\ included\ for\ all|employees\ lindy\ allowance\ benefit|employees\ lindy\ allowance\ benefits|a\ lindy\ allowance\ benefit\ for\ employees|a\ lindy\ allowance\ benefit\ for\ staff|the\ lindy\ allowance\ benefit\ for\ employees|the\ lindy\ allowance\ benefit\ for\ staff|lindy\ allowance\ benefit\ for\ the\ whole\ team|lindy\ allowance\ benefits\ for\ the\ whole\ team|lindy\ allowance\ benefit\ for\ everybody|lindy\ allowance\ benefits\ for\ everybody|paid\ lindy\ allowance\ benefit|paid\ lindy\ allowance\ benefits|lindy\ allowance\ benefit\ reimbursement|lindy\ allowance\ benefits\ reimbursement|lindy\ allowance\ benefit\ for\ new\ staff|lindy\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ lindy\ allowance\ benefit|includes\ generous\ lindy\ allowance\ benefit|lindy\ allowance\ benefit\ for\ new\ employees|lindy\ allowance\ benefits\ for\ new\ employees|lindy\ allowance\ benefit\ for\ all|lindy\ allowance\ benefits\ for\ all|lindy\ allowance\ benefit\ for\ the\ staff|lindy\ allowance\ benefits\ for\ the\ staff|lindy\ allowance\ benefit\ for\ the\ employees|lindy\ allowance\ benefits\ for\ the\ employees|lindy\ allowance\ benefit\ for\ people|lindy\ allowance\ benefits\ for\ people|lindy\ allowance\ benefit\ for\ the\ office|lindy\ allowance\ benefits\ for\ the\ office|offers\ lindy\ allowance\ benefit|offers\ lindy\ allowance\ benefits|lindy\ allowance\ benefit\ at\ no\ cost|lindy\ allowance\ benefits\ at\ no\ cost|lindy\ allowance\ benefit\ annually|lindy\ allowance\ benefits\ annually|lindy\ allowance\ benefit\ yearly|lindy\ allowance\ benefits\ yearly|lindy\ allowance\ benefit\ for\ staff\ members|lindy\ allowance\ benefits\ for\ staff\ members|lindy\ allowance\ benefit\ of\ \$75|lindy\ allowance\ benefit\ of\ \$150|lindy\ allowance\ benefit\ of\ \$1000|yearly\ lindy\ allowance\ benefit|yearly\ lindy\ allowance\ benefits|we\ offer\ a\ lindy\ allowance\ benefit|we\ offer\ lindy\ allowance\ benefit|lindy\ allowance\ benefit\ applies|lindy\ allowance\ benefits\ apply|lindy\ allowance\ benefit\ eligibility|lindy\ allowance\ benefits\ eligibility|lindy\ allowance\ benefit\ for\ freelancers|lindy\ allowance\ benefits\ for\ freelancers|lindy\ allowance\ benefit\ for\ gig\ workers|lindy\ allowance\ benefit\ for\ shift\ workers|lindy\ allowance\ benefit\ for\ night\ staff|lindy\ allowance\ benefit\ for\ weekend\ staff|lindy\ allowance\ benefit\ for\ hourly\ staff|lindy\ allowance\ benefit\ for\ managers|lindy\ allowance\ benefit\ for\ directors|lindy\ allowance\ benefit\ for\ drivers|lindy\ allowance\ benefit\ for\ nurses|lindy\ allowance\ benefit\ for\ trainees|lindy\ allowance\ benefit\ for\ part\-time\ workers|lindy\ allowance\ benefits\ for\ part\-time\ workers|lindy\ allowance\ benefit\ for\ full\-time\ workers|lindy\ allowance\ benefits\ for\ full\-time\ workers|lindy\ allowance\ benefit\ for\ our\ contractors|lindy\ allowance\ benefits\ for\ our\ contractors|lindy\ allowance\ benefit\ of\ \$250|lindy\ allowance\ benefit\ of\ \$300|lindy\ allowance\ benefit\ worth\ \$100|lindy\ allowance\ benefit\ worth\ \$500|lindy\ allowance\ benefit\ up\ to\ \$100|lindy\ allowance\ benefits\ up\ to\ \$100|lindy\ allowance\ benefit\ \(monthly\)|lindy\ allowance\ benefits\ \(monthly\)|lindy\ allowance\ benefit\ \(remote\)|lindy\ allowance\ benefit\ \(for\ employees\)|lindy\ allowance\ benefit\ subsidy|lindy\ allowance\ benefit\ discount|lindy\ allowance\ benefit\ voucher|subsidized\ lindy\ allowance\ benefit|subsidized\ lindy\ allowance\ benefits|company\ lindy\ allowance\ benefit|company\ lindy\ allowance\ benefits|lindy\ allowance\ benefit\ –\ program|lindy\ allowance\ benefit\ –\ included|lindy\ allowance\ benefit!!|lindy\ allowance\ benefits!!|lindy\ allowance\ benefit!\?|lindy\ allowance\ benefit\ for\ students|lindy\ allowance\ benefits\ for\ students|lindy\ allowance\ benefit\ for\ learners|lindy\ allowance\ benefits\ for\ learners|lindy\ allowance\ benefit\ for\ pupils|lindy\ allowance\ benefit\ for\ teachers|lindy\ allowance\ benefit\ for\ parents|lindy\ allowance\ benefit\ for\ graduates|lindy\ allowance\ benefit\ for\ alumni|lindy\ allowance\ benefit\ for\ a\ student|student\ lindy\ allowance\ benefit|student\ lindy\ allowance\ benefits|lindy\ allowance\ benefit\ credit|lindy\ allowance\ benefits\ credit|lindy\ allowance\ benefit\ credits|lindy\ allowance\ benefit\ worth\ \$250|lindy\ allowance\ benefits\ worth\ \$250|lindy\ allowance\ benefit\ worth\ \$50|lindy\ allowance\ benefit\ worth\ \$200|lindy\ allowance\ benefit\ worth\ \$75|lindy\ allowance\ benefit\ worth\ \$150|lindy\ allowance\ benefit\ of\ \$500|lindy\ allowance\ benefits\ of\ \$500|lindy\ allowance\ benefit\ up\ to\ \$250|lindy\ allowance\ benefits\ up\ to\ \$250|lindy\ allowance\ benefit\ allowance|lindy\ allowance\ benefits\ allowance|lindy\ allowance\ benefit\ cashback|lindy\ allowance\ benefit\ rebate|lindy\ allowance\ benefit\ refund|lindy\ allowance\ benefit\-programs|lindy\ allowance\ benefits\-programs|lindy\ allowance\ benefit\-plans|lindy\ allowance\ benefit\-packages|lindy\ allowance\ benefit–program|lindy\ allowance\ benefit–programs|lindy\ allowance\ benefit–plan|lindy\ allowance\ benefit–plans|lindy\ allowance\ benefit–package|lindy\ allowance\ benefit–packages|lindy\ allowance\ benefits–program|lindy\ allowance\ benefits–programs|lindy\ allowance\ benefit—program|lindy\ allowance\ benefit—programs|lindy\ allowance\ benefit—plan|lindy\ allowance\ benefit—package|lindy\ allowance\ benefit\ \(staff\)|lindy\ allowance\ benefits\ \(staff\)|lindy\ allowance\ benefit\ \(employees\)|lindy\ allowance\ benefit\ \(team\)|lindy\ allowance\ benefit\ \(all\ staff\)|lindy\ allowance\ benefit\ \(everyone\)|lindy\ allowance\ benefit\ \(for\ staff\)|no\ lindy\ allowance\ benefit|no\ lindy\ allowance\ benefits|lindy\ allowance\ benefit\ policy|lindy\ allowance\ benefits\ policy|lindy\ allowance\ benefit\ policies|lindy\ allowance\ benefits–plan|lindy\ allowance\ benefits–plans|lindy\ allowance\ benefits–package|lindy\ allowance\ benefits–packages|lindy\ allowance\ benefits—program|lindy\ allowance\ benefits—programs|lindy\ allowance\ benefits—plan|lindy\ allowance\ benefits—plans|lindy\ allowance\ benefits—package|lindy\ allowance\ benefits—packages|lindy\ allowance\ benefit—plans|lindy\ allowance\ benefit—packages|lindy\ allowance\ benefit\-perk|lindy\ allowance\ benefit\-perks|lindy\ allowance\ benefits\-perk|lindy\ allowance\ benefit\-scheme|lindy\ allowance\ benefit\-schemes|lindy\ allowance\ benefit\-option|lindy\ allowance\ benefit\-options|lindy\ allowance\ benefit\-policy|lindy\ allowance\ benefit\-policies|lindy\ allowance\ benefit\-entitlement|lindy\ allowance\ benefit\-reimbursement|lindy\ allowance\ benefit\-stipend|lindy\ allowance\ benefit\-allowance|a\ lindy\ allowance\ benefit\ plan|a\ lindy\ allowance\ benefit\ plans|a\ lindy\ allowance\ benefit\ package|a\ lindy\ allowance\ benefit\ packages|a\ lindy\ allowance\ benefits\ plan|a\ lindy\ allowance\ benefits\ package|a\ lindy\ allowance\ benefit\ perk|a\ lindy\ allowance\ benefit\ scheme|a\ lindy\ allowance\ benefit\ policy|the\ lindy\ allowance\ benefit\ plan|the\ lindy\ allowance\ benefit\ package|the\ lindy\ allowance\ benefits\ plan|the\ lindy\ allowance\ benefits\ package|the\ lindy\ allowance\ benefit\ perk|the\ lindy\ allowance\ benefit\ scheme|lindy\ allowance\ benefit\ today|lindy\ allowance\ benefits\ today|lindy\ allowance\ benefit\ now|lindy\ allowance\ benefits\ now|lindy\ allowance\ benefit\ plan\ today|lindy\ allowance\ benefit\ program\ today|lindy\ allowance\ benefit\ of\ \$400|lindy\ allowance\ benefits\ of\ \$400|lindy\ allowance\ benefit\ worth\ \$400|lindy\ allowance\ benefits\ worth\ \$400|lindy\ allowance\ benefit\ up\ to\ \$400|lindy\ allowance\ benefits\ up\ to\ \$400|lindy\ allowance\ benefit\ of\ \$600|lindy\ allowance\ benefits\ of\ \$600|lindy\ allowance\ benefit\ worth\ \$600|lindy\ allowance\ benefits\ worth\ \$600|lindy\ allowance\ benefit\ up\ to\ \$600|lindy\ allowance\ benefits\ up\ to\ \$600|lindy\ allowance\ benefit\ of\ \$800|lindy\ allowance\ benefits\ of\ \$800|lindy\ allowance\ benefit\ worth\ \$800|lindy\ allowance\ benefits\ worth\ \$800|lindy\ allowance\ benefit\ up\ to\ \$800|lindy\ allowance\ benefits\ up\ to\ \$800|lindy\ allowance\ benefit\ for\ dads|lindy\ allowance\ benefits\ for\ dads|lindy\ allowance\ benefit\ for\ fathers|lindy\ allowance\ benefits\ for\ fathers|lindy\ allowance\ benefits\ for\ parents|lindy\ allowance\ benefit\ for\ crew|lindy\ allowance\ benefits\ for\ crew|lindy\ allowance\ benefit\ for\ aides|lindy\ allowance\ benefits\ for\ aides|lindy\ allowance\ benefit\ for\ temps|lindy\ allowance\ benefits\ for\ temps|lindy\ allowance\ benefit\ for\ helpers|lindy\ allowance\ benefits\ for\ helpers|lindy\ allowance\ benefit\ for\ apprentices|lindy\ allowance\ benefits\ for\ apprentices|lindy\ allowance\ benefit\ for\ applicants|lindy\ allowance\ benefits\ for\ applicants|lindy\ allowance\ benefit\ for\ candidates|lindy\ allowance\ benefits\ for\ candidates|lindy\ allowance\ benefit\ for\ executives|lindy\ allowance\ benefits\ for\ executives|lindy\ allowance\ benefit\ bonus|lindy\ allowance\ benefits\ bonus|lindy\ allowance\ benefit\ grant|lindy\ allowance\ benefits\ grant|lindy\ allowance\ benefit\ points|lindy\ allowance\ benefits\ points|lindy\ allowance\ benefit\ reward|lindy\ allowance\ benefits\ reward|lindy\ allowance\ benefit\ coverage|lindy\ allowance\ benefits\ coverage|lindy\ allowance\ benefit\ fund|lindy\ allowance\ benefits\ fund|lindy\ allowance\ benefit\ support|lindy\ allowance\ benefits\ support|additional\ lindy\ allowance\ benefit|additional\ lindy\ allowance\ benefits|extra\ lindy\ allowance\ benefit|extra\ lindy\ allowance\ benefits|lindy\ allowance\ benefit\ \$400|lindy\ allowance\ benefits\ \$400|lindy\ allowance\ benefit\ \$600|lindy\ allowance\ benefits\ \$600|lindy\ allowance\ benefit\ \$800|lindy\ allowance\ benefits\ \$800|lindy\ allowance\ benefit\ \$900|lindy\ allowance\ benefits\ \$900|lindy\ allowance\ benefit\ of\ \$900|lindy\ allowance\ benefits\ of\ \$900|lindy\ allowance\ benefit\ worth\ \$900|lindy\ allowance\ benefits\ worth\ \$900|lindy\ allowance\ benefit\ up\ to\ \$900|lindy\ allowance\ benefits\ up\ to\ \$900|lindy\ allowance\ benefit\ for\ moms|lindy\ allowance\ benefits\ for\ moms|lindy\ allowance\ benefit\ for\ mothers|lindy\ allowance\ benefits\ for\ mothers|lindy\ allowance\ benefit\ for\ kids|lindy\ allowance\ benefits\ for\ kids|lindy\ allowance\ benefit\ for\ children|lindy\ allowance\ benefits\ for\ children|lindy\ allowance\ benefit\ for\ seniors|lindy\ allowance\ benefits\ for\ seniors|lindy\ allowance\ benefit\ for\ retirees|lindy\ allowance\ benefits\ for\ retirees|lindy\ allowance\ benefit\ for\ veterans|lindy\ allowance\ benefits\ for\ veterans|lindy\ allowance\ benefit\ for\ spouses|lindy\ allowance\ benefits\ for\ spouses|lindy\ allowance\ benefit\ for\ partners|lindy\ allowance\ benefits\ for\ partners|lindy\ allowance\ benefit\ for\ families|lindy\ allowance\ benefits\ for\ families|lindy\ allowance\ benefit\ for\ dependents|lindy\ allowance\ benefits\ for\ dependents|lindy\ allowance\ benefit\ card|lindy\ allowance\ benefits\ card|lindy\ allowance\ benefit\ pass|lindy\ allowance\ benefits\ pass|lindy\ allowance\ benefit\ access|lindy\ allowance\ benefits\ access|lindy\ allowance\ benefit\ entry|lindy\ allowance\ benefits\ entry|lindy\ allowance\ benefit\ \$1000|lindy\ allowance\ benefits\ \$1000|lindy\ allowance\ benefit\ worth\ \$1000|lindy\ allowance\ benefits\ worth\ \$1000|lindy\ allowance\ benefit\ up\ to\ \$1000|lindy\ allowance\ benefits\ up\ to\ \$1000|lindy\ allowance\ benefit\ \$125|lindy\ allowance\ benefits\ \$125|lindy\ allowance\ benefit\ \$175|lindy\ allowance\ benefits\ \$175|lindy\ allowance\ benefit\ for\ grandparents|lindy\ allowance\ benefits\ for\ grandparents|lindy\ allowance\ benefit\ for\ toddlers|lindy\ allowance\ benefits\ for\ toddlers|lindy\ allowance\ benefit\ for\ infants|lindy\ allowance\ benefits\ for\ infants|lindy\ allowance\ benefit\ for\ babies|lindy\ allowance\ benefits\ for\ babies|lindy\ allowance\ benefit\ for\ teens|lindy\ allowance\ benefits\ for\ teens|lindy\ allowance\ benefit\ for\ teenagers|lindy\ allowance\ benefits\ for\ teenagers|lindy\ allowance\ benefit\ for\ adults|lindy\ allowance\ benefits\ for\ adults|lindy\ allowance\ benefit\ for\ women|lindy\ allowance\ benefits\ for\ women|lindy\ allowance\ benefit\ for\ men|lindy\ allowance\ benefits\ for\ men|lindy\ allowance\ benefit\ for\ girls|lindy\ allowance\ benefits\ for\ girls|lindy\ allowance\ benefit\ for\ boys|lindy\ allowance\ benefits\ for\ boys|lindy\ allowance\ benefit\ ticket|lindy\ allowance\ benefits\ ticket|lindy\ allowance\ benefits\ voucher|lindy\ allowance\ benefit\ membership|lindy\ allowance\ benefits\ membership|lindy\ allowance\ benefit\ subscription|lindy\ allowance\ benefits\ subscription|lindy\ allowance\ benefit\ \$1500|lindy\ allowance\ benefits\ \$1500|lindy\ allowance\ benefit\ worth\ \$1500|lindy\ allowance\ benefits\ worth\ \$1500|lindy\ allowance\ benefit\ up\ to\ \$1500|lindy\ allowance\ benefits\ up\ to\ \$1500|lindy\ allowance\ benefit\ \$225|lindy\ allowance\ benefits\ \$225|lindy\ allowance\ benefit\ \$275|lindy\ allowance\ benefits\ \$275|lindy\ allowance\ benefit\ is\ included|lindy\ allowance\ benefits\ are\ included|lindy\ allowance\ benefit\ is\ provided|lindy\ allowance\ benefits\ are\ provided|lindy\ allowance\ benefit\ \-\ included|lindy\ allowance\ benefits\ \-\ included|lindy\ allowance\ benefit\ \-\ provided|lindy\ allowance\ benefits\ \-\ provided|a\ monthly\ lindy\ allowance\ benefit|a\ monthly\ lindy\ allowance\ benefits|the\ monthly\ lindy\ allowance\ benefit|lindy\ allowance\ benefit\ per\ month|lindy\ allowance\ benefits\ per\ month|lindy\ allowance\ benefit\ per\ year|lindy\ allowance\ benefits\ per\ year|lindy\ allowance\ benefit\ \(worth\ \$100\)|lindy\ allowance\ benefits\ \(worth\ \$100\)|lindy\ allowance\ benefit\ \&\ more|lindy\ allowance\ benefits\ \&\ more|lindy\ allowance\ benefit\ from\ day\ one|lindy\ allowance\ benefits\ from\ day\ one|lindy\ allowance\ benefit\ for\ every\ employee|lindy\ allowance\ benefits\ for\ every\ employee|lindy\ allowance\ benefit\ for\ each\ employee|lindy\ allowance\ benefits\ for\ each\ employee|lindy\ allowance\ benefit\ for\ every\ worker|lindy\ allowance\ benefits\ for\ every\ worker|lindy\ allowance\ benefit\ for\ each\ worker|lindy\ allowance\ benefits\ for\ each\ worker|lindy\ allowance\ benefit\ for\ employee|lindy\ allowance\ benefits\ for\ employee|lindy\ allowance\ benefit\ for\ worker|lindy\ allowance\ benefits\ for\ worker|lindy\ allowance\ benefit\ for\ all\ the\ staff|lindy\ allowance\ benefits\ for\ all\ the\ staff|lindy\ allowance\ benefit\ for\ all\ the\ employees|lindy\ allowance\ benefits\ for\ all\ the\ employees|lindy\ allowance\ benefit\ perks|lindy\ allowance\ benefits\ perks|lindy\ allowance\ benefit\ weekly|lindy\ allowance\ benefits\ weekly|lindy\ allowance\ benefit\ \$700|lindy\ allowance\ benefits\ \$700|lindy\ allowance\ benefit\ \$500|lindy\ allowance\ benefits\ \$500|lindy\ allowance\ benefit\ worth\ \$950|lindy\ allowance\ benefits\ worth\ \$950|lindy\ allowance\ benefit\ worth\ \$700|lindy\ allowance\ benefits\ worth\ \$700|lindy\ allowance\ benefit\ up\ to\ \$700|lindy\ allowance\ benefits\ up\ to\ \$700|lindy\ allowance\ benefit\ for\ sons|lindy\ allowance\ benefits\ for\ sons|lindy\ allowance\ benefit\ for\ daughters|lindy\ allowance\ benefits\ for\ daughters|lindy\ allowance\ benefit\ for\ siblings|lindy\ allowance\ benefits\ for\ siblings|lindy\ allowance\ benefit\ for\ brothers|lindy\ allowance\ benefits\ for\ brothers|lindy\ allowance\ benefit\ for\ sisters|lindy\ allowance\ benefits\ for\ sisters|lindy\ allowance\ benefit\ for\ husbands|lindy\ allowance\ benefits\ for\ husbands|lindy\ allowance\ benefit\ for\ wives|lindy\ allowance\ benefits\ for\ wives|lindy\ allowance\ benefit\ for\ grandchildren|lindy\ allowance\ benefits\ for\ grandchildren|lindy\ allowance\ benefit\ for\ nieces|lindy\ allowance\ benefits\ for\ nieces|lindy\ allowance\ benefit\ for\ nephews|lindy\ allowance\ benefits\ for\ nephews|lindy\ allowance\ benefit\ for\ uncles|lindy\ allowance\ benefits\ for\ uncles|lindy\ allowance\ benefit\ for\ aunts|lindy\ allowance\ benefits\ for\ aunts|lindy\ allowance\ benefit\ for\ cousins|lindy\ allowance\ benefits\ for\ cousins|lindy\ allowance\ benefit\ wallet|lindy\ allowance\ benefits\ wallet|lindy\ allowance\ benefit\ gift|lindy\ allowance\ benefits\ gift|lindy\ allowance\ benefit\ coupon|lindy\ allowance\ benefits\ coupon|lindy\ allowance\ benefit\ deal|lindy\ allowance\ benefits\ deal|lindy\ allowance\ benefit\ credit\ card|lindy\ allowance\ benefits\ credit\ card|lindy\ allowance\ benefit\ gift\ card|lindy\ allowance\ benefits\ gift\ card|lindy\ allowance\ benefit\ \$2000|lindy\ allowance\ benefits\ \$2000|lindy\ allowance\ benefit\ worth\ \$2000|lindy\ allowance\ benefits\ worth\ \$2000|lindy\ allowance\ benefit\ up\ to\ \$2000|lindy\ allowance\ benefits\ up\ to\ \$2000|lindy\ allowance\ benefit\ \$325|lindy\ allowance\ benefits\ \$325|lindy\ allowance\ benefit\ \$375|lindy\ allowance\ benefits\ \$375|lindy\ allowance\ benefit…|lindy\ allowance\ benefits…|lindy\ allowance\ benefit\ …|lindy\ allowance\ benefits\ …|lindy\ allowance\ benefit\-|lindy\ allowance\ benefits\-|lindy\ allowance\ benefit\ \-|lindy\ allowance\ benefits\ \-|lindy\ allowance\ benefit–|lindy\ allowance\ benefits–|lindy\ allowance\ benefit—|lindy\ allowance\ benefits—|lindy\ allowance\ benefit\ wallet\ for\ employees|lindy\ allowance\ benefits\ wallet\ for\ employees|lindy\ allowance\ benefit\ wallet\ for\ staff|lindy\ allowance\ benefits\ wallet\ for\ staff|lindy\ allowance\ benefit\ for\ in\-laws|lindy\ allowance\ benefits\ for\ in\-laws|lindy\ allowance\ benefit\ for\ stepchildren|lindy\ allowance\ benefits\ for\ stepchildren|lindy\ allowance\ benefit\ for\ stepkids|lindy\ allowance\ benefits\ for\ stepkids|lindy\ allowance\ benefit\ for\ foster\ children|lindy\ allowance\ benefits\ for\ foster\ children|lindy\ allowance\ benefit\ for\ adopted\ children|lindy\ allowance\ benefits\ for\ adopted\ children|lindy\ allowance\ benefit\ for\ godchildren|lindy\ allowance\ benefits\ for\ godchildren|lindy\ allowance\ benefit\ for\ grandsons|lindy\ allowance\ benefits\ for\ grandsons|lindy\ allowance\ benefit\ for\ granddaughters|lindy\ allowance\ benefits\ for\ granddaughters|lindy\ allowance\ benefit\ for\ great\-grandchildren|lindy\ allowance\ benefits\ for\ great\-grandchildren|lindy\ allowance\ benefit\ for\ parents\-in\-law|lindy\ allowance\ benefits\ for\ parents\-in\-law|lindy\ allowance\ benefit\ for\ mothers\-in\-law|lindy\ allowance\ benefits\ for\ mothers\-in\-law|lindy\ allowance\ benefit\ for\ fathers\-in\-law|lindy\ allowance\ benefits\ for\ fathers\-in\-law|lindy\ allowance\ benefit\ for\ sisters\-in\-law|lindy\ allowance\ benefits\ for\ sisters\-in\-law|lindy\ allowance\ benefit\ for\ brothers\-in\-law|lindy\ allowance\ benefits\ for\ brothers\-in\-law|lindy\ allowance\ benefit\ check|lindy\ allowance\ benefits\ check|lindy\ allowance\ benefit\ payout|lindy\ allowance\ benefits\ payout|lindy\ allowance\ benefit\ app|lindy\ allowance\ benefits\ app|lindy\ allowance\ benefit\ portal|lindy\ allowance\ benefits\ portal|lindy\ allowance\ benefit\ account|lindy\ allowance\ benefits\ account|lindy\ allowance\ benefit\ balance|lindy\ allowance\ benefits\ balance|lindy\ allowance\ benefit\ \$2500|lindy\ allowance\ benefits\ \$2500|lindy\ allowance\ benefit\ worth\ \$2500|lindy\ allowance\ benefits\ worth\ \$2500|lindy\ allowance\ benefit\ up\ to\ \$2500|lindy\ allowance\ benefits\ up\ to\ \$2500|lindy\ allowance\ benefit\ \$100|lindy\ allowance\ benefits\ \$100|lindy\ allowance\ benefit\ \$425|lindy\ allowance\ benefits\ \$425|lindy\ allowance\ benefit\ \$475|lindy\ allowance\ benefits\ \$475|lindy\ allowance\ benefit\ each\ month|lindy\ allowance\ benefits\ each\ month|lindy\ allowance\ benefit\ every\ month|lindy\ allowance\ benefits\ every\ month|lindy\ allowance\ benefit\ each\ year|lindy\ allowance\ benefits\ each\ year|lindy\ allowance\ benefit\ every\ year|lindy\ allowance\ benefits\ every\ year|lindy\ allowance\ benefit\ each\ week|lindy\ allowance\ benefits\ each\ week|lindy\ allowance\ benefit\ every\ week|lindy\ allowance\ benefits\ every\ week|lindy\ allowance\ benefit\ each\ day|lindy\ allowance\ benefits\ each\ day|lindy\ allowance\ benefit\ every\ day|lindy\ allowance\ benefits\ every\ day|lindy\ allowance\ benefit\ per\ week|lindy\ allowance\ benefits\ per\ week|lindy\ allowance\ benefit\ per\ day|lindy\ allowance\ benefits\ per\ day|lindy\ allowance\ benefit;|lindy\ allowance\ benefits;|lindy\ allowance\ benefit,|lindy\ allowance\ benefits,|lindy\ allowance\ benefit\ check\ for\ employees|lindy\ allowance\ benefits\ check\ for\ employees|lindy\ allowance\ benefit\ account\ for\ staff|lindy\ allowance\ benefits\ account\ for\ staff|free\ lindy\ allowance\ benefits\ for\ all\ staff|free\ lindy\ allowance\ benefit\ for\ all\ employees|free\ lindy\ allowance\ benefits\ for\ all\ employees|free\ lindy\ allowance\ benefits\ for\ team|free\ lindy\ allowance\ benefit\ for\ volunteers|free\ lindy\ allowance\ benefits\ for\ volunteers|free\ lindy\ allowance\ benefit\ for\ workers|free\ lindy\ allowance\ benefits\ for\ workers|free\ lindy\ allowance\ benefit\ for\ everyone|free\ lindy\ allowance\ benefits\ for\ everyone|free\ lindy\ allowance\ benefit\ for\ team\ members|free\ lindy\ allowance\ benefits\ for\ team\ members|free\ lindy\ allowance\ benefit\ for\ colleagues|free\ lindy\ allowance\ benefits\ for\ colleagues|includes\ lindy\ allowance\ benefit\ for\ staff|includes\ lindy\ allowance\ benefits\ for\ staff|includes\ lindy\ allowance\ benefit\ for\ employees|includes\ lindy\ allowance\ benefits\ for\ employees|includes\ lindy\ allowance\ benefit\ for\ all\ staff|includes\ lindy\ allowance\ benefits\ for\ all\ staff|includes\ lindy\ allowance\ benefit\ for\ all\ employees|includes\ lindy\ allowance\ benefits\ for\ all\ employees|includes\ lindy\ allowance\ benefit\ for\ team|includes\ lindy\ allowance\ benefits\ for\ team|includes\ lindy\ allowance\ benefit\ for\ volunteers|includes\ lindy\ allowance\ benefits\ for\ volunteers|includes\ lindy\ allowance\ benefit\ for\ workers|includes\ lindy\ allowance\ benefits\ for\ workers|includes\ lindy\ allowance\ benefit\ for\ everyone|includes\ lindy\ allowance\ benefits\ for\ everyone|includes\ lindy\ allowance\ benefit\ for\ team\ members|includes\ lindy\ allowance\ benefits\ for\ team\ members|includes\ lindy\ allowance\ benefit\ for\ colleagues|includes\ lindy\ allowance\ benefits\ for\ colleagues|with\ lindy\ allowance\ benefit\ for\ staff|with\ lindy\ allowance\ benefits\ for\ staff|with\ lindy\ allowance\ benefit\ for\ employees|with\ lindy\ allowance\ benefits\ for\ employees|with\ lindy\ allowance\ benefit\ for\ all\ staff|with\ lindy\ allowance\ benefits\ for\ all\ staff|with\ lindy\ allowance\ benefit\ for\ all\ employees|with\ lindy\ allowance\ benefits\ for\ all\ employees|with\ lindy\ allowance\ benefit\ for\ team|with\ lindy\ allowance\ benefits\ for\ team|with\ lindy\ allowance\ benefit\ for\ volunteers|with\ lindy\ allowance\ benefits\ for\ volunteers|with\ lindy\ allowance\ benefit\ for\ workers|with\ lindy\ allowance\ benefits\ for\ workers|with\ lindy\ allowance\ benefit\ for\ everyone|with\ lindy\ allowance\ benefits\ for\ everyone|with\ lindy\ allowance\ benefit\ for\ team\ members|with\ lindy\ allowance\ benefits\ for\ team\ members|with\ lindy\ allowance\ benefit\ for\ colleagues|with\ lindy\ allowance\ benefits\ for\ colleagues|our\ lindy\ allowance\ benefits\ for\ employees|our\ lindy\ allowance\ benefit\ for\ all\ staff|our\ lindy\ allowance\ benefits\ for\ all\ staff|our\ lindy\ allowance\ benefit\ for\ all\ employees|our\ lindy\ allowance\ benefits\ for\ all\ employees|our\ lindy\ allowance\ benefits\ for\ team|our\ lindy\ allowance\ benefit\ for\ volunteers|our\ lindy\ allowance\ benefits\ for\ volunteers|our\ lindy\ allowance\ benefit\ for\ workers|our\ lindy\ allowance\ benefits\ for\ workers|our\ lindy\ allowance\ benefit\ for\ everyone|our\ lindy\ allowance\ benefits\ for\ everyone|our\ lindy\ allowance\ benefit\ for\ team\ members|our\ lindy\ allowance\ benefits\ for\ team\ members|our\ lindy\ allowance\ benefit\ for\ colleagues|our\ lindy\ allowance\ benefits\ for\ colleagues|your\ lindy\ allowance\ benefits\ for\ staff|your\ lindy\ allowance\ benefit\ for\ employees|your\ lindy\ allowance\ benefits\ for\ employees|your\ lindy\ allowance\ benefit\ for\ all\ staff|your\ lindy\ allowance\ benefits\ for\ all\ staff|your\ lindy\ allowance\ benefit\ for\ all\ employees|your\ lindy\ allowance\ benefits\ for\ all\ employees|your\ lindy\ allowance\ benefit\ for\ team|your\ lindy\ allowance\ benefits\ for\ team|your\ lindy\ allowance\ benefit\ for\ volunteers|your\ lindy\ allowance\ benefits\ for\ volunteers|your\ lindy\ allowance\ benefit\ for\ workers|your\ lindy\ allowance\ benefits\ for\ workers|your\ lindy\ allowance\ benefit\ for\ everyone|your\ lindy\ allowance\ benefits\ for\ everyone|your\ lindy\ allowance\ benefit\ for\ team\ members|your\ lindy\ allowance\ benefits\ for\ team\ members|your\ lindy\ allowance\ benefit\ for\ colleagues|your\ lindy\ allowance\ benefits\ for\ colleagues|lindy\ allowance\ benefit\ for\ widows|lindy\ allowance\ benefits\ for\ widows|lindy\ allowance\ benefit\ for\ widowers|lindy\ allowance\ benefits\ for\ widowers|lindy\ allowance\ benefit\ for\ orphans|lindy\ allowance\ benefits\ for\ orphans|lindy\ allowance\ benefit\ for\ foster\ parents|lindy\ allowance\ benefits\ for\ foster\ parents|lindy\ allowance\ benefit\ for\ single\ parents|lindy\ allowance\ benefits\ for\ single\ parents|lindy\ allowance\ benefit\ for\ new\ parents|lindy\ allowance\ benefits\ for\ new\ parents|lindy\ allowance\ benefit\ for\ expecting\ mothers|lindy\ allowance\ benefits\ for\ expecting\ mothers|lindy\ allowance\ benefit\ for\ pregnant\ women|lindy\ allowance\ benefits\ for\ pregnant\ women|lindy\ allowance\ benefit\ helpline|lindy\ allowance\ benefits\ helpline|lindy\ allowance\ benefit\ hotline|lindy\ allowance\ benefits\ hotline|lindy\ allowance\ benefit\ center|lindy\ allowance\ benefits\ center|lindy\ allowance\ benefit\ centre|lindy\ allowance\ benefits\ centre|lindy\ allowance\ benefit\ office|lindy\ allowance\ benefits\ office|lindy\ allowance\ benefit\ desk|lindy\ allowance\ benefits\ desk|lindy\ allowance\ benefit\ line|lindy\ allowance\ benefits\ line|lindy\ allowance\ benefit\ \$3000|lindy\ allowance\ benefits\ \$3000|lindy\ allowance\ benefit\ worth\ \$3000|lindy\ allowance\ benefits\ worth\ \$3000|lindy\ allowance\ benefit\ up\ to\ \$3000|lindy\ allowance\ benefits\ up\ to\ \$3000|lindy\ allowance\ benefit\ \$525|lindy\ allowance\ benefits\ \$525|lindy\ allowance\ benefit\ \$575|lindy\ allowance\ benefits\ \$575|lindy\ allowance\ benefit\ twice\ a\ month|lindy\ allowance\ benefits\ twice\ a\ month|lindy\ allowance\ benefit\ twice\ a\ year|lindy\ allowance\ benefits\ twice\ a\ year|lindy\ allowance\ benefit\ once\ a\ month|lindy\ allowance\ benefits\ once\ a\ month|lindy\ allowance\ benefit\ once\ a\ year|lindy\ allowance\ benefits\ once\ a\ year|lindy\ allowance\ benefit\.\.|lindy\ allowance\ benefits\.\.|free\ lindy\-allowance\ benefit|free\ lindy\-allowance\ benefits|includes\ lindy\-allowance\ benefit|includes\ lindy\-allowance\ benefits|with\ lindy\-allowance\ benefit|with\ lindy\-allowance\ benefits|our\ lindy\-allowance\ benefit|our\ lindy\-allowance\ benefits|your\ lindy\-allowance\ benefit|your\ lindy\-allowance\ benefits|a\ lindy\-allowance\ benefits|the\ lindy\-allowance\ benefit|monthly\ lindy\-allowance\ benefit|monthly\ lindy\-allowance\ benefits|annual\ lindy\-allowance\ benefit|annual\ lindy\-allowance\ benefits|generous\ lindy\-allowance\ benefit|generous\ lindy\-allowance\ benefits|paid\ lindy\-allowance\ benefit|paid\ lindy\-allowance\ benefits|lindy\-allowance\ benefits\ for\ employees|lindy\-allowance\ benefits\ for\ all\ staff|lindy\-allowance\ benefits\ for\ all\ employees|lindy\-allowance\ benefits\ for\ team|lindy\-allowance\ benefit\ for\ volunteers|lindy\-allowance\ benefits\ for\ volunteers|lindy\-allowance\ benefit\ for\ workers|lindy\-allowance\ benefits\ for\ workers|lindy\-allowance\ benefit\ for\ everyone|lindy\-allowance\ benefits\ for\ everyone|lindy\-allowance\ benefit\ for\ team\ members|lindy\-allowance\ benefits\ for\ team\ members|lindy\-allowance\ benefit\ for\ colleagues|lindy\-allowance\ benefits\ for\ colleagues|lindy\-allowance\ benefit\ for\ contractors|lindy\-allowance\ benefits\ for\ contractors|lindy\-allowance\ benefit\ for\ interns|lindy\-allowance\ benefits\ for\ interns|lindy\-allowance\ benefit\ package|lindy\-allowance\ benefits\ package|lindy\-allowance\ benefit\ scheme|lindy\-allowance\ benefits\ scheme|lindy\-allowance\ benefit\ policy|lindy\-allowance\ benefits\ policy|lindy\-allowance\ benefit\ perk|lindy\-allowance\ benefits\ perk|lindy\-allowance\ benefit\ options|lindy\-allowance\ benefits\ options|lindy\ allowance\ benefit\ \$3500|lindy\ allowance\ benefits\ \$3500|lindy\ allowance\ benefit\ worth\ \$3500|lindy\ allowance\ benefits\ worth\ \$3500|lindy\ allowance\ benefit\ up\ to\ \$3500|lindy\ allowance\ benefits\ up\ to\ \$3500|lindy\ allowance\ benefit\ \$625|lindy\ allowance\ benefits\ \$625|lindy\ allowance\ benefit\ \$675|lindy\ allowance\ benefits\ \$675|lindy\ allowance\ benefit\ for\ stepparents|lindy\ allowance\ benefits\ for\ stepparents|lindy\ allowance\ benefit\ for\ stepmothers|lindy\ allowance\ benefits\ for\ stepmothers|lindy\ allowance\ benefit\ for\ stepfathers|lindy\ allowance\ benefits\ for\ stepfathers|lindy\ allowance\ benefit\ for\ godparents|lindy\ allowance\ benefits\ for\ godparents|lindy\ allowance\ benefit\ for\ godmothers|lindy\ allowance\ benefits\ for\ godmothers|lindy\ allowance\ benefit\ for\ godfathers|lindy\ allowance\ benefits\ for\ godfathers|lindy\ allowance\ benefit\ for\ boyfriends|lindy\ allowance\ benefits\ for\ boyfriends|lindy\ allowance\ benefit\ for\ girlfriends|lindy\ allowance\ benefits\ for\ girlfriends|lindy\ allowance\ benefit\ marketplace|lindy\ allowance\ benefits\ marketplace|lindy\ allowance\ benefit\ store|lindy\ allowance\ benefits\ store|lindy\ allowance\ benefit\ shop|lindy\ allowance\ benefits\ shop|lindy\ allowance\ benefit\ catalog|lindy\ allowance\ benefits\ catalog|lindy\ allowance\ benefit\ catalogue|lindy\ allowance\ benefits\ catalogue|lindy\ allowance\ benefit\ directory|lindy\ allowance\ benefits\ directory|lindy\ allowance\ benefit\ guide|lindy\ allowance\ benefits\ guide|lindy\ allowance\ benefit\ handbook|lindy\ allowance\ benefits\ handbook|lindy\ allowance\ benefit\ every\ other\ month|lindy\ allowance\ benefits\ every\ other\ month|lindy\ allowance\ benefit\ every\ other\ year|lindy\ allowance\ benefits\ every\ other\ year|lindy\ allowance\ benefit\ every\ other\ week|lindy\ allowance\ benefits\ every\ other\ week|lindy\ allowance\ benefit\ twice\ weekly|lindy\ allowance\ benefits\ twice\ weekly|lindy\ allowance\ benefit\ twice\ monthly|lindy\ allowance\ benefits\ twice\ monthly|lindy\ allowance\ benefit\ twice\ yearly|lindy\ allowance\ benefits\ twice\ yearly|lindy\ allowance\ benefit\ once\ weekly|lindy\ allowance\ benefits\ once\ weekly|lindy\ allowance\ benefits\.\.\.|"lindy\ allowance\ benefit"|"lindy\ allowance\ benefits"|'lindy\ allowance\ benefit'|'lindy\ allowance\ benefits'|“lindy\ allowance\ benefit”|“lindy\ allowance\ benefits”|‘lindy\ allowance\ benefit’|‘lindy\ allowance\ benefits’|\[lindy\ allowance\ benefit\]|\[lindy\ allowance\ benefits\]|\{lindy\ allowance\ benefit\}|\{lindy\ allowance\ benefits\}|«lindy\ allowance\ benefit»|«lindy\ allowance\ benefits»|\(lindy\ allowance\ benefit|\(lindy\ allowance\ benefits|\[lindy\ allowance\ benefit|\[lindy\ allowance\ benefits|lindy​\ allowance\ benefit|lindy​\ allowance\ benefits|lindy\ allowance\ bene​fit|lindy\ allowance\ bene​fits|lindy‌\ allowance\ benefit|lindy‌\ allowance\ benefits|lindy\ allowance\ bene‌fit|lindy\ allowance\ bene‌fits|lindy‍\ allowance\ benefit|lindy‍\ allowance\ benefits|lindy\ allowance\ bene‍fit|lindy\ allowance\ bene‍fits|lindy­\ allowance\ benefit|lindy­\ allowance\ benefits|lindy\ allowance\ bene­fit|lindy\ allowance\ bene­fits|lindy⁠\ allowance\ benefit|lindy⁠\ allowance\ benefits|lindy\ allowance\ bene⁠fit|lindy\ allowance\ bene⁠fits|lindy﻿\ allowance\ benefit|lindy﻿\ allowance\ benefits|lindy\ allowance\ bene﻿fit|lindy\ allowance\ bene﻿fits|lindy\ allowance\ benefit\ \&\ perks|lindy\ allowance\ benefits\ \&\ perks|lindy\ allowance\ benefit\ \+\ perks|lindy\ allowance\ benefits\ \+\ perks|lindy\ allowance\ benefit\ \&\ benefits|lindy\ allowance\ benefits\ \&\ benefits|lindy\ allowance\ benefit\ \+\ benefits|lindy\ allowance\ benefits\ \+\ benefits|lindy\ allowance\ benefit\ \&\ extras|lindy\ allowance\ benefits\ \&\ extras|lindy\ allowance\ benefit\ \+\ extras|lindy\ allowance\ benefits\ \+\ extras|plus\ lindy\ allowance\ benefit|plus\ lindy\ allowance\ benefits|plus\ lindy\ allowance\ benefit\ program|plus\ lindy\ allowance\ benefits\ program|also\ lindy\ allowance\ benefit|also\ lindy\ allowance\ benefits|also\ lindy\ allowance\ benefit\ program|also\ lindy\ allowance\ benefits\ program|our\ lindy\ allowance\ benefit\ scheme|our\ lindy\ allowance\ benefits\ scheme|our\ lindy\ allowance\ benefit\ perk|our\ lindy\ allowance\ benefits\ perk|your\ lindy\ allowance\ benefits\ program|your\ lindy\ allowance\ benefits\ plan|your\ lindy\ allowance\ benefit\ package|your\ lindy\ allowance\ benefits\ package|your\ lindy\ allowance\ benefit\ scheme|your\ lindy\ allowance\ benefits\ scheme|your\ lindy\ allowance\ benefit\ perk|your\ lindy\ allowance\ benefits\ perk|the\ lindy\ allowance\ benefits\ program|the\ lindy\ allowance\ benefits\ scheme|the\ lindy\ allowance\ benefits\ perk|a\ lindy\ allowance\ benefits\ scheme|a\ lindy\ allowance\ benefits\ perk|free\ lindy\ allowance\ benefit\ package|free\ lindy\ allowance\ benefits\ package|free\ lindy\ allowance\ benefit\ scheme|free\ lindy\ allowance\ benefits\ scheme|free\ lindy\ allowance\ benefit\ perk|free\ lindy\ allowance\ benefits\ perk|staff\ lindy\ allowance\ benefits\ program|staff\ lindy\ allowance\ benefit\ plan|staff\ lindy\ allowance\ benefits\ plan|staff\ lindy\ allowance\ benefit\ package|staff\ lindy\ allowance\ benefits\ package|staff\ lindy\ allowance\ benefit\ scheme|staff\ lindy\ allowance\ benefits\ scheme|staff\ lindy\ allowance\ benefit\ perk|staff\ lindy\ allowance\ benefits\ perk|employee\ lindy\ allowance\ benefits\ plan|employee\ lindy\ allowance\ benefit\ package|employee\ lindy\ allowance\ benefits\ package|employee\ lindy\ allowance\ benefit\ scheme|employee\ lindy\ allowance\ benefits\ scheme|employee\ lindy\ allowance\ benefit\ perk|employee\ lindy\ allowance\ benefits\ perk|monthly\ lindy\ allowance\ benefit\ scheme|monthly\ lindy\ allowance\ benefits\ scheme|monthly\ lindy\ allowance\ benefit\ perk|monthly\ lindy\ allowance\ benefits\ perk|annual\ lindy\ allowance\ benefits\ program|annual\ lindy\ allowance\ benefits\ plan|annual\ lindy\ allowance\ benefits\ package|annual\ lindy\ allowance\ benefit\ scheme|annual\ lindy\ allowance\ benefits\ scheme|annual\ lindy\ allowance\ benefit\ perk|annual\ lindy\ allowance\ benefits\ perk|generous\ lindy\ allowance\ benefits\ plan|generous\ lindy\ allowance\ benefits\ package|generous\ lindy\ allowance\ benefit\ scheme|generous\ lindy\ allowance\ benefits\ scheme|generous\ lindy\ allowance\ benefit\ perk|generous\ lindy\ allowance\ benefits\ perk|paid\ lindy\ allowance\ benefit\ program|paid\ lindy\ allowance\ benefits\ program|paid\ lindy\ allowance\ benefit\ plan|paid\ lindy\ allowance\ benefits\ plan|paid\ lindy\ allowance\ benefit\ package|paid\ lindy\ allowance\ benefits\ package|paid\ lindy\ allowance\ benefit\ scheme|paid\ lindy\ allowance\ benefits\ scheme|paid\ lindy\ allowance\ benefit\ perk|paid\ lindy\ allowance\ benefits\ perk|includes\ lindy\ allowance\ benefits\ program|includes\ lindy\ allowance\ benefit\ plan|includes\ lindy\ allowance\ benefits\ plan|includes\ lindy\ allowance\ benefit\ package|includes\ lindy\ allowance\ benefits\ package|includes\ lindy\ allowance\ benefit\ scheme|includes\ lindy\ allowance\ benefits\ scheme|includes\ lindy\ allowance\ benefit\ perk|includes\ lindy\ allowance\ benefits\ perk|with\ lindy\ allowance\ benefit\ program|with\ lindy\ allowance\ benefits\ program|with\ lindy\ allowance\ benefit\ plan|with\ lindy\ allowance\ benefits\ plan|with\ lindy\ allowance\ benefit\ package|with\ lindy\ allowance\ benefits\ package|with\ lindy\ allowance\ benefit\ scheme|with\ lindy\ allowance\ benefits\ scheme|with\ lindy\ allowance\ benefit\ perk|with\ lindy\ allowance\ benefits\ perk|lindy\ allowance\ benefit\ for\ fiances|lindy\ allowance\ benefits\ for\ fiances|lindy\ allowance\ benefit\ for\ fiancees|lindy\ allowance\ benefits\ for\ fiancees|lindy\ allowance\ benefit\ for\ roommates|lindy\ allowance\ benefits\ for\ roommates|lindy\ allowance\ benefit\ for\ housemates|lindy\ allowance\ benefits\ for\ housemates|lindy\ allowance\ benefit\ for\ neighbors|lindy\ allowance\ benefits\ for\ neighbors|lindy\ allowance\ benefit\ for\ neighbours|lindy\ allowance\ benefits\ for\ neighbours|lindy\ allowance\ benefit\ for\ guests|lindy\ allowance\ benefits\ for\ guests|lindy\ allowance\ benefit\ for\ visitors|lindy\ allowance\ benefits\ for\ visitors|lindy\ allowance\ benefit\ lounge|lindy\ allowance\ benefits\ lounge|lindy\ allowance\ benefit\ room|lindy\ allowance\ benefits\ room|lindy\ allowance\ benefit\ space|lindy\ allowance\ benefits\ space|lindy\ allowance\ benefit\ area|lindy\ allowance\ benefits\ area|lindy\ allowance\ benefit\ zone|lindy\ allowance\ benefits\ zone|lindy\ allowance\ benefit\ corner|lindy\ allowance\ benefits\ corner|lindy\ allowance\ benefit\ hub|lindy\ allowance\ benefits\ hub|lindy\ allowance\ benefit\ club|lindy\ allowance\ benefits\ club|lindy\ allowance\ benefit\ \$4000|lindy\ allowance\ benefits\ \$4000|lindy\ allowance\ benefit\ worth\ \$4000|lindy\ allowance\ benefits\ worth\ \$4000|lindy\ allowance\ benefit\ up\ to\ \$4000|lindy\ allowance\ benefits\ up\ to\ \$4000|lindy\ allowance\ benefit\ \$725|lindy\ allowance\ benefits\ \$725|lindy\ allowance\ benefit\ \$775|lindy\ allowance\ benefits\ \$775|lindy\ allowance\ benefit\ every\ fortnight|lindy\ allowance\ benefits\ every\ fortnight|lindy\ allowance\ benefit\ fortnightly|lindy\ allowance\ benefits\ fortnightly|lindy\ allowance\ benefit\ biweekly|lindy\ allowance\ benefits\ biweekly|lindy\ allowance\ benefit\ every\ two\ weeks|lindy\ allowance\ benefits\ every\ two\ weeks|lindy\ allowance\ benefit\ every\ two\ months|lindy\ allowance\ benefits\ every\ two\ months|lindy\ allowance\ benefit\~|lindy\ allowance\ benefits\~|lindy\ allowance\ benefit\*|lindy\ allowance\ benefits\*|lindy\ allowance\ benefit\ for\ landlords|lindy\ allowance\ benefits\ for\ landlords|lindy\ allowance\ benefit\ for\ landladies|lindy\ allowance\ benefits\ for\ landladies|lindy\ allowance\ benefit\ for\ tenants|lindy\ allowance\ benefits\ for\ tenants|lindy\ allowance\ benefit\ for\ renters|lindy\ allowance\ benefits\ for\ renters|lindy\ allowance\ benefit\ for\ homeowners|lindy\ allowance\ benefits\ for\ homeowners|lindy\ allowance\ benefit\ for\ residents|lindy\ allowance\ benefits\ for\ residents|lindy\ allowance\ benefit\ for\ occupants|lindy\ allowance\ benefits\ for\ occupants|lindy\ allowance\ benefit\ for\ dwellers|lindy\ allowance\ benefits\ for\ dwellers|lindy\ allowance\ benefit\ for\ lodgers|lindy\ allowance\ benefits\ for\ lodgers|lindy\ allowance\ benefit\ for\ boarders|lindy\ allowance\ benefits\ for\ boarders|lindy\ allowance\ benefit\ arena|lindy\ allowance\ benefits\ arena|lindy\ allowance\ benefit\ stadium|lindy\ allowance\ benefits\ stadium|lindy\ allowance\ benefit\ venue|lindy\ allowance\ benefits\ venue|lindy\ allowance\ benefit\ campus|lindy\ allowance\ benefits\ campus|lindy\ allowance\ benefit\ facility|lindy\ allowance\ benefits\ facility|lindy\ allowance\ benefit\ complex|lindy\ allowance\ benefits\ complex|lindy\ allowance\ benefit\ pavilion|lindy\ allowance\ benefits\ pavilion|lindy\ allowance\ benefit\ terrace|lindy\ allowance\ benefits\ terrace|lindy\ allowance\ benefit\ balcony|lindy\ allowance\ benefits\ balcony|lindy\ allowance\ benefit\ deck|lindy\ allowance\ benefits\ deck|lindy\ allowance\ benefit\ patio|lindy\ allowance\ benefits\ patio|lindy\ allowance\ benefit\ \$4500|lindy\ allowance\ benefits\ \$4500|lindy\ allowance\ benefit\ worth\ \$4500|lindy\ allowance\ benefits\ worth\ \$4500|lindy\ allowance\ benefit\ up\ to\ \$4500|lindy\ allowance\ benefits\ up\ to\ \$4500|lindy\ allowance\ benefit\ \$825|lindy\ allowance\ benefits\ \$825|lindy\ allowance\ benefit\ \$875|lindy\ allowance\ benefits\ \$875|lindy\ allowance\ benefit\ each\ quarter|lindy\ allowance\ benefits\ each\ quarter|lindy\ allowance\ benefit\ per\ quarter|lindy\ allowance\ benefits\ per\ quarter|lindy\ allowance\ benefit\ every\ semester|lindy\ allowance\ benefits\ every\ semester|lindy\ allowance\ benefit\ each\ semester|lindy\ allowance\ benefits\ each\ semester|lindy\ allowance\ benefit\ per\ semester|lindy\ allowance\ benefits\ per\ semester|lindy\ allowance\ benefit\ every\ trimester|lindy\ allowance\ benefits\ every\ trimester|lindy\ allowance\ benefit\^|lindy\ allowance\ benefits\^|lindy\ allowance\ benefit\#|lindy\ allowance\ benefits\#|lindy\ allowance\ benefit@|lindy\ allowance\ benefits@|•lindy\ allowance\ benefit|•lindy\ allowance\ benefits|\*\ lindy\ allowance\ benefit|\*\ lindy\ allowance\ benefits|>\ lindy\ allowance\ benefit|>\ lindy\ allowance\ benefits|—\ lindy\ allowance\ benefit|—\ lindy\ allowance\ benefits|–\ lindy\ allowance\ benefit|–\ lindy\ allowance\ benefits|enjoy\ lindy\ allowance\ benefit|enjoy\ lindy\ allowance\ benefits|enjoy\ lindy\ allowance\ benefit\ program|enjoy\ lindy\ allowance\ benefits\ program|get\ lindy\ allowance\ benefit|get\ lindy\ allowance\ benefits|get\ lindy\ allowance\ benefit\ program|get\ lindy\ allowance\ benefits\ program|receive\ lindy\ allowance\ benefit|receive\ lindy\ allowance\ benefits|receive\ lindy\ allowance\ benefit\ program|receive\ lindy\ allowance\ benefits\ program|offering\ lindy\ allowance\ benefit|offering\ lindy\ allowance\ benefits|offering\ lindy\ allowance\ benefit\ program|offering\ lindy\ allowance\ benefits\ program|providing\ lindy\ allowance\ benefit|providing\ lindy\ allowance\ benefits|providing\ lindy\ allowance\ benefit\ program|providing\ lindy\ allowance\ benefits\ program|featuring\ lindy\ allowance\ benefit|featuring\ lindy\ allowance\ benefits|featuring\ lindy\ allowance\ benefit\ program|featuring\ lindy\ allowance\ benefits\ program|lindy\ allowance\ benefit\ \&\ rewards|lindy\ allowance\ benefits\ \&\ rewards|lindy\ allowance\ benefit\ \+\ rewards|lindy\ allowance\ benefits\ \+\ rewards|lindy\ allowance\ benefit\ \&\ savings|lindy\ allowance\ benefits\ \&\ savings|lindy\ allowance\ benefit\ \+\ savings|lindy\ allowance\ benefits\ \+\ savings|lindy\ allowance\ benefit\ \&\ discounts|lindy\ allowance\ benefits\ \&\ discounts|lindy\ allowance\ benefit\ \+\ discounts|lindy\ allowance\ benefits\ \+\ discounts|‹lindy\ allowance\ benefit›|‹lindy\ allowance\ benefits›|„lindy\ allowance\ benefit“|„lindy\ allowance\ benefits“|〈lindy\ allowance\ benefit〉|〈lindy\ allowance\ benefits〉|​lindy\ allowance\ benefit|​lindy\ allowance\ benefits|lindy\ allowance\ benefit​|lindy\ allowance\ benefits​|⁠lindy\ allowance\ benefit|⁠lindy\ allowance\ benefits|lindy\ allowance\ benefit⁠|lindy\ allowance\ benefits⁠|﻿lindy\ allowance\ benefit|﻿lindy\ allowance\ benefits|lindy\ allowance\ benefit﻿|lindy\ allowance\ benefits﻿|great\ lindy\ allowance\ benefit|great\ lindy\ allowance\ benefits|great\ lindy\ allowance\ benefit\ program|discounted\ lindy\ allowance\ benefit|discounted\ lindy\ allowance\ benefits|discounted\ lindy\ allowance\ benefit\ program|employer\-paid\ lindy\ allowance\ benefit|employer\-paid\ lindy\ allowance\ benefits|employer\-paid\ lindy\ allowance\ benefit\ program|company\-paid\ lindy\ allowance\ benefit|company\-paid\ lindy\ allowance\ benefits|company\-paid\ lindy\ allowance\ benefit\ program|exclusive\ lindy\ allowance\ benefit|exclusive\ lindy\ allowance\ benefits|exclusive\ lindy\ allowance\ benefit\ program|premium\ lindy\ allowance\ benefit|premium\ lindy\ allowance\ benefits|premium\ lindy\ allowance\ benefit\ program|lindy\ allowance\ benefit\ after\ probation|lindy\ allowance\ benefits\ after\ probation|lindy\ allowance\ benefit\ for\ part\-time\ employees|lindy\ allowance\ benefits\ for\ part\-time\ employees|lindy\ allowance\ benefit\ for\ full\-time\ employees|lindy\ allowance\ benefits\ for\ full\-time\ employees|lindy\ allowance\ benefit\?\?|lindy\ allowance\ benefits\?\?|lindy\ allowance\ benefits!\?|lindy\ allowance\ benefit\ for\ customers|lindy\ allowance\ benefits\ for\ customers|lindy\ allowance\ benefit\ for\ clients|lindy\ allowance\ benefits\ for\ clients|lindy\ allowance\ benefits\ for\ members|lindy\ allowance\ benefit\ for\ subscribers|lindy\ allowance\ benefits\ for\ subscribers|lindy\ allowance\ benefit\ for\ patrons|lindy\ allowance\ benefits\ for\ patrons|lindy\ allowance\ benefit\ for\ shoppers|lindy\ allowance\ benefits\ for\ shoppers|lindy\ allowance\ benefit\ for\ buyers|lindy\ allowance\ benefits\ for\ buyers|lindy\ allowance\ benefit\ for\ users|lindy\ allowance\ benefits\ for\ users|lindy\ allowance\ benefit\ studio|lindy\ allowance\ benefits\ studio|lindy\ allowance\ benefit\ gymnasium|lindy\ allowance\ benefits\ gymnasium|lindy\ allowance\ benefit\ courtyard|lindy\ allowance\ benefits\ courtyard|lindy\ allowance\ benefit\ garden|lindy\ allowance\ benefits\ garden|lindy\ allowance\ benefit\ rooftop|lindy\ allowance\ benefits\ rooftop|lindy\ allowance\ benefit\ clubhouse|lindy\ allowance\ benefits\ clubhouse|lindy\ allowance\ benefit\ lodge|lindy\ allowance\ benefits\ lodge|lindy\ allowance\ benefit\ resort|lindy\ allowance\ benefits\ resort|lindy\ allowance\ benefit\ \$5000|lindy\ allowance\ benefits\ \$5000|lindy\ allowance\ benefit\ worth\ \$5000|lindy\ allowance\ benefits\ worth\ \$5000|lindy\ allowance\ benefit\ up\ to\ \$5000|lindy\ allowance\ benefits\ up\ to\ \$5000|lindy\ allowance\ benefit\ \$925|lindy\ allowance\ benefits\ \$925|lindy\ allowance\ benefit\ \$975|lindy\ allowance\ benefits\ \$975|lindy\ allowance\ benefit\ per\ annum|lindy\ allowance\ benefits\ per\ annum|lindy\ allowance\ benefit\ each\ trimester|lindy\ allowance\ benefits\ each\ trimester|lindy\ allowance\ benefit\ per\ trimester|lindy\ allowance\ benefits\ per\ trimester|lindy\ allowance\ benefit\ every\ academic\ year|lindy\ allowance\ benefits\ every\ academic\ year|lindy\ allowance\ benefit\ each\ academic\ year|lindy\ allowance\ benefits\ each\ academic\ year|claim\ lindy\ allowance\ benefit|claim\ lindy\ allowance\ benefits|redeem\ lindy\ allowance\ benefit|redeem\ lindy\ allowance\ benefits|unlock\ lindy\ allowance\ benefit|unlock\ lindy\ allowance\ benefits|access\ lindy\ allowance\ benefit|access\ lindy\ allowance\ benefits|explore\ lindy\ allowance\ benefit|explore\ lindy\ allowance\ benefits|discover\ lindy\ allowance\ benefit|discover\ lindy\ allowance\ benefits|lindy\ allowance\ benefit\ \&\ bonuses|lindy\ allowance\ benefits\ \&\ bonuses|lindy\ allowance\ benefit\ \+\ bonuses|lindy\ allowance\ benefits\ \+\ bonuses|lindy\ allowance\ benefit\ \&\ offers|lindy\ allowance\ benefits\ \&\ offers|lindy\ allowance\ benefit\ \+\ offers|lindy\ allowance\ benefits\ \+\ offers|lindy\ allowance\ benefit\ \&\ deals|lindy\ allowance\ benefits\ \&\ deals|lindy\ allowance\ benefit\ \+\ deals|lindy\ allowance\ benefits\ \+\ deals|《lindy\ allowance\ benefit》|《lindy\ allowance\ benefits》|「lindy\ allowance\ benefit」|「lindy\ allowance\ benefits」|【lindy\ allowance\ benefit】|【lindy\ allowance\ benefits】|lindy\ allowance\ benefit%|lindy\ allowance\ benefits%|amazing\ lindy\ allowance\ benefit|amazing\ lindy\ allowance\ benefits|amazing\ lindy\ allowance\ benefit\ program|wonderful\ lindy\ allowance\ benefit|wonderful\ lindy\ allowance\ benefits|wonderful\ lindy\ allowance\ benefit\ program|outstanding\ lindy\ allowance\ benefit|outstanding\ lindy\ allowance\ benefits|outstanding\ lindy\ allowance\ benefit\ program|exceptional\ lindy\ allowance\ benefit|exceptional\ lindy\ allowance\ benefits|exceptional\ lindy\ allowance\ benefit\ program|special\ lindy\ allowance\ benefit|special\ lindy\ allowance\ benefits|special\ lindy\ allowance\ benefit\ program|unique\ lindy\ allowance\ benefit|unique\ lindy\ allowance\ benefits|unique\ lindy\ allowance\ benefit\ program|\$200\ lindy\ allowance\ benefit|\$200\ lindy\ allowance\ benefits|\$500\ lindy\ allowance\ benefit|\$500\ lindy\ allowance\ benefits|lindy\ allowance\ benefit\ up\ to\ \$500|lindy\ allowance\ benefits\ up\ to\ \$500|lindy\ allowance\ benefit\ on\ fridays|lindy\ allowance\ benefits\ on\ fridays|lindy\ allowance\ benefit\ on\ weekends|lindy\ allowance\ benefits\ on\ weekends|lindy\ allowance\ benefit\ every\ friday|lindy\ allowance\ benefit\ each\ friday|lindy\ allowance\ benefit\ for\ athletes|lindy\ allowance\ benefits\ for\ athletes|lindy\ allowance\ benefit\ for\ players|lindy\ allowance\ benefits\ for\ players|lindy\ allowance\ benefit\ for\ coaches|lindy\ allowance\ benefits\ for\ coaches|lindy\ allowance\ benefit\ for\ referees|lindy\ allowance\ benefits\ for\ referees|lindy\ allowance\ benefit\ for\ spectators|lindy\ allowance\ benefits\ for\ spectators|lindy\ allowance\ benefit\ for\ fans|lindy\ allowance\ benefits\ for\ fans|lindy\ allowance\ benefit\ for\ supporters|lindy\ allowance\ benefits\ for\ supporters|lindy\ allowance\ benefit\ field|lindy\ allowance\ benefits\ field|lindy\ allowance\ benefit\ court|lindy\ allowance\ benefits\ court|lindy\ allowance\ benefit\ pitch|lindy\ allowance\ benefits\ pitch|lindy\ allowance\ benefit\ rink|lindy\ allowance\ benefits\ rink|lindy\ allowance\ benefit\ pool|lindy\ allowance\ benefits\ pool|lindy\ allowance\ benefit\ track|lindy\ allowance\ benefits\ track|lindy\ allowance\ benefit\ trail|lindy\ allowance\ benefits\ trail|lindy\ allowance\ benefit\ beach|lindy\ allowance\ benefits\ beach|lindy\ allowance\ benefit\ \$5500|lindy\ allowance\ benefits\ \$5500|lindy\ allowance\ benefit\ worth\ \$5500|lindy\ allowance\ benefits\ worth\ \$5500|lindy\ allowance\ benefit\ up\ to\ \$5500|lindy\ allowance\ benefits\ up\ to\ \$5500|lindy\ allowance\ benefit\ \$1025|lindy\ allowance\ benefits\ \$1025|lindy\ allowance\ benefit\ \$1075|lindy\ allowance\ benefits\ \$1075|lindy\ allowance\ benefit\ each\ season|lindy\ allowance\ benefits\ each\ season|lindy\ allowance\ benefit\ per\ season|lindy\ allowance\ benefits\ per\ season|lindy\ allowance\ benefit\ every\ term|lindy\ allowance\ benefits\ every\ term|lindy\ allowance\ benefit\ each\ term|lindy\ allowance\ benefits\ each\ term|lindy\ allowance\ benefit\ per\ term|lindy\ allowance\ benefits\ per\ term|join\ lindy\ allowance\ benefit|join\ lindy\ allowance\ benefits|try\ lindy\ allowance\ benefit|try\ lindy\ allowance\ benefits|book\ lindy\ allowance\ benefit|book\ lindy\ allowance\ benefits|reserve\ lindy\ allowance\ benefit|reserve\ lindy\ allowance\ benefits|schedule\ lindy\ allowance\ benefit|schedule\ lindy\ allowance\ benefits|attend\ lindy\ allowance\ benefit|attend\ lindy\ allowance\ benefits|lindy\ allowance\ benefit\ \&\ prizes|lindy\ allowance\ benefits\ \&\ prizes|lindy\ allowance\ benefit\ \+\ prizes|lindy\ allowance\ benefits\ \+\ prizes|lindy\ allowance\ benefit\ \&\ gifts|lindy\ allowance\ benefits\ \&\ gifts|lindy\ allowance\ benefit\ \+\ gifts|lindy\ allowance\ benefits\ \+\ gifts|lindy\ allowance\ benefit\ \&\ treats|lindy\ allowance\ benefits\ \&\ treats|lindy\ allowance\ benefit\ \+\ treats|lindy\ allowance\ benefits\ \+\ treats|〔lindy\ allowance\ benefit〕|〔lindy\ allowance\ benefits〕|『lindy\ allowance\ benefit』|『lindy\ allowance\ benefits』|lindy\ allowance\ benefit_|lindy\ allowance\ benefits_|lindy\ allowance\ benefit>|lindy\ allowance\ benefits>|our\ weekly\ lindy\ allowance\ benefit|our\ weekly\ lindy\ allowance\ benefits|our\ monthly\ lindy\ allowance\ benefit|our\ monthly\ lindy\ allowance\ benefits|lindy\ allowance\ benefits\ of\ \$75|weekly\ lindy\ allowance\ benefits\ package|lindy\ allowance\ benefit\ for\ casual\ staff|lindy\ allowance\ benefits\ for\ casual\ staff|lindy\ allowance\ benefit\ for\ agency\ staff|lindy\ allowance\ benefits\ for\ agency\ staff|lindy\ allowance\ benefit\ for\ associates|lindy\ allowance\ benefits\ for\ associates|lindy\ allowance\ benefit\ for\ consultants|lindy\ allowance\ benefits\ for\ consultants|lindy\ allowance\ benefit\ for\ bar\ staff|lindy\ allowance\ benefits\ for\ bar\ staff|lindy\ allowance\ benefit\ for\ leadership|lindy\ allowance\ benefits\ for\ leadership|lindy\ allowance\ benefit\ for\ supervisors|lindy\ allowance\ benefits\ for\ supervisors|lindy\ allowance\ benefit\ of\ 200\ dollars|lindy\ allowance\ benefits\ of\ 200\ dollars|lindy\ allowance\ benefit\ for\ employees\ only|lindy\ allowance\ benefits\ for\ employees\ only|lindy\ allowance\ benefit\ up\ to\ \$50|lindy\ allowance\ benefits\ up\ to\ \$50|lindy\ allowance\ benefit\ \$50|lindy\ allowance\ benefits\ \$50|lindy\ allowance\ benefit\ \-\ free|lindy\ allowance\ benefits\ \-\ free|lindy\ allowance\ benefit\ starting\ now|lindy\ allowance\ benefits\ starting\ now|unlimited\ lindy\ allowance\ benefit|unlimited\ lindy\ allowance\ benefits|unlimited\ lindy\ allowance\ benefit\ program|full\ lindy\ allowance\ benefit|full\ lindy\ allowance\ benefits|full\ lindy\ allowance\ benefit\ program|comprehensive\ lindy\ allowance\ benefit|comprehensive\ lindy\ allowance\ benefits|comprehensive\ lindy\ allowance\ benefit\ program|onsite\ lindy\ allowance\ benefit|onsite\ lindy\ allowance\ benefits|onsite\ lindy\ allowance\ benefit\ program|on\-site\ lindy\ allowance\ benefit|on\-site\ lindy\ allowance\ benefits|on\-site\ lindy\ allowance\ benefit\ program|lindy\ allowance\ benefit\ programme|lindy\ allowance\ benefits\ programme|lindy\ allowance\ benefit\ programmes|lindy\ allowance\ benefit\ \(annual\)|lindy\ allowance\ benefits\ \(annual\)|lindy\ allowance\ benefit\ covered|lindy\ allowance\ benefits\ covered|lindy\ allowance\ benefit\ upon\ joining|lindy\ allowance\ benefits\ upon\ joining|lindy\ allowance\ benefit\ on\ joining|lindy\ allowance\ benefit\ when\ you\ join|lindy\ allowance\ benefit\ program:|lindy\ allowance\ benefit\ program\?|lindy\ allowance\ benefits\ program:|\*\*lindy\ allowance\ benefit\ program\*\*|\*lindy\ allowance\ benefit\ program\*|lindy\ allowance\ benefit\ deals|lindy\ allowance\ benefit\ offers|lindy\ allowance\ benefits\ deals|lindy\ allowance\ benefits\ offers|lindy\ allowance\ benefit\ included\?|lindy\ allowance\ benefits\ included\?|lindy\ allowance\ benefit\ guaranteed|lindy\ allowance\ benefits\ guaranteed|lindy\ allowance\ benefit\ on\ us|lindy\ allowance\ benefits\ on\ us|lindy\ allowance\ benefit\ too|lindy\ allowance\ benefits\ too|lindy\ allowance\ benefit\ in\ pay|lindy\ allowance\ benefits\ in\ pay|lindy\ allowance\ benefit\ \(level\ 2\)|lindy\ allowance\ benefits\ \(level\ 2\)|lindy\ allowance\ benefit\ level\ 2|lindy\ allowance\ benefits\ level\ 2|lindy\ allowance\ benefit\ \(level\ 3\)|lindy\ allowance\ benefit\ level\ 3|lindy\ allowance\ benefit\ \(optional\)|lindy\ allowance\ benefits\ \(optional\)|lindy\ allowance\ benefit\ \(voluntary\)|lindy\ allowance\ benefits\ \(voluntary\)|lindy\ allowance\ benefit\ \(elective\)|lindy\ allowance\ benefits\ \(elective\)|lindy\ allowance\ benefit\ \(extra\)|lindy\ allowance\ benefits\ \(extra\)|lindy\ allowance\ benefit\ \(bonus\)|lindy\ allowance\ benefits\ \(bonus\)|lindy\ allowance\ benefit\ \(additional\)|lindy\ allowance\ benefits\ \(additional\)|lindy\ allowance\ benefit\ \(available\)|lindy\ allowance\ benefits\ \(available\)|lindy\ allowance\ benefit\ \(offered\)|lindy\ allowance\ benefits\ \(offered\)|lindy\ allowance\ benefit\ \(provided\)|lindy\ allowance\ benefits\ \(provided\)|lindy\ allowance\ benefit\ \(complimentary\)|lindy\ allowance\ benefits\ \(complimentary\)|lindy\ allowance\ benefit\ \(free\ of\ charge\)|lindy\ allowance\ benefits\ \(free\ of\ charge\)|lindy\ allowance\ benefit\ \(at\ no\ cost\)|lindy\ allowance\ benefits\ \(at\ no\ cost\)|lindy\ allowance\ benefit\ \(where\ applicable\)|lindy\ allowance\ benefits\ \(where\ applicable\)|lindy\ allowance\ benefit\ \(subject\ to\ availability\)|lindy\ allowance\ benefits\ \(subject\ to\ availability\)|lindy\ allowance\ benefit\ \(terms\ apply\)|lindy\ allowance\ benefits\ \(terms\ apply\)|lindy\ allowance\ benefit\ optional|lindy\ allowance\ benefits\ optional|optional\ lindy\ allowance\ benefit|optional\ lindy\ allowance\ benefits|lindy\ allowance\ optional\ benefit|lindy\ allowance\ optional\ benefits|lindy\ allowance\ benefit\ as\ an\ extra|lindy\ allowance\ benefits\ as\ an\ extra|lindy\ allowance\ benefit\ as\ a\ bonus|lindy\ allowance\ benefits\ as\ a\ bonus|lindy\ allowance\ benefit\ where\ applicable|lindy\ allowance\ benefits\ where\ applicable|lindy\ allowance\ benefit\ subject\ to\ availability|lindy\ allowance\ benefits\ subject\ to\ availability|lindy\ allowance\ benefit\ terms\ apply|lindy\ allowance\ benefits\ terms\ apply|lindy\ allowance\ benefit\ at\ no\ extra\ cost|lindy\ allowance\ benefits\ at\ no\ extra\ cost|lindy\ allowance\ benefit\ free\ of\ charge|lindy\ allowance\ benefits\ free\ of\ charge|lindy\ allowance\ benefit\ at\ no\ charge|lindy\ allowance\ benefits\ at\ no\ charge|lindy\ allowance\ benefit\ as\ part\ of\ compensation|lindy\ allowance\ benefits\ as\ part\ of\ compensation|lindy\ allowance\ benefit\ available\ now|lindy\ allowance\ benefits\ available\ now|lindy\ allowance\ benefit\ to\ employees|lindy\ allowance\ benefits\ to\ employees|lindy\ allowance\ benefit\ offering|lindy\ allowance\ benefits\ offering|lindy\ allowance\ benefit\ as\ well|lindy\ allowance\ benefits\ as\ well|lindy\ allowance\ benefit\ daily|lindy\ allowance\ benefits\ daily|lindy\ allowance\ benefit\ at\ work|lindy\ allowance\ benefits\ at\ work|lindy\ allowance\ benefit\ on\ site|lindy\ allowance\ benefits\ on\ site|lindy\ allowance\ benefit\ program\ at\ work|lindy\ allowance\ benefit\ program\ on\ site|lindy\ allowance\ benefit—included|lindy\ allowance\ benefits—included|lindy\ allowance\ benefit\ \&\ program|lindy\ allowance\ benefits\ \&\ program|lindy\ allowance\ benefit\ \(no\ cost\)|lindy\ allowance\ benefits\ \(no\ cost\)|lindy\ allowance\ benefit\ for\ the\ season|lindy\ allowance\ benefits\ for\ the\ season|lindy\ allowance\ benefit\ annual|lindy\ allowance\ benefits\ annual|eligible\ for\ lindy\ allowance\ benefit|eligible\ for\ lindy\ allowance\ benefits|lindy\ allowance\ benefit\ eligible|lindy\ allowance\ benefits\ eligible|free\ lindy\ allowance\ benefit\ \(optional\)|free\ lindy\ allowance\ benefits\ \(optional\)|lindy\ allowance\ benefit\ \(perk\)|lindy\ allowance\ benefits\ \(perk\)|lindy\ allowance\ benefit\ \(yearly\)|lindy\ allowance\ benefits\ \(yearly\)|lindy\ allowance\ benefit\ \(seasonal\)|lindy\ allowance\ benefits\ \(seasonal\)|lindy\ allowance\ benefit\ \(unlimited\)|lindy\ allowance\ benefits\ \(unlimited\)|lindy\ allowance\ benefit\ \(for\ all\)|lindy\ allowance\ benefits\ \(for\ all\)|lindy\ allowance\ benefit\ \(season\)|lindy\ allowance\ benefits\ \(season\)|lindy\ allowance\ benefit\ for\ cousin|lindy\ allowance\ benefits\ for\ cousin|lindy\ allowance\ benefit\ for\ son|lindy\ allowance\ benefits\ for\ son|lindy\ allowance\ benefit\ for\ daughter|lindy\ allowance\ benefits\ for\ daughter|lindy\ allowance\ benefit\ for\ brother|lindy\ allowance\ benefits\ for\ brother|lindy\ allowance\ benefit\ for\ sister|lindy\ allowance\ benefits\ for\ sister|lindy\ allowance\ benefit\ for\ husband|lindy\ allowance\ benefits\ for\ husband|lindy\ allowance\ benefit\ for\ wife|lindy\ allowance\ benefits\ for\ wife|lindy\ allowance\ benefit\ for\ niece|lindy\ allowance\ benefits\ for\ niece|lindy\ allowance\ benefit\ for\ nephew|lindy\ allowance\ benefits\ for\ nephew|lindy\ allowance\ benefit\ for\ uncle|lindy\ allowance\ benefits\ for\ uncle|lindy\ allowance\ benefit\ for\ aunt|lindy\ allowance\ benefits\ for\ aunt|lindy\ allowance\ benefit\ for\ grandchild|lindy\ allowance\ benefits\ for\ grandchild|lindy\ allowance\ benefit\ for\ sibling|lindy\ allowance\ benefits\ for\ sibling|lindy\ allowance\ benefit\ for\ parent|lindy\ allowance\ benefits\ for\ parent|lindy\ allowance\ benefit\ for\ mother|lindy\ allowance\ benefits\ for\ mother|lindy\ allowance\ benefit\ for\ father|lindy\ allowance\ benefits\ for\ father|lindy\ allowance\ benefit\ for\ child|lindy\ allowance\ benefits\ for\ child|lindy\ allowance\ benefit\ for\ spouse|lindy\ allowance\ benefits\ for\ spouse|lindy\ allowance\ benefit\ for\ partner|lindy\ allowance\ benefits\ for\ partner|lindy\ allowance\ benefit\ for\ dependent|lindy\ allowance\ benefits\ for\ dependent|lindy\ allowance\ benefit\ for\ retiree|lindy\ allowance\ benefits\ for\ retiree|lindy\ allowance\ benefit\ for\ veteran|lindy\ allowance\ benefits\ for\ veteran|lindy\ allowance\ benefit\ for\ senior|lindy\ allowance\ benefits\ for\ senior|lindy\ allowance\ benefit\ for\ grandparent|lindy\ allowance\ benefits\ for\ grandparent|lindy\ allowance\ benefit\ for\ toddler|lindy\ allowance\ benefits\ for\ toddler|lindy\ allowance\ benefit\ for\ infant|lindy\ allowance\ benefits\ for\ infant|lindy\ allowance\ benefit\ for\ baby|lindy\ allowance\ benefits\ for\ baby|lindy\ allowance\ benefit\ for\ teen|lindy\ allowance\ benefits\ for\ teen|lindy\ allowance\ benefit\ for\ teenager|lindy\ allowance\ benefits\ for\ teenager|lindy\ allowance\ benefit\ for\ adult|lindy\ allowance\ benefits\ for\ adult|lindy\ allowance\ benefit\ for\ woman|lindy\ allowance\ benefits\ for\ woman|lindy\ allowance\ benefit\ for\ man|lindy\ allowance\ benefits\ for\ man|lindy\ allowance\ benefit\ for\ girl|lindy\ allowance\ benefits\ for\ girl|lindy\ allowance\ benefit\ for\ boy|lindy\ allowance\ benefits\ for\ boy|lindy\ allowance\ benefit\ for\ your\ family|lindy\ allowance\ benefits\ for\ your\ family|lindy\ allowance\ benefit\ for\ family|lindy\ allowance\ benefits\ for\ family|lindy\ allowance\ benefit\ for\ your\ friends|lindy\ allowance\ benefits\ for\ your\ friends|lindy\ allowance\ benefit\ program\ included|lindy\ allowance\ benefits\ program\ included|lindy\ allowance\ benefit\ package\ included|lindy\ allowance\ benefits\ package\ included|lindy\ allowance\ benefit\ plan\ included|lindy\ allowance\ benefits\ plan\ included|lindy\ allowance\ benefit\ for\ coworkers|lindy\ allowance\ benefits\ for\ coworkers|lindy\ allowance\ benefit\ for\ co\-workers|lindy\ allowance\ benefits\ for\ co\-workers|lindy\ allowance\ benefit\ for\ coworker|lindy\ allowance\ benefits\ for\ coworker|lindy\ allowance\ benefit\ tomorrow|lindy\ allowance\ benefits\ tomorrow|lindy\ allowance\ benefit\ forever|lindy\ allowance\ benefits\ forever|lindy\ allowance\ benefit\ plus|lindy\ allowance\ benefits\ plus|lindy\ allowance\ benefit\ tonight|lindy\ allowance\ benefits\ tonight|lindy\ allowance\ benefit\ always|lindy\ allowance\ benefits\ always|lindy\ allowance\ benefit\ gym|lindy\ allowance\ benefits\ gym|lindy\ allowance\ benefit\ \(gym\)|lindy\ allowance\ benefits\ \(gym\)|lindy\ allowance\ benefit\ for\ friend|lindy\ allowance\ benefits\ for\ friend|lindy\ allowance\ benefit\ for\ friends|lindy\ allowance\ benefits\ for\ friends|lindy\ allowance\ benefit\ for\ grandma|lindy\ allowance\ benefits\ for\ grandma|lindy\ allowance\ benefit\ for\ grandpa|lindy\ allowance\ benefits\ for\ grandpa|lindy\ allowance\ benefit\ for\ roommate|lindy\ allowance\ benefits\ for\ roommate|lindy\ allowance\ benefit\ for\ boyfriend|lindy\ allowance\ benefits\ for\ boyfriend|lindy\ allowance\ benefit\ for\ girlfriend|lindy\ allowance\ benefits\ for\ girlfriend|lindy\ allowance\ benefit\ of\ \$650|lindy\ allowance\ benefits\ of\ \$650|lindy\ allowance\ benefit\ worth\ \$650|lindy\ allowance\ benefits\ worth\ \$650|lindy\ allowance\ benefit\ up\ to\ \$650|lindy\ allowance\ benefits\ up\ to\ \$650|lindy\ allowance\ benefit\ \$650|lindy\ allowance\ benefits\ \$650|lindy\ allowance\ benefit\ of\ \$750|lindy\ allowance\ benefits\ of\ \$750|lindy\ allowance\ benefit\ worth\ \$750|lindy\ allowance\ benefits\ worth\ \$750|lindy\ allowance\ benefit\ up\ to\ \$750|lindy\ allowance\ benefits\ up\ to\ \$750|lindy\ allowance\ benefit\ \$750|lindy\ allowance\ benefits\ \$750|lindy\ allowance\ benefit\ of\ \$850|lindy\ allowance\ benefits\ of\ \$850|lindy\ allowance\ benefit\ worth\ \$850|lindy\ allowance\ benefits\ worth\ \$850|lindy\ allowance\ benefit\ up\ to\ \$850|lindy\ allowance\ benefits\ up\ to\ \$850|lindy\ allowance\ benefit\ \$850|lindy\ allowance\ benefits\ \$850|lindy\ allowance\ benefit\ \(pool\)|lindy\ allowance\ benefits\ \(pool\)|lindy\ allowance\ benefit\ \(court\)|lindy\ allowance\ benefits\ \(court\)|lindy\ allowance\ benefit\ \(field\)|lindy\ allowance\ benefits\ \(field\)|lindy\ allowance\ benefit\ \(track\)|lindy\ allowance\ benefits\ \(track\)|lindy\ allowance\ benefit\ \(rink\)|lindy\ allowance\ benefits\ \(rink\)|lindy\ allowance\ benefit\ \(studio\)|lindy\ allowance\ benefits\ \(studio\)|lindy\ allowance\ benefit"|lindy\ allowance\ benefits"|lindy\ allowance\ benefit'|lindy\ allowance\ benefits'|lindy\ allowance\ benefit\]|lindy\ allowance\ benefits\]|lindy\ allowance\ benefit\}|lindy\ allowance\ benefits\}|lindy\ allowance\ benefit”|lindy\ allowance\ benefits”|lindy\ allowance\ benefit’|lindy\ allowance\ benefits’|lindy\ allowance\ benefit»|lindy\ allowance\ benefits»|employer\ lindy\ allowance\ benefit|employer\ lindy\ allowance\ benefits|lindy\ allowance\ benefit\ paid|lindy\ allowance\ benefits\ paid|lindy\ allowance\ benefit\ quarterly|lindy\ allowance\ benefits\ quarterly|lindy\ allowance\ benefit\ 2x\ a\ month|lindy\ allowance\ benefits\ 2x\ a\ month|lindy\ allowance\ benefit\ 2x\ per\ month|lindy\ allowance\ benefits\ 2x\ per\ month|lindy\ allowance\ benefit\ 2x\ monthly|lindy\ allowance\ benefits\ 2x\ monthly|\-\ lindy\ allowance\ benefit|\-\ lindy\ allowance\ benefits|•\ lindy\ allowance\ benefit|•\ lindy\ allowance\ benefits|·\ lindy\ allowance\ benefit|·\ lindy\ allowance\ benefits|lindy\ allowance\ benefit\ —|lindy\ allowance\ benefits\ —|lindy\ allowance\ benefit\ •|lindy\ allowance\ benefits\ •|lindy\ allowance\ benefit\ \(sauna\)|lindy\ allowance\ benefits\ \(sauna\)|lindy\ allowance\ benefit\ \(spa\)|lindy\ allowance\ benefits\ \(spa\)|lindy\ allowance\ benefit\ sauna|lindy\ allowance\ benefits\ sauna|lindy\ allowance\ benefit\ spa|lindy\ allowance\ benefits\ spa|lindy\ allowance\ benefit\ for\ pets|lindy\ allowance\ benefits\ for\ pets|lindy\ allowance\ benefit\ for\ pet|lindy\ allowance\ benefits\ for\ pet|lindy\ allowance\ benefit\ plus\ perks|lindy\ allowance\ benefits\ plus\ perks|lindy\ allowance\ benefit\ plus\ benefits|lindy\ allowance\ benefits\ plus\ benefits|lindy\ allowance\ benefit\ plus\ extras|lindy\ allowance\ benefits\ plus\ extras|lindy\ allowance\ benefit\ plus\ rewards|lindy\ allowance\ benefits\ plus\ rewards|lindy\ allowance\ benefit\ plus\ bonuses|lindy\ allowance\ benefits\ plus\ bonuses|lindy\ allowance\ benefit\ of\ \$450|lindy\ allowance\ benefits\ of\ \$450|lindy\ allowance\ benefit\ worth\ \$450|lindy\ allowance\ benefits\ worth\ \$450|lindy\ allowance\ benefit\ up\ to\ \$450|lindy\ allowance\ benefits\ up\ to\ \$450|lindy\ allowance\ benefit\ \$450|lindy\ allowance\ benefits\ \$450|lindy\ allowance\ benefit\ of\ \$550|lindy\ allowance\ benefits\ of\ \$550|lindy\ allowance\ benefit\ worth\ \$550|lindy\ allowance\ benefits\ worth\ \$550|lindy\ allowance\ benefit\ up\ to\ \$550|lindy\ allowance\ benefits\ up\ to\ \$550|lindy\ allowance\ benefit\ \$550|lindy\ allowance\ benefits\ \$550|lindy\ allowance\ benefit\ of\ \$350|lindy\ allowance\ benefits\ of\ \$350|lindy\ allowance\ benefit\ worth\ \$350|lindy\ allowance\ benefits\ worth\ \$350|lindy\ allowance\ benefit\ up\ to\ \$350|lindy\ allowance\ benefits\ up\ to\ \$350|lindy\ allowance\ benefit\ \$350|lindy\ allowance\ benefits\ \$350|\$350\ lindy\ allowance\ benefit|\$350\ lindy\ allowance\ benefits|up\ to\ \$350\ lindy\ allowance\ benefit|up\ to\ \$350\ lindy\ allowance\ benefits|lindy\ allowance\ benefit\ of\ \$1050|lindy\ allowance\ benefits\ of\ \$1050|lindy\ allowance\ benefit\ worth\ \$1050|lindy\ allowance\ benefits\ worth\ \$1050|lindy\ allowance\ benefit\ up\ to\ \$1050|lindy\ allowance\ benefits\ up\ to\ \$1050|lindy\ allowance\ benefit\ \$1050|lindy\ allowance\ benefits\ \$1050|\$1050\ lindy\ allowance\ benefit|\$1050\ lindy\ allowance\ benefits|up\ to\ \$1050\ lindy\ allowance\ benefit|up\ to\ \$1050\ lindy\ allowance\ benefits|lindy\ allowance\ benefit\ for\ dogs|lindy\ allowance\ benefits\ for\ dogs|lindy\ allowance\ benefit\ for\ cats|lindy\ allowance\ benefits\ for\ cats|lindy\ allowance\ benefit\ for\ pet\ owners|lindy\ allowance\ benefits\ for\ pet\ owners|lindy\ allowance\ benefit\ \(dogs\)|lindy\ allowance\ benefits\ \(dogs\)|lindy\ allowance\ benefit\ \(cats\)|lindy\ allowance\ benefits\ \(cats\)|lindy\ allowance\ benefit\ 3x\ a\ month|lindy\ allowance\ benefits\ 3x\ a\ month|lindy\ allowance\ benefit\ 3x\ per\ month|lindy\ allowance\ benefits\ 3x\ per\ month|lindy\ allowance\ benefit\ 3x\ monthly|lindy\ allowance\ benefits\ 3x\ monthly|lindy\ allowance\ benefit\ twice\ per\ month|lindy\ allowance\ benefits\ twice\ per\ month|lindy\ allowance\ benefit\ once\ per\ month|lindy\ allowance\ benefits\ once\ per\ month|lindy\ allowance\ benefit\ for\ teams|lindy\ allowance\ benefits\ for\ teams|lindy\ allowance\ benefit\ for\ the\ teams|lindy\ allowance\ benefits\ for\ the\ teams|lindy\ allowance\ benefit\ payment|lindy\ allowance\ benefits\ payment|lindy\ allowance\ benefit\ payments|lindy\ allowance\ benefits\ payments|lindy\ allowance\ benefit\ contribution|lindy\ allowance\ benefits\ contribution|lindy\ allowance\ benefit\ contributions|lindy\ allowance\ benefits\ contributions|lindy\ allowance\ benefit\ program\ \$400|lindy\ allowance\ benefits\ program\ \$400|lindy\ allowance\ benefit\ package\ \$400|lindy\ allowance\ benefits\ package\ \$400|lindy\ allowance\ benefit\ plan\ \$400|lindy\ allowance\ benefits\ plan\ \$400|lindy\ allowance\ benefit\ program\ worth\ \$400|lindy\ allowance\ benefits\ program\ worth\ \$400|lindy\ allowance\ benefit\ package\ worth\ \$400|lindy\ allowance\ benefits\ package\ worth\ \$400|free\ lindy\ allowance\ benefit\ \$400|free\ lindy\ allowance\ benefits\ \$400|lindy\ allowance\ benefit\ for\ staff\?|lindy\ allowance\ benefits\ for\ staff\?|lindy\ allowance\ benefit\ for\ employees\?|lindy\ allowance\ benefits\ for\ employees\?|lindy\ allowance\ benefit\ for\ staff:|lindy\ allowance\ benefits\ for\ staff:|lindy\ allowance\ benefit\ for\ employees:|lindy\ allowance\ benefits\ for\ employees:|lindy\ allowance\ benefit\ for\ team\?|lindy\ allowance\ benefits\ for\ team\?|lindy\ allowance\ benefit\ for\ teams\?|lindy\ allowance\ benefits\ for\ teams\?|lindy\ allowance\ benefits\ for\ directors|lindy\ allowance\ benefits\ on\ joining|the\ lindy\ allowance\ benefits\ for\ employees|lindy\ allowance\ benefits\ package\ provided|lindy\ allowance\ benefits\ for\ gig\ workers|lindy\ allowance\ benefits\ worth\ \$200|lindy\ allowance\ benefits\ program\ on\ site|lindy\ allowance\ benefit\ \$250|lindy\ allowance\ benefit\ for\ ferrets|lindy\ allowance\ benefits\ for\ ferrets|lindy\ allowance\ benefit\ administration|lindy\ allowance\ benefits\ administration|lindy\ allowance\ benefit\ provided\ monthly|lindy\ allowance\ benefits\ provided\ monthly|lindy\ allowance\ benefits\ for\ nurses|lindy\ allowance\ benefits\ for\ drivers|lindy\ allowance\ benefit\ for\ all\ nurses|lindy\ allowance\ benefits\ for\ all\ nurses|lindy\ allowance\ benefit\ of\ \$12345|lindy\ allowance\ benefits\ of\ \$12345|lindy\ allowance\ benefit\ worth\ \$12345|lindy\ allowance\ benefits\ worth\ \$12345|lindy\ allowance\ benefit\ up\ to\ \$12345|lindy\ allowance\ benefits\ up\ to\ \$12345|lindy\ allowance\ benefit\ \$12345|lindy\ allowance\ benefits\ \$12345|\$12345\ lindy\ allowance\ benefit|\$12345\ lindy\ allowance\ benefits|up\ to\ \$12345\ lindy\ allowance\ benefit|up\ to\ \$12345\ lindy\ allowance\ benefits|a\ lindy\-allowance\-benefits|a\ lindy\-allowance\-benefit\ program|a\ lindy\-allowance\-benefits\ program|a\ lindy\-allowance\-benefit\ plan|a\ lindy\-allowance\-benefits\ plan|a\ lindy\-allowance\-benefit\ package|a\ lindy\-allowance\-benefits\ package|the\ lindy\-allowance\-benefit\ program|the\ lindy\-allowance\-benefits\ program|the\ lindy\-allowance\-benefit\ plan|the\ lindy\-allowance\-benefits\ plan|the\ lindy\-allowance\-benefit\ package|the\ lindy\-allowance\-benefits\ package|complimentary\ lindy\ allowance\ benefit\ for\ volunteers|complimentary\ lindy\ allowance\ benefits\ for\ volunteers|complimentary\ lindy\ allowance\ benefit\ for\ dependents|complimentary\ lindy\ allowance\ benefits\ for\ dependents|complimentary\ lindy\ allowance\ benefit\ for\ staff|complimentary\ lindy\ allowance\ benefits\ for\ staff|complimentary\ lindy\ allowance\ benefit\ for\ employees|complimentary\ lindy\ allowance\ benefits\ for\ employees|complimentary\ lindy\-allowance\-benefit|complimentary\ lindy\-allowance\-benefits|yearly\ lindy\ allowance\ benefit\ for\ volunteers|yearly\ lindy\ allowance\ benefits\ for\ volunteers|yearly\ lindy\ allowance\ benefit\ for\ dependents|yearly\ lindy\ allowance\ benefits\ for\ dependents|yearly\ lindy\ allowance\ benefit\ for\ staff|yearly\ lindy\ allowance\ benefits\ for\ staff|yearly\ lindy\ allowance\ benefit\ for\ employees|yearly\ lindy\ allowance\ benefits\ for\ employees|yearly\ lindy\-allowance\-benefit|yearly\ lindy\-allowance\-benefits|lindy\ allowance\ benefit\ for\ all\ volunteers|lindy\ allowance\ benefits\ for\ all\ volunteers|lindy\ allowance\ benefit\ for\ all\ dependents|lindy\ allowance\ benefits\ for\ all\ dependents|lindy\ allowance\ benefit\ program\ for\ volunteers|lindy\ allowance\ benefits\ program\ for\ volunteers|lindy\ allowance\ benefit\ program\ for\ dependents|lindy\ allowance\ benefits\ program\ for\ dependents|lindy\ allowance\ benefit\ plan\ for\ volunteers|lindy\ allowance\ benefits\ plan\ for\ volunteers|lindy\ allowance\ benefit\ plan\ for\ dependents|lindy\ allowance\ benefits\ plan\ for\ dependents|the\ lindy\ allowance\-benefit|free\ lindy\-allowance\-benefit|free\ lindy\-allowance\-benefits|monthly\ lindy\-allowance\-benefit|monthly\ lindy\-allowance\-benefits|our\ lindy\-allowance\-benefit|our\ lindy\-allowance\-benefits|your\ lindy\-allowance\-benefit|your\ lindy\-allowance\-benefits|with\ lindy\-allowance\-benefit|with\ lindy\-allowance\-benefits|includes\ lindy\-allowance\-benefit|includes\ lindy\-allowance\-benefits|includes\ a\ lindy\-allowance\-benefit|includes\ a\ lindy\-allowance\-benefits|includes\ the\ lindy\-allowance\-benefit|includes\ the\ lindy\-allowance\-benefits|with\ a\ lindy\-allowance\-benefit|with\ a\ lindy\-allowance\-benefits|with\ the\ lindy\-allowance\-benefit|with\ the\ lindy\-allowance\-benefits|free\ lindy\ allowance\-benefit|free\ lindy\ allowance\-benefits|monthly\ lindy\ allowance\-benefit|monthly\ lindy\ allowance\-benefits|our\ lindy\ allowance\-benefit|our\ lindy\ allowance\-benefits|lindy\-allowance\-benefit\ program|lindy\-allowance\-benefits\ program|free\ lindy\-allowance\-benefit\ program|monthly\ lindy\-allowance\-benefit\ program|lindy\-allowance\-benefit\ plan|lindy\-allowance\-benefits\ plan|free\ lindy\-allowance\-benefit\ plan|monthly\ lindy\-allowance\-benefit\ plan|lindy\-allowance\-benefit\ package|lindy\-allowance\-benefits\ package|free\ lindy\-allowance\-benefit\ package|monthly\ lindy\-allowance\-benefit\ package|\(lindy\-allowance\-benefit\)|\(lindy\-allowance\-benefits\)|\(lindy\ allowance\ benefits\)|\(lindy\-allowance\ benefit\)|\(lindy\-allowance\ benefits\)|lindy\-allowance\-benefit\.\.\.|lindy\-allowance\-benefits\.\.\.|excellent\ lindy\ allowance\ benefit|excellent\ lindy\ allowance\ benefits|excellent\ lindy\-allowance\-benefit|excellent\ lindy\-allowance\-benefits|generous\ lindy\-allowance\-benefit|generous\ lindy\-allowance\-benefits|a\ generous\ lindy\ allowance\ benefit|a\ generous\ lindy\ allowance\ benefits|a\ generous\ lindy\-allowance\-benefit|a\ generous\ lindy\-allowance\-benefits|the\ generous\ lindy\ allowance\ benefit|the\ generous\ lindy\ allowance\ benefits|the\ generous\ lindy\-allowance\-benefit|the\ generous\ lindy\-allowance\-benefits|great\ lindy\-allowance\-benefit|great\ lindy\-allowance\-benefits|fantastic\ lindy\ allowance\ benefit|fantastic\ lindy\ allowance\ benefits|fantastic\ lindy\-allowance\-benefit|fantastic\ lindy\-allowance\-benefits|amazing\ lindy\-allowance\-benefit|amazing\ lindy\-allowance\-benefits|superb\ lindy\ allowance\ benefit|superb\ lindy\ allowance\ benefits|superb\ lindy\-allowance\-benefit|superb\ lindy\-allowance\-benefits|outstanding\ lindy\-allowance\-benefit|outstanding\ lindy\-allowance\-benefits|incredible\ lindy\ allowance\ benefit|incredible\ lindy\ allowance\ benefits|incredible\ lindy\-allowance\-benefit|incredible\ lindy\-allowance\-benefits|lindy\ allowance\ benefit\ provided\ to\ staff|lindy\ allowance\ benefits\ provided\ to\ staff|lindy\ allowance\ benefit\ provided\ to\ employees|lindy\ allowance\ benefits\ provided\ to\ employees|lindy\ allowance\ benefit\ provided\ to\ all\ staff|lindy\ allowance\ benefits\ provided\ to\ all\ staff|lindy\ allowance\ benefit\ provided\ to\ all\ employees|lindy\ allowance\ benefits\ provided\ to\ all\ employees|lindy\ allowance\ benefit\ on\ offer|lindy\ allowance\ benefits\ on\ offer|lindy\ allowance\ benefit\ after\ 30\ days|lindy\ allowance\ benefits\ after\ 30\ days|lindy\ allowance\ benefit\ after\ 60\ days|lindy\ allowance\ benefits\ after\ 60\ days|lindy\ allowance\ benefit\ after\ 90\ days|lindy\ allowance\ benefits\ after\ 90\ days|lindy\ allowance\ benefit\ after\ 3\ months|lindy\ allowance\ benefits\ after\ 3\ months|lindy\ allowance\ benefit\ after\ six\ months|lindy\ allowance\ benefits\ after\ six\ months|lindy\ allowance\ benefits\ worth\ \$500|lindy\ allowance\ benefits\ worth\ \$100|lindy\ allowance\ benefit\ valued\ at\ \$500|lindy\ allowance\ benefits\ valued\ at\ \$500|lindy\ allowance\ benefit\ worth\ 500|lindy\ allowance\ benefits\ worth\ 500|lindy\ allowance\ benefit\ worth\ 500\ dollars|lindy\ allowance\ benefits\ worth\ 500\ dollars|a\ lindy\ allowance\ benefit\ on\ offer|the\ lindy\ allowance\ benefit\ on\ offer|lindy﻿allowance﻿benefit|lindy﻿allowance﻿benefits|lindy\ allowance﻿benefit|lindy\ allowance﻿benefits|lindy﻿allowance\ benefit|plus\ a\ lindy\ allowance\ benefit|plus\ a\ lindy\ allowance\ benefits|plus\ a\ lindy\-allowance\-benefit|plus\ a\ lindy\-allowance\-benefits|also\ a\ lindy\ allowance\ benefit|also\ a\ lindy\ allowance\ benefits|also\ a\ lindy\-allowance\-benefit|also\ a\ lindy\-allowance\-benefits|plus\ the\ lindy\ allowance\ benefit|plus\ the\ lindy\ allowance\ benefits|plus\ the\ lindy\-allowance\-benefit|plus\ the\ lindy\-allowance\-benefits|also\ the\ lindy\ allowance\ benefit|also\ the\ lindy\ allowance\ benefits|also\ the\ lindy\-allowance\-benefit|also\ the\ lindy\-allowance\-benefits|plus\ lindy\-allowance\-benefit|plus\ lindy\-allowance\-benefits|also\ lindy\-allowance\-benefit|also\ lindy\-allowance\-benefits|lindy\ allowance\ benefit\ worth\ up\ to\ \$500|lindy\ allowance\ benefits\ worth\ up\ to\ \$500|lindy\ allowance\ benefit\ worth\ up\ to\ \$100|lindy\ allowance\ benefits\ worth\ up\ to\ \$100|lindy\ allowance\ benefit\ worth\ up\ to\ \$250|lindy\ allowance\ benefits\ worth\ up\ to\ \$250|lindy\ allowance\ benefit\ worth\ up\ to\ \$1000|lindy\ allowance\ benefits\ worth\ up\ to\ \$1000|lindy\ allowance\ benefit\ worth\ up\ to\ 500\ dollars|lindy\ allowance\ benefits\ worth\ up\ to\ 500\ dollars|lindy\ allowance\ benefit\ on\ offer\ now|lindy\ allowance\ benefits\ on\ offer\ now|lindy\ allowance\ benefit\ after\ three\ months|lindy\ allowance\ benefits\ after\ three\ months|lindy\ allowance\ benefit\ after\ 6\ months|lindy\ allowance\ benefits\ after\ 6\ months|lindy\ allowance\ benefit\ after\ one\ year|lindy\ allowance\ benefits\ after\ one\ year|lindy\ allowance\ benefit\ after\ 1\ year|lindy\ allowance\ benefits\ after\ 1\ year|lindy\ allowance\ benefit\ after\ 12\ months|lindy\ allowance\ benefits\ after\ 12\ months|lindy\ allowance\ benefit\ from\ day\ 1|lindy\ allowance\ benefits\ from\ day\ 1|lindy\ allowance\ benefit\ starting\ day\ one|lindy\ allowance\ benefits\ starting\ day\ one|lindy\ allowance\ benefit\ after\ 90\ days\ of\ employment|lindy\ allowance\ benefits\ after\ 90\ days\ of\ employment|lindy\ allowance\ benefit\ provided\ to\ all\ team\ members|lindy\ allowance\ benefits\ provided\ to\ all\ team\ members|lindy\ allowance\ benefits\ for\ all\ team\ members|a\ lindy\ allowance\ benefit\ worth\ \$500|the\ lindy\ allowance\ benefit\ worth\ \$500|a\ lindy\ allowance\ benefits\ on\ offer|the\ lindy\ allowance\ benefits\ on\ offer|a\ lindy\ allowance\ benefit\ on\ offer\ now|the\ lindy\ allowance\ benefit\ on\ offer\ now|plus\ a\ lindy\ allowance\ benefit\ program|also\ a\ lindy\ allowance\ benefit\ program|lindy\ allowance\ benefit\ program\ on\ offer|lindy\ allowance\ benefits\ program\ on\ offer|lindy\ allowance\ benefit\ perk\ on\ offer|lindy\ allowance\ benefits\ perk\ on\ offer|lindy\ allowance\ benefit\ etc|lindy\ allowance\ benefits\ etc|lindy\ allowance\ benefit\ etc\.|lindy\ allowance\ benefits\ etc\.|lindy\ allowance\ benefit\ provided!|lindy\ allowance\ benefits\ provided!|lindy\ allowance\ benefit\ as\ standard|lindy\ allowance\ benefits\ as\ standard|lindy\ allowance\ benefit\ included\ now|lindy\ allowance\ benefits\ included\ now|lindy\ allowance\ benefit\ included\ daily|lindy\ allowance\ benefits\ included\ daily|lindy\ allowance\ benefit\ included\ weekly|lindy\ allowance\ benefits\ included\ weekly|lindy\ allowance\ benefit\ included\ monthly|lindy\ allowance\ benefits\ included\ monthly|lindy\ allowance\ benefit\ included\ today|lindy\ allowance\ benefits\ included\ today|lindy\ allowance\ benefit\ provided\ now|lindy\ allowance\ benefits\ provided\ now|lindy\ allowance\ benefit\ provided\ daily|lindy\ allowance\ benefits\ provided\ daily|lindy\ allowance\ benefit\ provided\ today|lindy\ allowance\ benefits\ provided\ today|a\ lindy\ allowance\ benefit!|a\ lindy\ allowance\ benefits!|the\ lindy\ allowance\ benefit!|a\ lindy\ allowance\ benefit\ included\ now|the\ lindy\ allowance\ benefit\ included\ now|a\ lindy\ allowance\ benefit\ etc|the\ lindy\ allowance\ benefit\ etc|lindy\-allowance\-benefit\ etc|lindy\-allowance\-benefits\ etc|lindy\-allowance\-benefit\ included\ now|lindy\-allowance\-benefits\ included\ now|lindy\ allowance\ benefit\ upon\ hire|lindy\ allowance\ benefits\ upon\ hire|lindy\ allowance\ benefit\ on\ hire|lindy\ allowance\ benefits\ on\ hire|lindy\ allowance\ benefit\ at\ hire|lindy\ allowance\ benefits\ at\ hire|lindy\ allowance\ benefit\ upon\ hiring|lindy\ allowance\ benefits\ upon\ hiring|lindy\ allowance\ benefit\ when\ hired|lindy\ allowance\ benefits\ when\ hired|lindy\ allowance\ benefit\ after\ hiring|lindy\ allowance\ benefits\ after\ hiring|lindy\ allowance\ benefit\ upon\ starting|lindy\ allowance\ benefits\ upon\ starting|lindy\ allowance\ benefit\ on\ starting|lindy\ allowance\ benefits\ on\ starting|lindy\ allowance\ benefit\ upon\ joining\ us|lindy\ allowance\ benefits\ upon\ joining\ us|lindy\ allowance\ benefit\ upon\ employment|lindy\ allowance\ benefits\ upon\ employment|lindy\ allowance\ benefit\ on\ employment|lindy\ allowance\ benefits\ on\ employment|lindy\ allowance\ benefit\ from\ hire|lindy\ allowance\ benefits\ from\ hire|lindy\ allowance\ benefit\ upon\ onboarding|lindy\ allowance\ benefits\ upon\ onboarding|lindy\ allowance\ benefit\ after\ onboarding|lindy\ allowance\ benefits\ after\ onboarding|lindy\ allowance\ benefit\ upon\ acceptance|lindy\ allowance\ benefits\ upon\ acceptance|lindy\ allowance\ benefit\ on\ acceptance|lindy\ allowance\ benefits\ on\ acceptance|a\ lindy\ allowance\ benefit\ upon\ hire|the\ lindy\ allowance\ benefit\ upon\ hire|lindy\-allowance\-benefit\ upon\ hire|lindy\-allowance\-benefits\ upon\ hire|lindy\ allowance\ benefit\ effective\ immediately|lindy\ allowance\ benefits\ effective\ immediately|lindy\ allowance\ benefit\ effective\ on\ hire|lindy\ allowance\ benefits\ effective\ on\ hire|lindy\ allowance\ benefit\ effective\ upon\ hire|lindy\ allowance\ benefits\ effective\ upon\ hire|lindy\ allowance\ benefit\ starting\ immediately|lindy\ allowance\ benefits\ starting\ immediately|lindy\ allowance\ benefit\ available\ immediately|lindy\ allowance\ benefits\ available\ immediately|lindy\ allowance\ benefit\ from\ the\ start|lindy\ allowance\ benefits\ from\ the\ start|lindy\ allowance\ benefit\ right\ away|lindy\ allowance\ benefits\ right\ away|lindy\ allowance\ benefit\ on\ day\ one|lindy\ allowance\ benefits\ on\ day\ one|lindy\ allowance\ benefit\ from\ your\ first\ day|lindy\ allowance\ benefits\ from\ your\ first\ day|lindy\ allowance\ benefit\ on\ your\ first\ day|lindy\ allowance\ benefits\ on\ your\ first\ day|lindy\ allowance\ benefit\ from\ your\ start\ date|lindy\ allowance\ benefits\ from\ your\ start\ date|lindy\ allowance\ benefit\ on\ your\ start\ date|lindy\ allowance\ benefits\ on\ your\ start\ date|lindy\ allowance\ benefit\ upon\ your\ start\ date|lindy\ allowance\ benefits\ upon\ your\ start\ date|lindy\ allowance\ benefit\ effective\ day\ one|lindy\ allowance\ benefits\ effective\ day\ one|lindy\ allowance\ benefit\ starting\ day\ 1|lindy\ allowance\ benefits\ starting\ day\ 1|lindy\ allowance\ benefit\ from\ the\ first\ day|lindy\ allowance\ benefits\ from\ the\ first\ day|a\ lindy\ allowance\ benefit\ effective\ immediately|the\ lindy\ allowance\ benefit\ effective\ immediately|lindy\-allowance\-benefit\ effective\ immediately|lindy\-allowance\-benefits\ effective\ immediately|lindy\ allowance\ benefit\ on\ request|lindy\ allowance\ benefits\ on\ request|lindy\ allowance\ benefit\ upon\ request|lindy\ allowance\ benefits\ upon\ request|lindy\ allowance\ benefit\ by\ request|lindy\ allowance\ benefits\ by\ request|lindy\ allowance\ benefit\ available\ on\ request|lindy\ allowance\ benefits\ available\ on\ request|lindy\ allowance\ benefit\ available\ upon\ request|lindy\ allowance\ benefits\ available\ upon\ request|lindy\ allowance\ benefit\ on\ demand|lindy\ allowance\ benefits\ on\ demand|lindy\ allowance\ benefit\ upon\ demand|lindy\ allowance\ benefits\ upon\ demand|lindy\ allowance\ benefit\ by\ demand|lindy\ allowance\ benefits\ by\ demand|lindy\ allowance\ benefit\ available\ on\ demand|lindy\ allowance\ benefits\ available\ on\ demand|lindy\ allowance\ benefit\ when\ requested|lindy\ allowance\ benefits\ when\ requested|lindy\ allowance\ benefit\ if\ requested|lindy\ allowance\ benefits\ if\ requested|lindy\ allowance\ benefit\ as\ requested|lindy\ allowance\ benefits\ as\ requested|lindy\ allowance\ benefit\ on\ application|lindy\ allowance\ benefits\ on\ application|lindy\ allowance\ benefit\ upon\ application|lindy\ allowance\ benefits\ upon\ application|lindy\ allowance\ benefit\ by\ application|lindy\ allowance\ benefits\ by\ application|lindy\ allowance\ benefit\ when\ you\ apply|lindy\ allowance\ benefits\ when\ you\ apply|a\ lindy\ allowance\ benefit\ on\ request|the\ lindy\ allowance\ benefit\ on\ request|lindy\-allowance\-benefit\ on\ request|lindy\-allowance\-benefits\ on\ request|lindy\ allowance\ benefit\ tax\-free|lindy\ allowance\ benefits\ tax\-free|lindy\ allowance\ benefit\ tax\ free|lindy\ allowance\ benefits\ tax\ free|lindy\ allowance\ benefit\ pre\-tax|lindy\ allowance\ benefits\ pre\-tax|lindy\ allowance\ benefit\ post\-tax|lindy\ allowance\ benefits\ post\-tax|lindy\ allowance\ benefit\ after\ tax|lindy\ allowance\ benefits\ after\ tax|lindy\ allowance\ benefit\ before\ tax|lindy\ allowance\ benefits\ before\ tax|lindy\ allowance\ benefit\ tax\ exempt|lindy\ allowance\ benefits\ tax\ exempt|lindy\ allowance\ benefit\ tax\-exempt|lindy\ allowance\ benefits\ tax\-exempt|lindy\ allowance\ benefit\ grossed\ up|lindy\ allowance\ benefits\ grossed\ up|lindy\ allowance\ benefit\ net\ of\ tax|lindy\ allowance\ benefits\ net\ of\ tax|lindy\ allowance\ benefit\ tax\ advantaged|lindy\ allowance\ benefits\ tax\ advantaged|lindy\ allowance\ benefit\ tax\-advantaged|lindy\ allowance\ benefits\ tax\-advantaged|lindy\ allowance\ benefit\ with\ tax\ relief|lindy\ allowance\ benefits\ with\ tax\ relief|lindy\ allowance\ benefit\ including\ tax\ relief|lindy\ allowance\ benefits\ including\ tax\ relief|lindy\ allowance\ benefit\ tax\ deductible|lindy\ allowance\ benefits\ tax\ deductible|lindy\ allowance\ benefit\ tax\-deductible|lindy\ allowance\ benefits\ tax\-deductible|a\ lindy\ allowance\ benefit\ tax\-free|the\ lindy\ allowance\ benefit\ tax\-free|lindy\-allowance\-benefit\ tax\-free|lindy\-allowance\-benefits\ tax\-free|lindy\ allowance\ benefit\ paid\ in\ cash|lindy\ allowance\ benefits\ paid\ in\ cash|lindy\ allowance\ benefit\ paid\ by\ card|lindy\ allowance\ benefits\ paid\ by\ card|lindy\ allowance\ benefit\ paid\ via\ payroll|lindy\ allowance\ benefits\ paid\ via\ payroll|lindy\ allowance\ benefit\ in\ cash|lindy\ allowance\ benefits\ in\ cash|lindy\ allowance\ benefit\ by\ cheque|lindy\ allowance\ benefits\ by\ cheque|lindy\ allowance\ benefit\ by\ check|lindy\ allowance\ benefits\ by\ check|lindy\ allowance\ benefit\ via\ bank\ transfer|lindy\ allowance\ benefits\ via\ bank\ transfer|lindy\ allowance\ benefit\ by\ bank\ transfer|lindy\ allowance\ benefits\ by\ bank\ transfer|lindy\ allowance\ benefit\ direct\ deposit|lindy\ allowance\ benefits\ direct\ deposit|lindy\ allowance\ benefit\ in\ advance|lindy\ allowance\ benefits\ in\ advance|lindy\ allowance\ benefit\ in\ arrears|lindy\ allowance\ benefits\ in\ arrears|lindy\ allowance\ benefit\ upfront|lindy\ allowance\ benefits\ upfront|lindy\ allowance\ benefit\ on\ payday|lindy\ allowance\ benefits\ on\ payday|lindy\ allowance\ benefit\ paid\ monthly|lindy\ allowance\ benefits\ paid\ monthly|lindy\ allowance\ benefit\ paid\ weekly|lindy\ allowance\ benefits\ paid\ weekly|lindy\ allowance\ benefit\ paid\ annually|lindy\ allowance\ benefits\ paid\ annually|a\ lindy\ allowance\ benefit\ paid\ in\ cash|the\ lindy\ allowance\ benefit\ paid\ in\ cash|lindy\-allowance\-benefit\ paid\ in\ cash|lindy\-allowance\-benefits\ paid\ in\ cash)[.!)]?$/.test(x));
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
