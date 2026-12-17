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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m)).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:fandango\ pass\ benefit|fandango\ pass\ benefit\ program|fandango\ pass\ provided\ benefit|fandango\ pass\ allowance\ benefit|fandango\ pass\ stipend\ benefit|fandango\ pass\ coverage\ benefit|fandango\ pass\ perk\ benefit\ program|fandango\ pass\ access\ benefit\ program|fandango\ pass\ benefit\ provided|employee\ fandango\ pass\ benefit|fandango\ pass\ benefit\ program\ provided|fandango\ pass\ benefits|fandango\ pass\ benefit\ included|fandango\ pass\ benefit\ package|includes\ fandango\ pass\ benefit|free\ fandango\ pass\ benefit|fandango\ pass\ benefit\-program|fandango\-pass\ benefit\-program|fandango\ pass\ benefit\ plan|fandango\ pass\ benefit\ offered|fandango\ pass\ benefits\ program|fandango\ pass\-benefit|fandango\-pass\ benefit|fandango\-pass\-benefit|fandango\ pass\-benefit\ program|fandango\ pass\ benefits\ package|employee\ fandango\ pass\ benefits|fandango\ pass\ benefits\ included|fandango\-pass\ benefits|fandango\ pass\ benefits\ plan|fandango\ pass\ benefits\ offered|includes\ fandango\ pass\ benefits|free\ fandango\ pass\ benefits|a\ fandango\ pass\ benefit|the\ fandango\ pass\ benefit|\(fandango\ pass\ benefit\)|fandango\ pass\ benefit\?|fandango\ pass\ benefit:|fandango\ pass\ benefits\ program\ provided|fandango–pass\ benefit|a\ fandango\ pass\ benefits|the\ fandango\ pass\ benefits|free\ fandango\ pass\ benefits\ program|includes\ fandango\ pass\ benefit\ program|free\ fandango\ pass\ benefit\ program|fandango\ pass\ benefit\ available|fandango\ pass\ benefits\ available|employee\ fandango\ pass\ benefits\ program|our\ fandango\ pass\ benefit|with\ fandango\ pass\ benefit|fandango\ pass–benefit|fandango\ pass\ benefit\ for\ employees|fandango\ pass\ benefits\ for\ employees|fandango\ pass\ benefit\ for\ all\ employees|fandango\ pass\ benefits\ for\ all\ employees|fandango\ pass\ benefit\ for\ staff|fandango\ pass\ benefits\ for\ staff|fandango\ pass\ benefit\ for\ all\ staff|fandango\ pass\ benefits\ for\ all\ staff|fandango—pass\ benefit|fandango\ pass—benefit|fandango—pass\ benefits|fandango\ pass—benefits|fandango–pass\ benefits|fandango\ pass–benefits|fandango\ pass\-benefits|fandango\-pass\-benefits|fandango\ pass\-benefits\ program|fandango\-pass\ benefits\ program|fandango\-pass\ benefit\ program|fandango\-pass\ benefit\ plan|fandango\-pass\ benefits\ plan|fandango\ pass\ benefit\ programs|fandango\ pass\ benefits\ programs|fandango\ pass\ benefits\-program|fandango–pass\ benefit\ program|fandango—pass\ benefit\ program|a\ fandango\ pass\ benefit\ program|the\ fandango\ pass\ benefit\ program|a\ fandango\ pass\ benefits\ program|fandango–pass–benefit|fandango–pass–benefits|fandango—pass—benefit|fandango\ pass\ benefit\ for\ team|fandango\ pass\ benefits\ for\ team|fandango\ pass\ benefit\ for\ the\ team|fandango\ pass\ benefits\ for\ the\ team|including\ fandango\ pass\ benefit|including\ fandango\ pass\ benefits|includes\ a\ fandango\ pass\ benefit|includes\ the\ fandango\ pass\ benefit|including\ a\ fandango\ pass\ benefit|including\ the\ fandango\ pass\ benefit|your\ fandango\ pass\ benefit|fandango\ pass\ benefit\ packages|fandango\ pass\ benefit\ plans|fandango\ pass\ benefits\ packages|fandango\ pass\ benefits\ plans|fandango\ pass\ benefit\ for\ everyone|fandango\ pass\ benefits\ for\ everyone|fandango\ pass\ benefit\ for\ members|fandango\ pass\ benefit\ for\ workers|fandango—pass—benefits|fandango\ pass\ benefit\ for\ team\ members|fandango\ pass\ benefits\ for\ team\ members|fandango\ pass\ benefit\ for\ colleagues|fandango\ pass\ benefits\ for\ colleagues|fandango\ pass\ benefit\ for\ teammates|fandango\ pass\ benefits\ for\ teammates|fandango\ pass\ benefits\ for\ workers|fandango\ pass\ benefit\ for\ all\ workers|fandango\ pass\ benefit\ for\ personnel|fandango\ pass\ benefits\ for\ personnel|fandango\ pass\ benefits\ for\ all\ workers|fandango\ pass\ benefit\ for\ all\ colleagues|fandango\ pass\ benefit\ for\ all\ teammates|fandango\ pass\ benefits\ for\ all\ teammates|fandango\ pass\ benefit\ for\ all\ personnel|fandango\ pass\ benefits\ for\ all\ personnel|fandango\ pass\ benefits\ for\ all\ members|fandango\ pass\ benefit\ for\ all\ members|fandango\ pass\ benefit\ program\ for\ employees|fandango\ pass\ benefits\ program\ for\ employees|fandango\ pass\ benefit\ plan\ for\ staff|fandango\ pass\ benefits\ plan\ for\ staff|fandango\ pass\ benefit\ program\ for\ staff|fandango\ pass\ benefit\ plan\ for\ employees|fandango\ pass\ benefits\ program\ for\ staff|fandango\ pass\ benefits\ plan\ for\ employees|fandango\ pass\ benefit\ for\ our\ staff|fandango\ pass\ benefits\ for\ our\ staff|fandango\ pass\ benefit\ for\ our\ team|fandango\ pass\ benefits\ for\ our\ team|fandango\ pass\ benefit\ for\ our\ employees|employee\ fandango\ pass\ benefit\ program|employee\ fandango\ pass\ benefit\ plan|employees\ fandango\ pass\ benefit\ program|staff\ fandango\ pass\ benefit\ program|monthly\ fandango\ pass\ benefit|monthly\ fandango\ pass\ benefits|monthly\ fandango\ pass\ benefit\ program|monthly\ fandango\ pass\ benefits\ program|monthly\ fandango\ pass\ benefit\ plan|monthly\ fandango\ pass\ benefits\ plan|free\ fandango\ pass\ benefit\ plan|free\ fandango\ pass\ benefits\ plan|fandango\ pass\ benefit\ plan\ provided|fandango\ pass\ benefits\ plan\ provided|fandango\ pass\ benefit\ package\ provided|our\ fandango\ pass\ benefits|fandango\-pass\ benefit\ for\ staff|fandango\-pass\ benefits\ for\ staff|fandango\-pass\ benefit\ for\ employees|fandango\-pass\ benefit\ for\ team|fandango\-pass\ benefit\ for\ all\ employees|fandango\-pass\ benefit\ for\ all\ staff|fandango\ pass\ benefit\ for\ contractors|fandango\ pass\ benefits\ for\ contractors|fandango\ pass\ benefit\ scheme|fandango\ pass\ benefits\ scheme|a\ fandango\-pass\-benefit|a\ fandango\-pass\ benefit|a\ fandango\ pass\-benefit|the\ fandango\-pass\-benefit|the\ fandango\-pass\ benefits|the\ fandango\ pass\-benefits|the\ fandango\-pass\-benefits|fandango\-pass\ benefits\ programs|fandango\-pass\-benefits\ programs|fandango\ pass\-benefits\ programs|annual\ fandango\ pass\ benefit|annual\ fandango\ pass\ benefits|annual\ fandango\ pass\ benefit\ program|annual\ fandango\ pass\ benefit\ plan|fandango\ pass\ benefit\ for\ interns|fandango\ pass\ benefits\ for\ interns|fandango\ pass\ benefit\ program\ for\ interns|generous\ fandango\ pass\ benefit|generous\ fandango\ pass\ benefits|fandango\ pass\ benefit\ for\ you|fandango\ pass\ benefits\ for\ you|with\ a\ fandango\ pass\ benefit|with\ a\ fandango\ pass\ benefits|fandango\ pass\ benefit\ program\ for\ team|fandango\ pass\ benefits\ program\ for\ team|fandango\ pass\ benefit\ plan\ for\ team|fandango\ pass\ benefits\ plan\ for\ team|fandango\ pass\ benefit\ program\ for\ the\ team|fandango\ pass\ benefit\ plan\ for\ the\ team|fandango\ pass\ benefit\ program\ for\ our\ team|fandango\ pass\ benefit\ plan\ for\ our\ team|fandango\ pass\ benefit\ package\ for\ team|fandango\ pass\ benefits\ package\ for\ team|fandango\ pass\ benefit\ programs\ for\ team|fandango\ pass\ benefit\ plans\ for\ team|fandango\ pass\ benefit\ for\ new\ hires|fandango\ pass\ benefits\ for\ new\ hires|fandango\ pass\ benefit\ program\ for\ new\ hires|quarterly\ fandango\ pass\ benefit|quarterly\ fandango\ pass\ benefits|quarterly\ fandango\ pass\ benefit\ program|quarterly\ fandango\ pass\ benefit\ plan|fandango\ passs\ benefit|fandango\ passs\ benefits|fandango\ pass\ benefit\ monthly|fandango\ pass\ benefits\ monthly|wellness\ fandango\ pass\ benefit|fandango\ pass\ benefit\.\.\.|fandango\ pass\ benefit\ program\ for\ all\ employees|fandango\ pass\ benefit\ plan\ for\ all\ staff|fandango\ pass\ benefit\ package\ for\ employees|fandango\ pass\ benefit\ program\ for\ contractors|fandango\ pass\ benefit\ scheme\ for\ employees|fandango\ pass\ benefit\ for\ all\ team\ members|fandango\ pass\ benefit\ available\ for\ employees|fandango\ pass\ benefit\ included\ for\ staff|fandango\ pass\ benefit\ stipend|fandango\ pass\ benefit\ of\ \$100|fandango\ pass\ benefits\ program\ for\ all\ employees|fandango\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ fandango\ pass\ benefit|free\ monthly\ fandango\ pass\ benefits|monthly\ free\ fandango\ pass\ benefit|free\ weekly\ fandango\ pass\ benefit|free\ annual\ fandango\ pass\ benefit|free\ quarterly\ fandango\ pass\ benefit|weekly\ fandango\ pass\ benefit|weekly\ fandango\ pass\ benefits|daily\ fandango\ pass\ benefit|daily\ fandango\ pass\ benefits|generous\ fandango\ pass\ benefit\ program|generous\ fandango\ pass\ benefits\ program|generous\ fandango\ pass\ benefit\ plan|generous\ fandango\ pass\ benefit\ package|monthly\ fandango\ pass\ benefit\ package|monthly\ fandango\ pass\ benefits\ package|annual\ fandango\ pass\ benefit\ package|quarterly\ fandango\ pass\ benefit\ package|weekly\ fandango\ pass\ benefit\ package|monthly\ fandango\ pass\ stipend\ benefit|fandango\ pass\ benefit\ entitlement|fandango\ pass\ benefits\ entitlement|fandango\ pass\ benefit\ offer|fandango\ pass\ benefits\ offer|fandango\ pass\ benefit\ perk|fandango\ pass\ benefits\ perk|fandango\ pass\ benefit\ available\ for\ staff|fandango\ pass\ benefit\ \(included\)|fandango\ pass\ benefits\ \(included\)|free\ fandango\ pass\ benefit\ for\ staff|free\ fandango\ pass\ benefits\ for\ staff|free\ fandango\ pass\ benefit\ for\ employees|free\ fandango\ pass\ benefits\ for\ employees|free\ fandango\ pass\ benefit\ for\ team|free\ fandango\ pass\ benefit\ for\ all\ staff|free\ fandango\ pass\ benefit\ for\ our\ staff|free\ fandango\ pass\ benefit\ for\ our\ team|our\ fandango\ pass\ benefit\ program|our\ fandango\ pass\ benefits\ program|our\ fandango\ pass\ benefit\ plan|our\ fandango\ pass\ benefits\ plan|our\ fandango\ pass\ benefit\ package|our\ fandango\ pass\ benefits\ package|your\ fandango\ pass\ benefit\ program|your\ fandango\ pass\ benefit\ plan|fandango\ pass\ benefit\ for\ remote\ staff|fandango\ pass\ benefits\ for\ remote\ staff|fandango\ pass\ benefit\ for\ remote\ employees|fandango\ pass\ benefits\ for\ remote\ employees|fandango\ pass\ benefit\ for\ remote\ team|fandango\ pass\ benefit\ for\ remote\ workers|fandango\ pass\ benefit\ for\ remote\ team\ members|remote\ fandango\ pass\ benefit|remote\ fandango\ pass\ benefits|remote\ fandango\ pass\ benefit\ program|fandango\ pass\ benefit\ for\ hybrid\ staff|fandango\ pass\ benefit\ for\ hybrid\ employees|hybrid\ fandango\ pass\ benefit|fandango\ pass\ benefit\ for\ on\-site\ staff|staff\ fandango\ pass\ benefit|staff\ fandango\ pass\ benefits|fandango\ pass\ benefit\ schemes|fandango\ pass\ benefits\ schemes|fandango\ pass\ benefit\ of\ \$50|fandango\ pass\ benefits\ of\ \$50|fandango\ pass\ benefit\ of\ \$25|fandango\ pass\ benefit\ of\ \$200|monthly\ free\ fandango\ pass\ benefits|free\ monthly\ fandango\ pass\ benefit\ program|with\ fandango\ pass\ benefits|with\ the\ fandango\ pass\ benefit|with\ the\ fandango\ pass\ benefits|our\ fandango\ pass\ benefit\ for\ staff|our\ fandango\ pass\ benefits\ for\ staff|our\ fandango\ pass\ benefit\ for\ employees|our\ fandango\ pass\ benefit\ for\ team|your\ fandango\ pass\ benefit\ for\ staff|fandango\ pass\ benefits\ provided|fandango\ pass\ benefit\ provided\ for\ staff|weekly\ fandango\ pass\ benefit\ program|weekly\ fandango\ pass\ benefits\ program|weekly\ fandango\ pass\ benefit\ plan|daily\ fandango\ pass\ benefit\ program|fandango\ pass\ benefit\ for\ part\-timers|fandango\ pass\ benefits\ for\ part\-timers|fandango\ pass\ benefit\ for\ part\-time\ staff|fandango\ pass\ benefit\ for\ full\-time\ staff|complimentary\ fandango\ pass\ benefit|complimentary\ fandango\ pass\ benefits|fandango\ pass\ benefit\ for\ vendors|fandango\ pass\ benefits\ for\ vendors|fandango\ pass\ benefit\ onsite|fandango\ pass\ benefits\ onsite|fandango\ pass\ benefit\ on\-site|fandango\ pass\ benefit\ for\ seasonal\ staff|fandango\ pass\ benefits\ for\ seasonal\ staff|fandango\ pass\ benefit\ for\ temporary\ staff|fandango\ pass\ benefits\ for\ temporary\ staff|fandango\ pass\ benefit\ for\ contract\ staff|fandango\ pass\ benefits\ for\ contract\ staff|fandango\ pass\ benefits\ for\ on\-site\ staff|fandango\ pass\ benefits\ for\ on\-site\ employees|fandango\ pass\ benefits\ for\ hybrid\ staff|fandango\ pass\ benefits\ for\ hybrid\ employees|fandango\ pass\ benefit\ for\ hybrid\ team|fandango\ pass\ benefits\ for\ hybrid\ team|fandango\ pass\ benefits\ for\ remote\ workers|fandango\ pass\ benefit\ for\ on\-site\ team|fandango\ pass\ benefits\ for\ on\-site\ team|fandango\ pass\ benefit\ for\ on\-site\ workers|fandango\ pass\ benefits\ for\ on\-site\ workers|fandango\ pass\ benefit\ included\ for\ everyone|fandango\ pass\ benefits\ included\ for\ everyone|fandango\ pass\ benefit\ \(free\)|fandango\ pass\ benefits\ \(free\)|fandango\ pass\ benefit\ for\ seasonal\ employees|fandango\ pass\ benefit\ for\ temporary\ employees|seasonal\ fandango\ pass\ benefit|temporary\ fandango\ pass\ benefit|fandango\ pass\ benefit\ for\ seasonal\ workers|fandango\ pass\ benefits\ for\ seasonal\ workers|fandango\ pass\ benefit\ for\ contract\ workers|fandango\ pass\ benefits\ for\ contract\ workers|fandango\ pass\ benefit\ for\ hybrid\ workers|fandango\ pass\ benefits\ for\ hybrid\ workers|fandango\ pass\ benefit\ options|fandango\ pass\ benefits\ options|fandango\ pass\ benefit\ option|fandango\ pass\ benefit\ for\ volunteers|fandango\ pass\ benefits\ for\ volunteers|fandango\ pass\ benefits\?|fandango\ pass\ benefits:|fandango\ pass\ benefits\.|fandango\ pass\ benefits!|fandango\ pass\ benefits\)|fandango\ pass\ benefit\ included\ for\ all|employees\ fandango\ pass\ benefit|employees\ fandango\ pass\ benefits|a\ fandango\ pass\ benefit\ for\ employees|a\ fandango\ pass\ benefit\ for\ staff|the\ fandango\ pass\ benefit\ for\ employees|the\ fandango\ pass\ benefit\ for\ staff|fandango\ pass\ benefit\ for\ the\ whole\ team|fandango\ pass\ benefits\ for\ the\ whole\ team|fandango\ pass\ benefit\ for\ everybody|fandango\ pass\ benefits\ for\ everybody|paid\ fandango\ pass\ benefit|paid\ fandango\ pass\ benefits|fandango\ pass\ benefit\ reimbursement|fandango\ pass\ benefits\ reimbursement|fandango\ pass\ benefit\ for\ new\ staff|fandango\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ fandango\ pass\ benefit|includes\ generous\ fandango\ pass\ benefit|fandango\ pass\ benefit\ for\ new\ employees|fandango\ pass\ benefits\ for\ new\ employees|fandango\ pass\ benefit\ for\ all|fandango\ pass\ benefits\ for\ all|fandango\ pass\ benefit\ for\ the\ staff|fandango\ pass\ benefits\ for\ the\ staff|fandango\ pass\ benefit\ for\ the\ employees|fandango\ pass\ benefits\ for\ the\ employees|fandango\ pass\ benefit\ for\ people|fandango\ pass\ benefits\ for\ people|fandango\ pass\ benefit\ for\ the\ office|fandango\ pass\ benefits\ for\ the\ office|offers\ fandango\ pass\ benefit|offers\ fandango\ pass\ benefits|fandango\ pass\ benefit\ at\ no\ cost|fandango\ pass\ benefits\ at\ no\ cost|fandango\ pass\ benefit\ annually|fandango\ pass\ benefits\ annually|fandango\ pass\ benefit\ yearly|fandango\ pass\ benefits\ yearly|fandango\ pass\ benefit\ for\ staff\ members|fandango\ pass\ benefits\ for\ staff\ members|fandango\ pass\ benefit\ of\ \$75|fandango\ pass\ benefit\ of\ \$150|fandango\ pass\ benefit\ of\ \$1000|yearly\ fandango\ pass\ benefit|yearly\ fandango\ pass\ benefits|we\ offer\ a\ fandango\ pass\ benefit|we\ offer\ fandango\ pass\ benefit|fandango\ pass\ benefit\ applies|fandango\ pass\ benefits\ apply|fandango\ pass\ benefit\ eligibility|fandango\ pass\ benefits\ eligibility|fandango\ pass\ benefit\ for\ freelancers|fandango\ pass\ benefits\ for\ freelancers|fandango\ pass\ benefit\ for\ gig\ workers|fandango\ pass\ benefit\ for\ shift\ workers|fandango\ pass\ benefit\ for\ night\ staff|fandango\ pass\ benefit\ for\ weekend\ staff|fandango\ pass\ benefit\ for\ hourly\ staff|fandango\ pass\ benefit\ for\ managers|fandango\ pass\ benefit\ for\ directors|fandango\ pass\ benefit\ for\ drivers|fandango\ pass\ benefit\ for\ nurses|fandango\ pass\ benefit\ for\ trainees|fandango\ pass\ benefit\ for\ part\-time\ workers|fandango\ pass\ benefits\ for\ part\-time\ workers|fandango\ pass\ benefit\ for\ full\-time\ workers|fandango\ pass\ benefits\ for\ full\-time\ workers|fandango\ pass\ benefit\ for\ our\ contractors|fandango\ pass\ benefits\ for\ our\ contractors|fandango\ pass\ benefit\ of\ \$250|fandango\ pass\ benefit\ of\ \$300|fandango\ pass\ benefit\ worth\ \$100|fandango\ pass\ benefit\ worth\ \$500|fandango\ pass\ benefit\ up\ to\ \$100|fandango\ pass\ benefits\ up\ to\ \$100|fandango\ pass\ benefit\ \(monthly\)|fandango\ pass\ benefits\ \(monthly\)|fandango\ pass\ benefit\ \(remote\)|fandango\ pass\ benefit\ \(for\ employees\)|fandango\ pass\ benefit\ subsidy|fandango\ pass\ benefit\ discount|fandango\ pass\ benefit\ voucher|subsidized\ fandango\ pass\ benefit|subsidized\ fandango\ pass\ benefits|company\ fandango\ pass\ benefit|company\ fandango\ pass\ benefits|fandango\ pass\ benefit\ –\ program|fandango\ pass\ benefit\ –\ included|fandango\ pass\ benefit!!|fandango\ pass\ benefits!!|fandango\ pass\ benefit!\?|fandango\ pass\ benefit\ for\ students|fandango\ pass\ benefits\ for\ students|fandango\ pass\ benefit\ for\ learners|fandango\ pass\ benefits\ for\ learners|fandango\ pass\ benefit\ for\ pupils|fandango\ pass\ benefit\ for\ teachers|fandango\ pass\ benefit\ for\ parents|fandango\ pass\ benefit\ for\ graduates|fandango\ pass\ benefit\ for\ alumni|fandango\ pass\ benefit\ for\ a\ student|student\ fandango\ pass\ benefit|student\ fandango\ pass\ benefits|fandango\ pass\ benefit\ credit|fandango\ pass\ benefits\ credit|fandango\ pass\ benefit\ credits|fandango\ pass\ benefit\ worth\ \$250|fandango\ pass\ benefits\ worth\ \$250|fandango\ pass\ benefit\ worth\ \$50|fandango\ pass\ benefit\ worth\ \$200|fandango\ pass\ benefit\ worth\ \$75|fandango\ pass\ benefit\ worth\ \$150|fandango\ pass\ benefit\ of\ \$500|fandango\ pass\ benefits\ of\ \$500|fandango\ pass\ benefit\ up\ to\ \$250|fandango\ pass\ benefits\ up\ to\ \$250|fandango\ pass\ benefit\ allowance|fandango\ pass\ benefits\ allowance|fandango\ pass\ benefit\ cashback|fandango\ pass\ benefit\ rebate|fandango\ pass\ benefit\ refund|fandango\ pass\ benefit\-programs|fandango\ pass\ benefits\-programs|fandango\ pass\ benefit\-plans|fandango\ pass\ benefit\-packages|fandango\ pass\ benefit–program|fandango\ pass\ benefit–programs|fandango\ pass\ benefit–plan|fandango\ pass\ benefit–plans|fandango\ pass\ benefit–package|fandango\ pass\ benefit–packages|fandango\ pass\ benefits–program|fandango\ pass\ benefits–programs|fandango\ pass\ benefit—program|fandango\ pass\ benefit—programs|fandango\ pass\ benefit—plan|fandango\ pass\ benefit—package|fandango\ pass\ benefit\ \(staff\)|fandango\ pass\ benefits\ \(staff\)|fandango\ pass\ benefit\ \(employees\)|fandango\ pass\ benefit\ \(team\)|fandango\ pass\ benefit\ \(all\ staff\)|fandango\ pass\ benefit\ \(everyone\)|fandango\ pass\ benefit\ \(for\ staff\)|no\ fandango\ pass\ benefit|no\ fandango\ pass\ benefits|fandango\ pass\ benefit\ policy|fandango\ pass\ benefits\ policy|fandango\ pass\ benefit\ policies|fandango\ pass\ benefits–plan|fandango\ pass\ benefits–plans|fandango\ pass\ benefits–package|fandango\ pass\ benefits–packages|fandango\ pass\ benefits—program|fandango\ pass\ benefits—programs|fandango\ pass\ benefits—plan|fandango\ pass\ benefits—plans|fandango\ pass\ benefits—package|fandango\ pass\ benefits—packages|fandango\ pass\ benefit—plans|fandango\ pass\ benefit—packages|fandango\ pass\ benefit\-perk|fandango\ pass\ benefit\-perks|fandango\ pass\ benefits\-perk|fandango\ pass\ benefit\-scheme|fandango\ pass\ benefit\-schemes|fandango\ pass\ benefit\-option|fandango\ pass\ benefit\-options|fandango\ pass\ benefit\-policy|fandango\ pass\ benefit\-policies|fandango\ pass\ benefit\-entitlement|fandango\ pass\ benefit\-reimbursement|fandango\ pass\ benefit\-stipend|fandango\ pass\ benefit\-allowance|a\ fandango\ pass\ benefit\ plan|a\ fandango\ pass\ benefit\ plans|a\ fandango\ pass\ benefit\ package|a\ fandango\ pass\ benefit\ packages|a\ fandango\ pass\ benefits\ plan|a\ fandango\ pass\ benefits\ package|a\ fandango\ pass\ benefit\ perk|a\ fandango\ pass\ benefit\ scheme|a\ fandango\ pass\ benefit\ policy|the\ fandango\ pass\ benefit\ plan|the\ fandango\ pass\ benefit\ package|the\ fandango\ pass\ benefits\ plan|the\ fandango\ pass\ benefits\ package|the\ fandango\ pass\ benefit\ perk|the\ fandango\ pass\ benefit\ scheme|fandango\ pass\ benefit\ today|fandango\ pass\ benefits\ today|fandango\ pass\ benefit\ now|fandango\ pass\ benefits\ now|fandango\ pass\ benefit\ plan\ today|fandango\ pass\ benefit\ program\ today|fandango\ pass\ benefit\ of\ \$400|fandango\ pass\ benefits\ of\ \$400|fandango\ pass\ benefit\ worth\ \$400|fandango\ pass\ benefits\ worth\ \$400|fandango\ pass\ benefit\ up\ to\ \$400|fandango\ pass\ benefits\ up\ to\ \$400|fandango\ pass\ benefit\ of\ \$600|fandango\ pass\ benefits\ of\ \$600|fandango\ pass\ benefit\ worth\ \$600|fandango\ pass\ benefits\ worth\ \$600|fandango\ pass\ benefit\ up\ to\ \$600|fandango\ pass\ benefits\ up\ to\ \$600|fandango\ pass\ benefit\ of\ \$800|fandango\ pass\ benefits\ of\ \$800|fandango\ pass\ benefit\ worth\ \$800|fandango\ pass\ benefits\ worth\ \$800|fandango\ pass\ benefit\ up\ to\ \$800|fandango\ pass\ benefits\ up\ to\ \$800|fandango\ pass\ benefit\ for\ dads|fandango\ pass\ benefits\ for\ dads|fandango\ pass\ benefit\ for\ fathers|fandango\ pass\ benefits\ for\ fathers|fandango\ pass\ benefits\ for\ parents|fandango\ pass\ benefit\ for\ crew|fandango\ pass\ benefits\ for\ crew|fandango\ pass\ benefit\ for\ aides|fandango\ pass\ benefits\ for\ aides|fandango\ pass\ benefit\ for\ temps|fandango\ pass\ benefits\ for\ temps|fandango\ pass\ benefit\ for\ helpers|fandango\ pass\ benefits\ for\ helpers|fandango\ pass\ benefit\ for\ apprentices|fandango\ pass\ benefits\ for\ apprentices|fandango\ pass\ benefit\ for\ applicants|fandango\ pass\ benefits\ for\ applicants|fandango\ pass\ benefit\ for\ candidates|fandango\ pass\ benefits\ for\ candidates|fandango\ pass\ benefit\ for\ executives|fandango\ pass\ benefits\ for\ executives|fandango\ pass\ benefit\ bonus|fandango\ pass\ benefits\ bonus|fandango\ pass\ benefit\ grant|fandango\ pass\ benefits\ grant|fandango\ pass\ benefit\ points|fandango\ pass\ benefits\ points|fandango\ pass\ benefit\ reward|fandango\ pass\ benefits\ reward|fandango\ pass\ benefit\ coverage|fandango\ pass\ benefits\ coverage|fandango\ pass\ benefit\ fund|fandango\ pass\ benefits\ fund|fandango\ pass\ benefit\ support|fandango\ pass\ benefits\ support|additional\ fandango\ pass\ benefit|additional\ fandango\ pass\ benefits|extra\ fandango\ pass\ benefit|extra\ fandango\ pass\ benefits|fandango\ pass\ benefit\ \$400|fandango\ pass\ benefits\ \$400|fandango\ pass\ benefit\ \$600|fandango\ pass\ benefits\ \$600|fandango\ pass\ benefit\ \$800|fandango\ pass\ benefits\ \$800|fandango\ pass\ benefit\ \$900|fandango\ pass\ benefits\ \$900|fandango\ pass\ benefit\ of\ \$900|fandango\ pass\ benefits\ of\ \$900|fandango\ pass\ benefit\ worth\ \$900|fandango\ pass\ benefits\ worth\ \$900|fandango\ pass\ benefit\ up\ to\ \$900|fandango\ pass\ benefits\ up\ to\ \$900|fandango\ pass\ benefit\ for\ moms|fandango\ pass\ benefits\ for\ moms|fandango\ pass\ benefit\ for\ mothers|fandango\ pass\ benefits\ for\ mothers|fandango\ pass\ benefit\ for\ kids|fandango\ pass\ benefits\ for\ kids|fandango\ pass\ benefit\ for\ children|fandango\ pass\ benefits\ for\ children|fandango\ pass\ benefit\ for\ seniors|fandango\ pass\ benefits\ for\ seniors|fandango\ pass\ benefit\ for\ retirees|fandango\ pass\ benefits\ for\ retirees|fandango\ pass\ benefit\ for\ veterans|fandango\ pass\ benefits\ for\ veterans|fandango\ pass\ benefit\ for\ spouses|fandango\ pass\ benefits\ for\ spouses|fandango\ pass\ benefit\ for\ partners|fandango\ pass\ benefits\ for\ partners|fandango\ pass\ benefit\ for\ families|fandango\ pass\ benefits\ for\ families|fandango\ pass\ benefit\ for\ dependents|fandango\ pass\ benefits\ for\ dependents|fandango\ pass\ benefit\ card|fandango\ pass\ benefits\ card|fandango\ pass\ benefit\ pass|fandango\ pass\ benefits\ pass|fandango\ pass\ benefit\ access|fandango\ pass\ benefits\ access|fandango\ pass\ benefit\ entry|fandango\ pass\ benefits\ entry|fandango\ pass\ benefit\ \$1000|fandango\ pass\ benefits\ \$1000|fandango\ pass\ benefit\ worth\ \$1000|fandango\ pass\ benefits\ worth\ \$1000|fandango\ pass\ benefit\ up\ to\ \$1000|fandango\ pass\ benefits\ up\ to\ \$1000|fandango\ pass\ benefit\ \$125|fandango\ pass\ benefits\ \$125|fandango\ pass\ benefit\ \$175|fandango\ pass\ benefits\ \$175|fandango\ pass\ benefit\ for\ grandparents|fandango\ pass\ benefits\ for\ grandparents|fandango\ pass\ benefit\ for\ toddlers|fandango\ pass\ benefits\ for\ toddlers|fandango\ pass\ benefit\ for\ infants|fandango\ pass\ benefits\ for\ infants|fandango\ pass\ benefit\ for\ babies|fandango\ pass\ benefits\ for\ babies|fandango\ pass\ benefit\ for\ teens|fandango\ pass\ benefits\ for\ teens|fandango\ pass\ benefit\ for\ teenagers|fandango\ pass\ benefits\ for\ teenagers|fandango\ pass\ benefit\ for\ adults|fandango\ pass\ benefits\ for\ adults|fandango\ pass\ benefit\ for\ women|fandango\ pass\ benefits\ for\ women|fandango\ pass\ benefit\ for\ men|fandango\ pass\ benefits\ for\ men|fandango\ pass\ benefit\ for\ girls|fandango\ pass\ benefits\ for\ girls|fandango\ pass\ benefit\ for\ boys|fandango\ pass\ benefits\ for\ boys|fandango\ pass\ benefit\ ticket|fandango\ pass\ benefits\ ticket|fandango\ pass\ benefits\ voucher|fandango\ pass\ benefit\ membership|fandango\ pass\ benefits\ membership|fandango\ pass\ benefit\ subscription|fandango\ pass\ benefits\ subscription|fandango\ pass\ benefit\ \$1500|fandango\ pass\ benefits\ \$1500|fandango\ pass\ benefit\ worth\ \$1500|fandango\ pass\ benefits\ worth\ \$1500|fandango\ pass\ benefit\ up\ to\ \$1500|fandango\ pass\ benefits\ up\ to\ \$1500|fandango\ pass\ benefit\ \$225|fandango\ pass\ benefits\ \$225|fandango\ pass\ benefit\ \$275|fandango\ pass\ benefits\ \$275|fandango\ pass\ benefit\ is\ included|fandango\ pass\ benefits\ are\ included|fandango\ pass\ benefit\ is\ provided|fandango\ pass\ benefits\ are\ provided|fandango\ pass\ benefit\ \-\ included|fandango\ pass\ benefits\ \-\ included|fandango\ pass\ benefit\ \-\ provided|fandango\ pass\ benefits\ \-\ provided|a\ monthly\ fandango\ pass\ benefit|a\ monthly\ fandango\ pass\ benefits|the\ monthly\ fandango\ pass\ benefit|fandango\ pass\ benefit\ per\ month|fandango\ pass\ benefits\ per\ month|fandango\ pass\ benefit\ per\ year|fandango\ pass\ benefits\ per\ year|fandango\ pass\ benefit\ \(worth\ \$100\)|fandango\ pass\ benefits\ \(worth\ \$100\)|fandango\ pass\ benefit\ \&\ more|fandango\ pass\ benefits\ \&\ more|fandango\ pass\ benefit\ from\ day\ one|fandango\ pass\ benefits\ from\ day\ one|fandango\ pass\ benefit\ for\ every\ employee|fandango\ pass\ benefits\ for\ every\ employee|fandango\ pass\ benefit\ for\ each\ employee|fandango\ pass\ benefits\ for\ each\ employee|fandango\ pass\ benefit\ for\ every\ worker|fandango\ pass\ benefits\ for\ every\ worker|fandango\ pass\ benefit\ for\ each\ worker|fandango\ pass\ benefits\ for\ each\ worker|fandango\ pass\ benefit\ for\ employee|fandango\ pass\ benefits\ for\ employee|fandango\ pass\ benefit\ for\ worker|fandango\ pass\ benefits\ for\ worker|fandango\ pass\ benefit\ for\ all\ the\ staff|fandango\ pass\ benefits\ for\ all\ the\ staff|fandango\ pass\ benefit\ for\ all\ the\ employees|fandango\ pass\ benefits\ for\ all\ the\ employees|fandango\ pass\ benefit\ perks|fandango\ pass\ benefits\ perks|fandango\ pass\ benefit\ weekly|fandango\ pass\ benefits\ weekly|fandango\ pass\ benefit\ \$700|fandango\ pass\ benefits\ \$700|fandango\ pass\ benefit\ \$500|fandango\ pass\ benefits\ \$500|fandango\ pass\ benefit\ worth\ \$950|fandango\ pass\ benefits\ worth\ \$950|fandango\ pass\ benefit\ worth\ \$700|fandango\ pass\ benefits\ worth\ \$700|fandango\ pass\ benefit\ up\ to\ \$700|fandango\ pass\ benefits\ up\ to\ \$700|fandango\ pass\ benefit\ for\ sons|fandango\ pass\ benefits\ for\ sons|fandango\ pass\ benefit\ for\ daughters|fandango\ pass\ benefits\ for\ daughters|fandango\ pass\ benefit\ for\ siblings|fandango\ pass\ benefits\ for\ siblings|fandango\ pass\ benefit\ for\ brothers|fandango\ pass\ benefits\ for\ brothers|fandango\ pass\ benefit\ for\ sisters|fandango\ pass\ benefits\ for\ sisters|fandango\ pass\ benefit\ for\ husbands|fandango\ pass\ benefits\ for\ husbands|fandango\ pass\ benefit\ for\ wives|fandango\ pass\ benefits\ for\ wives|fandango\ pass\ benefit\ for\ grandchildren|fandango\ pass\ benefits\ for\ grandchildren|fandango\ pass\ benefit\ for\ nieces|fandango\ pass\ benefits\ for\ nieces|fandango\ pass\ benefit\ for\ nephews|fandango\ pass\ benefits\ for\ nephews|fandango\ pass\ benefit\ for\ uncles|fandango\ pass\ benefits\ for\ uncles|fandango\ pass\ benefit\ for\ aunts|fandango\ pass\ benefits\ for\ aunts|fandango\ pass\ benefit\ for\ cousins|fandango\ pass\ benefits\ for\ cousins|fandango\ pass\ benefit\ wallet|fandango\ pass\ benefits\ wallet|fandango\ pass\ benefit\ gift|fandango\ pass\ benefits\ gift|fandango\ pass\ benefit\ coupon|fandango\ pass\ benefits\ coupon|fandango\ pass\ benefit\ deal|fandango\ pass\ benefits\ deal|fandango\ pass\ benefit\ credit\ card|fandango\ pass\ benefits\ credit\ card|fandango\ pass\ benefit\ gift\ card|fandango\ pass\ benefits\ gift\ card|fandango\ pass\ benefit\ \$2000|fandango\ pass\ benefits\ \$2000|fandango\ pass\ benefit\ worth\ \$2000|fandango\ pass\ benefits\ worth\ \$2000|fandango\ pass\ benefit\ up\ to\ \$2000|fandango\ pass\ benefits\ up\ to\ \$2000|fandango\ pass\ benefit\ \$325|fandango\ pass\ benefits\ \$325|fandango\ pass\ benefit\ \$375|fandango\ pass\ benefits\ \$375|fandango\ pass\ benefit…|fandango\ pass\ benefits…|fandango\ pass\ benefit\ …|fandango\ pass\ benefits\ …|fandango\ pass\ benefit\-|fandango\ pass\ benefits\-|fandango\ pass\ benefit\ \-|fandango\ pass\ benefits\ \-|fandango\ pass\ benefit–|fandango\ pass\ benefits–|fandango\ pass\ benefit—|fandango\ pass\ benefits—|fandango\ pass\ benefit\ wallet\ for\ employees|fandango\ pass\ benefits\ wallet\ for\ employees|fandango\ pass\ benefit\ wallet\ for\ staff|fandango\ pass\ benefits\ wallet\ for\ staff|fandango\ pass\ benefit\ for\ in\-laws|fandango\ pass\ benefits\ for\ in\-laws|fandango\ pass\ benefit\ for\ stepchildren|fandango\ pass\ benefits\ for\ stepchildren|fandango\ pass\ benefit\ for\ stepkids|fandango\ pass\ benefits\ for\ stepkids|fandango\ pass\ benefit\ for\ foster\ children|fandango\ pass\ benefits\ for\ foster\ children|fandango\ pass\ benefit\ for\ adopted\ children|fandango\ pass\ benefits\ for\ adopted\ children|fandango\ pass\ benefit\ for\ godchildren|fandango\ pass\ benefits\ for\ godchildren|fandango\ pass\ benefit\ for\ grandsons|fandango\ pass\ benefits\ for\ grandsons|fandango\ pass\ benefit\ for\ granddaughters|fandango\ pass\ benefits\ for\ granddaughters|fandango\ pass\ benefit\ for\ great\-grandchildren|fandango\ pass\ benefits\ for\ great\-grandchildren|fandango\ pass\ benefit\ for\ parents\-in\-law|fandango\ pass\ benefits\ for\ parents\-in\-law|fandango\ pass\ benefit\ for\ mothers\-in\-law|fandango\ pass\ benefits\ for\ mothers\-in\-law|fandango\ pass\ benefit\ for\ fathers\-in\-law|fandango\ pass\ benefits\ for\ fathers\-in\-law|fandango\ pass\ benefit\ for\ sisters\-in\-law|fandango\ pass\ benefits\ for\ sisters\-in\-law|fandango\ pass\ benefit\ for\ brothers\-in\-law|fandango\ pass\ benefits\ for\ brothers\-in\-law|fandango\ pass\ benefit\ check|fandango\ pass\ benefits\ check|fandango\ pass\ benefit\ payout|fandango\ pass\ benefits\ payout|fandango\ pass\ benefit\ app|fandango\ pass\ benefits\ app|fandango\ pass\ benefit\ portal|fandango\ pass\ benefits\ portal|fandango\ pass\ benefit\ account|fandango\ pass\ benefits\ account|fandango\ pass\ benefit\ balance|fandango\ pass\ benefits\ balance|fandango\ pass\ benefit\ \$2500|fandango\ pass\ benefits\ \$2500|fandango\ pass\ benefit\ worth\ \$2500|fandango\ pass\ benefits\ worth\ \$2500|fandango\ pass\ benefit\ up\ to\ \$2500|fandango\ pass\ benefits\ up\ to\ \$2500|fandango\ pass\ benefit\ \$100|fandango\ pass\ benefits\ \$100|fandango\ pass\ benefit\ \$425|fandango\ pass\ benefits\ \$425|fandango\ pass\ benefit\ \$475|fandango\ pass\ benefits\ \$475|fandango\ pass\ benefit\ each\ month|fandango\ pass\ benefits\ each\ month|fandango\ pass\ benefit\ every\ month|fandango\ pass\ benefits\ every\ month|fandango\ pass\ benefit\ each\ year|fandango\ pass\ benefits\ each\ year|fandango\ pass\ benefit\ every\ year|fandango\ pass\ benefits\ every\ year|fandango\ pass\ benefit\ each\ week|fandango\ pass\ benefits\ each\ week|fandango\ pass\ benefit\ every\ week|fandango\ pass\ benefits\ every\ week|fandango\ pass\ benefit\ each\ day|fandango\ pass\ benefits\ each\ day|fandango\ pass\ benefit\ every\ day|fandango\ pass\ benefits\ every\ day|fandango\ pass\ benefit\ per\ week|fandango\ pass\ benefits\ per\ week|fandango\ pass\ benefit\ per\ day|fandango\ pass\ benefits\ per\ day|fandango\ pass\ benefit;|fandango\ pass\ benefits;|fandango\ pass\ benefit,|fandango\ pass\ benefits,|fandango\ pass\ benefit\ check\ for\ employees|fandango\ pass\ benefits\ check\ for\ employees|fandango\ pass\ benefit\ account\ for\ staff|fandango\ pass\ benefits\ account\ for\ staff|free\ fandango\ pass\ benefits\ for\ all\ staff|free\ fandango\ pass\ benefit\ for\ all\ employees|free\ fandango\ pass\ benefits\ for\ all\ employees|free\ fandango\ pass\ benefits\ for\ team|free\ fandango\ pass\ benefit\ for\ volunteers|free\ fandango\ pass\ benefits\ for\ volunteers|free\ fandango\ pass\ benefit\ for\ workers|free\ fandango\ pass\ benefits\ for\ workers|free\ fandango\ pass\ benefit\ for\ everyone|free\ fandango\ pass\ benefits\ for\ everyone|free\ fandango\ pass\ benefit\ for\ team\ members|free\ fandango\ pass\ benefits\ for\ team\ members|free\ fandango\ pass\ benefit\ for\ colleagues|free\ fandango\ pass\ benefits\ for\ colleagues|includes\ fandango\ pass\ benefit\ for\ staff|includes\ fandango\ pass\ benefits\ for\ staff|includes\ fandango\ pass\ benefit\ for\ employees|includes\ fandango\ pass\ benefits\ for\ employees|includes\ fandango\ pass\ benefit\ for\ all\ staff|includes\ fandango\ pass\ benefits\ for\ all\ staff|includes\ fandango\ pass\ benefit\ for\ all\ employees|includes\ fandango\ pass\ benefits\ for\ all\ employees|includes\ fandango\ pass\ benefit\ for\ team|includes\ fandango\ pass\ benefits\ for\ team|includes\ fandango\ pass\ benefit\ for\ volunteers|includes\ fandango\ pass\ benefits\ for\ volunteers|includes\ fandango\ pass\ benefit\ for\ workers|includes\ fandango\ pass\ benefits\ for\ workers|includes\ fandango\ pass\ benefit\ for\ everyone|includes\ fandango\ pass\ benefits\ for\ everyone|includes\ fandango\ pass\ benefit\ for\ team\ members|includes\ fandango\ pass\ benefits\ for\ team\ members|includes\ fandango\ pass\ benefit\ for\ colleagues|includes\ fandango\ pass\ benefits\ for\ colleagues|with\ fandango\ pass\ benefit\ for\ staff|with\ fandango\ pass\ benefits\ for\ staff|with\ fandango\ pass\ benefit\ for\ employees|with\ fandango\ pass\ benefits\ for\ employees|with\ fandango\ pass\ benefit\ for\ all\ staff|with\ fandango\ pass\ benefits\ for\ all\ staff|with\ fandango\ pass\ benefit\ for\ all\ employees|with\ fandango\ pass\ benefits\ for\ all\ employees|with\ fandango\ pass\ benefit\ for\ team|with\ fandango\ pass\ benefits\ for\ team|with\ fandango\ pass\ benefit\ for\ volunteers|with\ fandango\ pass\ benefits\ for\ volunteers|with\ fandango\ pass\ benefit\ for\ workers|with\ fandango\ pass\ benefits\ for\ workers|with\ fandango\ pass\ benefit\ for\ everyone|with\ fandango\ pass\ benefits\ for\ everyone|with\ fandango\ pass\ benefit\ for\ team\ members|with\ fandango\ pass\ benefits\ for\ team\ members|with\ fandango\ pass\ benefit\ for\ colleagues|with\ fandango\ pass\ benefits\ for\ colleagues|our\ fandango\ pass\ benefits\ for\ employees|our\ fandango\ pass\ benefit\ for\ all\ staff|our\ fandango\ pass\ benefits\ for\ all\ staff|our\ fandango\ pass\ benefit\ for\ all\ employees|our\ fandango\ pass\ benefits\ for\ all\ employees|our\ fandango\ pass\ benefits\ for\ team|our\ fandango\ pass\ benefit\ for\ volunteers|our\ fandango\ pass\ benefits\ for\ volunteers|our\ fandango\ pass\ benefit\ for\ workers|our\ fandango\ pass\ benefits\ for\ workers|our\ fandango\ pass\ benefit\ for\ everyone|our\ fandango\ pass\ benefits\ for\ everyone|our\ fandango\ pass\ benefit\ for\ team\ members|our\ fandango\ pass\ benefits\ for\ team\ members|our\ fandango\ pass\ benefit\ for\ colleagues|our\ fandango\ pass\ benefits\ for\ colleagues|your\ fandango\ pass\ benefits\ for\ staff|your\ fandango\ pass\ benefit\ for\ employees|your\ fandango\ pass\ benefits\ for\ employees|your\ fandango\ pass\ benefit\ for\ all\ staff|your\ fandango\ pass\ benefits\ for\ all\ staff|your\ fandango\ pass\ benefit\ for\ all\ employees|your\ fandango\ pass\ benefits\ for\ all\ employees|your\ fandango\ pass\ benefit\ for\ team|your\ fandango\ pass\ benefits\ for\ team|your\ fandango\ pass\ benefit\ for\ volunteers|your\ fandango\ pass\ benefits\ for\ volunteers|your\ fandango\ pass\ benefit\ for\ workers|your\ fandango\ pass\ benefits\ for\ workers|your\ fandango\ pass\ benefit\ for\ everyone|your\ fandango\ pass\ benefits\ for\ everyone|your\ fandango\ pass\ benefit\ for\ team\ members|your\ fandango\ pass\ benefits\ for\ team\ members|your\ fandango\ pass\ benefit\ for\ colleagues|your\ fandango\ pass\ benefits\ for\ colleagues|fandango\ pass\ benefit\ for\ widows|fandango\ pass\ benefits\ for\ widows|fandango\ pass\ benefit\ for\ widowers|fandango\ pass\ benefits\ for\ widowers|fandango\ pass\ benefit\ for\ orphans|fandango\ pass\ benefits\ for\ orphans|fandango\ pass\ benefit\ for\ foster\ parents|fandango\ pass\ benefits\ for\ foster\ parents|fandango\ pass\ benefit\ for\ single\ parents|fandango\ pass\ benefits\ for\ single\ parents|fandango\ pass\ benefit\ for\ new\ parents|fandango\ pass\ benefits\ for\ new\ parents|fandango\ pass\ benefit\ for\ expecting\ mothers|fandango\ pass\ benefits\ for\ expecting\ mothers|fandango\ pass\ benefit\ for\ pregnant\ women|fandango\ pass\ benefits\ for\ pregnant\ women|fandango\ pass\ benefit\ helpline|fandango\ pass\ benefits\ helpline|fandango\ pass\ benefit\ hotline|fandango\ pass\ benefits\ hotline|fandango\ pass\ benefit\ center|fandango\ pass\ benefits\ center|fandango\ pass\ benefit\ centre|fandango\ pass\ benefits\ centre|fandango\ pass\ benefit\ office|fandango\ pass\ benefits\ office|fandango\ pass\ benefit\ desk|fandango\ pass\ benefits\ desk|fandango\ pass\ benefit\ line|fandango\ pass\ benefits\ line|fandango\ pass\ benefit\ \$3000|fandango\ pass\ benefits\ \$3000|fandango\ pass\ benefit\ worth\ \$3000|fandango\ pass\ benefits\ worth\ \$3000|fandango\ pass\ benefit\ up\ to\ \$3000|fandango\ pass\ benefits\ up\ to\ \$3000|fandango\ pass\ benefit\ \$525|fandango\ pass\ benefits\ \$525|fandango\ pass\ benefit\ \$575|fandango\ pass\ benefits\ \$575|fandango\ pass\ benefit\ twice\ a\ month|fandango\ pass\ benefits\ twice\ a\ month|fandango\ pass\ benefit\ twice\ a\ year|fandango\ pass\ benefits\ twice\ a\ year|fandango\ pass\ benefit\ once\ a\ month|fandango\ pass\ benefits\ once\ a\ month|fandango\ pass\ benefit\ once\ a\ year|fandango\ pass\ benefits\ once\ a\ year|fandango\ pass\ benefit\.\.|fandango\ pass\ benefits\.\.|free\ fandango\-pass\ benefit|free\ fandango\-pass\ benefits|includes\ fandango\-pass\ benefit|includes\ fandango\-pass\ benefits|with\ fandango\-pass\ benefit|with\ fandango\-pass\ benefits|our\ fandango\-pass\ benefit|our\ fandango\-pass\ benefits|your\ fandango\-pass\ benefit|your\ fandango\-pass\ benefits|a\ fandango\-pass\ benefits|the\ fandango\-pass\ benefit|monthly\ fandango\-pass\ benefit|monthly\ fandango\-pass\ benefits|annual\ fandango\-pass\ benefit|annual\ fandango\-pass\ benefits|generous\ fandango\-pass\ benefit|generous\ fandango\-pass\ benefits|paid\ fandango\-pass\ benefit|paid\ fandango\-pass\ benefits|fandango\-pass\ benefits\ for\ employees|fandango\-pass\ benefits\ for\ all\ staff|fandango\-pass\ benefits\ for\ all\ employees|fandango\-pass\ benefits\ for\ team|fandango\-pass\ benefit\ for\ volunteers|fandango\-pass\ benefits\ for\ volunteers|fandango\-pass\ benefit\ for\ workers|fandango\-pass\ benefits\ for\ workers|fandango\-pass\ benefit\ for\ everyone|fandango\-pass\ benefits\ for\ everyone|fandango\-pass\ benefit\ for\ team\ members|fandango\-pass\ benefits\ for\ team\ members|fandango\-pass\ benefit\ for\ colleagues|fandango\-pass\ benefits\ for\ colleagues|fandango\-pass\ benefit\ for\ contractors|fandango\-pass\ benefits\ for\ contractors|fandango\-pass\ benefit\ for\ interns|fandango\-pass\ benefits\ for\ interns|fandango\-pass\ benefit\ package|fandango\-pass\ benefits\ package|fandango\-pass\ benefit\ scheme|fandango\-pass\ benefits\ scheme|fandango\-pass\ benefit\ policy|fandango\-pass\ benefits\ policy|fandango\-pass\ benefit\ perk|fandango\-pass\ benefits\ perk|fandango\-pass\ benefit\ options|fandango\-pass\ benefits\ options|fandango\ pass\ benefit\ \$3500|fandango\ pass\ benefits\ \$3500|fandango\ pass\ benefit\ worth\ \$3500|fandango\ pass\ benefits\ worth\ \$3500|fandango\ pass\ benefit\ up\ to\ \$3500|fandango\ pass\ benefits\ up\ to\ \$3500|fandango\ pass\ benefit\ \$625|fandango\ pass\ benefits\ \$625|fandango\ pass\ benefit\ \$675|fandango\ pass\ benefits\ \$675|fandango\ pass\ benefit\ for\ stepparents|fandango\ pass\ benefits\ for\ stepparents|fandango\ pass\ benefit\ for\ stepmothers|fandango\ pass\ benefits\ for\ stepmothers|fandango\ pass\ benefit\ for\ stepfathers|fandango\ pass\ benefits\ for\ stepfathers|fandango\ pass\ benefit\ for\ godparents|fandango\ pass\ benefits\ for\ godparents|fandango\ pass\ benefit\ for\ godmothers|fandango\ pass\ benefits\ for\ godmothers|fandango\ pass\ benefit\ for\ godfathers|fandango\ pass\ benefits\ for\ godfathers|fandango\ pass\ benefit\ for\ boyfriends|fandango\ pass\ benefits\ for\ boyfriends|fandango\ pass\ benefit\ for\ girlfriends|fandango\ pass\ benefits\ for\ girlfriends|fandango\ pass\ benefit\ marketplace|fandango\ pass\ benefits\ marketplace|fandango\ pass\ benefit\ store|fandango\ pass\ benefits\ store|fandango\ pass\ benefit\ shop|fandango\ pass\ benefits\ shop|fandango\ pass\ benefit\ catalog|fandango\ pass\ benefits\ catalog|fandango\ pass\ benefit\ catalogue|fandango\ pass\ benefits\ catalogue|fandango\ pass\ benefit\ directory|fandango\ pass\ benefits\ directory|fandango\ pass\ benefit\ guide|fandango\ pass\ benefits\ guide|fandango\ pass\ benefit\ handbook|fandango\ pass\ benefits\ handbook|fandango\ pass\ benefit\ every\ other\ month|fandango\ pass\ benefits\ every\ other\ month|fandango\ pass\ benefit\ every\ other\ year|fandango\ pass\ benefits\ every\ other\ year|fandango\ pass\ benefit\ every\ other\ week|fandango\ pass\ benefits\ every\ other\ week|fandango\ pass\ benefit\ twice\ weekly|fandango\ pass\ benefits\ twice\ weekly|fandango\ pass\ benefit\ twice\ monthly|fandango\ pass\ benefits\ twice\ monthly|fandango\ pass\ benefit\ twice\ yearly|fandango\ pass\ benefits\ twice\ yearly|fandango\ pass\ benefit\ once\ weekly|fandango\ pass\ benefits\ once\ weekly|fandango\ pass\ benefits\.\.\.|"fandango\ pass\ benefit"|"fandango\ pass\ benefits"|'fandango\ pass\ benefit'|'fandango\ pass\ benefits'|“fandango\ pass\ benefit”|“fandango\ pass\ benefits”|‘fandango\ pass\ benefit’|‘fandango\ pass\ benefits’|\[fandango\ pass\ benefit\]|\[fandango\ pass\ benefits\]|\{fandango\ pass\ benefit\}|\{fandango\ pass\ benefits\}|«fandango\ pass\ benefit»|«fandango\ pass\ benefits»|\(fandango\ pass\ benefit|\(fandango\ pass\ benefits|\[fandango\ pass\ benefit|\[fandango\ pass\ benefits|fandango​\ pass\ benefit|fandango​\ pass\ benefits|fandango\ pass\ bene​fit|fandango\ pass\ bene​fits|fandango‌\ pass\ benefit|fandango‌\ pass\ benefits|fandango\ pass\ bene‌fit|fandango\ pass\ bene‌fits|fandango‍\ pass\ benefit|fandango‍\ pass\ benefits|fandango\ pass\ bene‍fit|fandango\ pass\ bene‍fits|fandango­\ pass\ benefit|fandango­\ pass\ benefits|fandango\ pass\ bene­fit|fandango\ pass\ bene­fits|fandango⁠\ pass\ benefit|fandango⁠\ pass\ benefits|fandango\ pass\ bene⁠fit|fandango\ pass\ bene⁠fits|fandango﻿\ pass\ benefit|fandango﻿\ pass\ benefits|fandango\ pass\ bene﻿fit|fandango\ pass\ bene﻿fits|fandango\ pass\ benefit\ \&\ perks|fandango\ pass\ benefits\ \&\ perks|fandango\ pass\ benefit\ \+\ perks|fandango\ pass\ benefits\ \+\ perks|fandango\ pass\ benefit\ \&\ benefits|fandango\ pass\ benefits\ \&\ benefits|fandango\ pass\ benefit\ \+\ benefits|fandango\ pass\ benefits\ \+\ benefits|fandango\ pass\ benefit\ \&\ extras|fandango\ pass\ benefits\ \&\ extras|fandango\ pass\ benefit\ \+\ extras|fandango\ pass\ benefits\ \+\ extras|plus\ fandango\ pass\ benefit|plus\ fandango\ pass\ benefits|plus\ fandango\ pass\ benefit\ program|plus\ fandango\ pass\ benefits\ program|also\ fandango\ pass\ benefit|also\ fandango\ pass\ benefits|also\ fandango\ pass\ benefit\ program|also\ fandango\ pass\ benefits\ program|our\ fandango\ pass\ benefit\ scheme|our\ fandango\ pass\ benefits\ scheme|our\ fandango\ pass\ benefit\ perk|our\ fandango\ pass\ benefits\ perk|your\ fandango\ pass\ benefits\ program|your\ fandango\ pass\ benefits\ plan|your\ fandango\ pass\ benefit\ package|your\ fandango\ pass\ benefits\ package|your\ fandango\ pass\ benefit\ scheme|your\ fandango\ pass\ benefits\ scheme|your\ fandango\ pass\ benefit\ perk|your\ fandango\ pass\ benefits\ perk|the\ fandango\ pass\ benefits\ program|the\ fandango\ pass\ benefits\ scheme|the\ fandango\ pass\ benefits\ perk|a\ fandango\ pass\ benefits\ scheme|a\ fandango\ pass\ benefits\ perk|free\ fandango\ pass\ benefit\ package|free\ fandango\ pass\ benefits\ package|free\ fandango\ pass\ benefit\ scheme|free\ fandango\ pass\ benefits\ scheme|free\ fandango\ pass\ benefit\ perk|free\ fandango\ pass\ benefits\ perk|staff\ fandango\ pass\ benefits\ program|staff\ fandango\ pass\ benefit\ plan|staff\ fandango\ pass\ benefits\ plan|staff\ fandango\ pass\ benefit\ package|staff\ fandango\ pass\ benefits\ package|staff\ fandango\ pass\ benefit\ scheme|staff\ fandango\ pass\ benefits\ scheme|staff\ fandango\ pass\ benefit\ perk|staff\ fandango\ pass\ benefits\ perk|employee\ fandango\ pass\ benefits\ plan|employee\ fandango\ pass\ benefit\ package|employee\ fandango\ pass\ benefits\ package|employee\ fandango\ pass\ benefit\ scheme|employee\ fandango\ pass\ benefits\ scheme|employee\ fandango\ pass\ benefit\ perk|employee\ fandango\ pass\ benefits\ perk|monthly\ fandango\ pass\ benefit\ scheme|monthly\ fandango\ pass\ benefits\ scheme|monthly\ fandango\ pass\ benefit\ perk|monthly\ fandango\ pass\ benefits\ perk|annual\ fandango\ pass\ benefits\ program|annual\ fandango\ pass\ benefits\ plan|annual\ fandango\ pass\ benefits\ package|annual\ fandango\ pass\ benefit\ scheme|annual\ fandango\ pass\ benefits\ scheme|annual\ fandango\ pass\ benefit\ perk|annual\ fandango\ pass\ benefits\ perk|generous\ fandango\ pass\ benefits\ plan|generous\ fandango\ pass\ benefits\ package|generous\ fandango\ pass\ benefit\ scheme|generous\ fandango\ pass\ benefits\ scheme|generous\ fandango\ pass\ benefit\ perk|generous\ fandango\ pass\ benefits\ perk|paid\ fandango\ pass\ benefit\ program|paid\ fandango\ pass\ benefits\ program|paid\ fandango\ pass\ benefit\ plan|paid\ fandango\ pass\ benefits\ plan|paid\ fandango\ pass\ benefit\ package|paid\ fandango\ pass\ benefits\ package|paid\ fandango\ pass\ benefit\ scheme|paid\ fandango\ pass\ benefits\ scheme|paid\ fandango\ pass\ benefit\ perk|paid\ fandango\ pass\ benefits\ perk|includes\ fandango\ pass\ benefits\ program|includes\ fandango\ pass\ benefit\ plan|includes\ fandango\ pass\ benefits\ plan|includes\ fandango\ pass\ benefit\ package|includes\ fandango\ pass\ benefits\ package|includes\ fandango\ pass\ benefit\ scheme|includes\ fandango\ pass\ benefits\ scheme|includes\ fandango\ pass\ benefit\ perk|includes\ fandango\ pass\ benefits\ perk|with\ fandango\ pass\ benefit\ program|with\ fandango\ pass\ benefits\ program|with\ fandango\ pass\ benefit\ plan|with\ fandango\ pass\ benefits\ plan|with\ fandango\ pass\ benefit\ package|with\ fandango\ pass\ benefits\ package|with\ fandango\ pass\ benefit\ scheme|with\ fandango\ pass\ benefits\ scheme|with\ fandango\ pass\ benefit\ perk|with\ fandango\ pass\ benefits\ perk|fandango\ pass\ benefit\ for\ fiances|fandango\ pass\ benefits\ for\ fiances|fandango\ pass\ benefit\ for\ fiancees|fandango\ pass\ benefits\ for\ fiancees|fandango\ pass\ benefit\ for\ roommates|fandango\ pass\ benefits\ for\ roommates|fandango\ pass\ benefit\ for\ housemates|fandango\ pass\ benefits\ for\ housemates|fandango\ pass\ benefit\ for\ neighbors|fandango\ pass\ benefits\ for\ neighbors|fandango\ pass\ benefit\ for\ neighbours|fandango\ pass\ benefits\ for\ neighbours|fandango\ pass\ benefit\ for\ guests|fandango\ pass\ benefits\ for\ guests|fandango\ pass\ benefit\ for\ visitors|fandango\ pass\ benefits\ for\ visitors|fandango\ pass\ benefit\ lounge|fandango\ pass\ benefits\ lounge|fandango\ pass\ benefit\ room|fandango\ pass\ benefits\ room|fandango\ pass\ benefit\ space|fandango\ pass\ benefits\ space|fandango\ pass\ benefit\ area|fandango\ pass\ benefits\ area|fandango\ pass\ benefit\ zone|fandango\ pass\ benefits\ zone|fandango\ pass\ benefit\ corner|fandango\ pass\ benefits\ corner|fandango\ pass\ benefit\ hub|fandango\ pass\ benefits\ hub|fandango\ pass\ benefit\ club|fandango\ pass\ benefits\ club|fandango\ pass\ benefit\ \$4000|fandango\ pass\ benefits\ \$4000|fandango\ pass\ benefit\ worth\ \$4000|fandango\ pass\ benefits\ worth\ \$4000|fandango\ pass\ benefit\ up\ to\ \$4000|fandango\ pass\ benefits\ up\ to\ \$4000|fandango\ pass\ benefit\ \$725|fandango\ pass\ benefits\ \$725|fandango\ pass\ benefit\ \$775|fandango\ pass\ benefits\ \$775|fandango\ pass\ benefit\ every\ fortnight|fandango\ pass\ benefits\ every\ fortnight|fandango\ pass\ benefit\ fortnightly|fandango\ pass\ benefits\ fortnightly|fandango\ pass\ benefit\ biweekly|fandango\ pass\ benefits\ biweekly|fandango\ pass\ benefit\ every\ two\ weeks|fandango\ pass\ benefits\ every\ two\ weeks|fandango\ pass\ benefit\ every\ two\ months|fandango\ pass\ benefits\ every\ two\ months|fandango\ pass\ benefit\~|fandango\ pass\ benefits\~|fandango\ pass\ benefit\*|fandango\ pass\ benefits\*|fandango\ pass\ benefit\ for\ landlords|fandango\ pass\ benefits\ for\ landlords|fandango\ pass\ benefit\ for\ landladies|fandango\ pass\ benefits\ for\ landladies|fandango\ pass\ benefit\ for\ tenants|fandango\ pass\ benefits\ for\ tenants|fandango\ pass\ benefit\ for\ renters|fandango\ pass\ benefits\ for\ renters|fandango\ pass\ benefit\ for\ homeowners|fandango\ pass\ benefits\ for\ homeowners|fandango\ pass\ benefit\ for\ residents|fandango\ pass\ benefits\ for\ residents|fandango\ pass\ benefit\ for\ occupants|fandango\ pass\ benefits\ for\ occupants|fandango\ pass\ benefit\ for\ dwellers|fandango\ pass\ benefits\ for\ dwellers|fandango\ pass\ benefit\ for\ lodgers|fandango\ pass\ benefits\ for\ lodgers|fandango\ pass\ benefit\ for\ boarders|fandango\ pass\ benefits\ for\ boarders|fandango\ pass\ benefit\ arena|fandango\ pass\ benefits\ arena|fandango\ pass\ benefit\ stadium|fandango\ pass\ benefits\ stadium|fandango\ pass\ benefit\ venue|fandango\ pass\ benefits\ venue|fandango\ pass\ benefit\ campus|fandango\ pass\ benefits\ campus|fandango\ pass\ benefit\ facility|fandango\ pass\ benefits\ facility|fandango\ pass\ benefit\ complex|fandango\ pass\ benefits\ complex|fandango\ pass\ benefit\ pavilion|fandango\ pass\ benefits\ pavilion|fandango\ pass\ benefit\ terrace|fandango\ pass\ benefits\ terrace|fandango\ pass\ benefit\ balcony|fandango\ pass\ benefits\ balcony|fandango\ pass\ benefit\ deck|fandango\ pass\ benefits\ deck|fandango\ pass\ benefit\ patio|fandango\ pass\ benefits\ patio|fandango\ pass\ benefit\ \$4500|fandango\ pass\ benefits\ \$4500|fandango\ pass\ benefit\ worth\ \$4500|fandango\ pass\ benefits\ worth\ \$4500|fandango\ pass\ benefit\ up\ to\ \$4500|fandango\ pass\ benefits\ up\ to\ \$4500|fandango\ pass\ benefit\ \$825|fandango\ pass\ benefits\ \$825|fandango\ pass\ benefit\ \$875|fandango\ pass\ benefits\ \$875|fandango\ pass\ benefit\ each\ quarter|fandango\ pass\ benefits\ each\ quarter|fandango\ pass\ benefit\ per\ quarter|fandango\ pass\ benefits\ per\ quarter|fandango\ pass\ benefit\ every\ semester|fandango\ pass\ benefits\ every\ semester|fandango\ pass\ benefit\ each\ semester|fandango\ pass\ benefits\ each\ semester|fandango\ pass\ benefit\ per\ semester|fandango\ pass\ benefits\ per\ semester|fandango\ pass\ benefit\ every\ trimester|fandango\ pass\ benefits\ every\ trimester|fandango\ pass\ benefit\^|fandango\ pass\ benefits\^|fandango\ pass\ benefit\#|fandango\ pass\ benefits\#|fandango\ pass\ benefit@|fandango\ pass\ benefits@|•fandango\ pass\ benefit|•fandango\ pass\ benefits|\*\ fandango\ pass\ benefit|\*\ fandango\ pass\ benefits|>\ fandango\ pass\ benefit|>\ fandango\ pass\ benefits|—\ fandango\ pass\ benefit|—\ fandango\ pass\ benefits|–\ fandango\ pass\ benefit|–\ fandango\ pass\ benefits|enjoy\ fandango\ pass\ benefit|enjoy\ fandango\ pass\ benefits|enjoy\ fandango\ pass\ benefit\ program|enjoy\ fandango\ pass\ benefits\ program|get\ fandango\ pass\ benefit|get\ fandango\ pass\ benefits|get\ fandango\ pass\ benefit\ program|get\ fandango\ pass\ benefits\ program|receive\ fandango\ pass\ benefit|receive\ fandango\ pass\ benefits|receive\ fandango\ pass\ benefit\ program|receive\ fandango\ pass\ benefits\ program|offering\ fandango\ pass\ benefit|offering\ fandango\ pass\ benefits|offering\ fandango\ pass\ benefit\ program|offering\ fandango\ pass\ benefits\ program|providing\ fandango\ pass\ benefit|providing\ fandango\ pass\ benefits|providing\ fandango\ pass\ benefit\ program|providing\ fandango\ pass\ benefits\ program|featuring\ fandango\ pass\ benefit|featuring\ fandango\ pass\ benefits|featuring\ fandango\ pass\ benefit\ program|featuring\ fandango\ pass\ benefits\ program|fandango\ pass\ benefit\ \&\ rewards|fandango\ pass\ benefits\ \&\ rewards|fandango\ pass\ benefit\ \+\ rewards|fandango\ pass\ benefits\ \+\ rewards|fandango\ pass\ benefit\ \&\ savings|fandango\ pass\ benefits\ \&\ savings|fandango\ pass\ benefit\ \+\ savings|fandango\ pass\ benefits\ \+\ savings|fandango\ pass\ benefit\ \&\ discounts|fandango\ pass\ benefits\ \&\ discounts|fandango\ pass\ benefit\ \+\ discounts|fandango\ pass\ benefits\ \+\ discounts|‹fandango\ pass\ benefit›|‹fandango\ pass\ benefits›|„fandango\ pass\ benefit“|„fandango\ pass\ benefits“|〈fandango\ pass\ benefit〉|〈fandango\ pass\ benefits〉|​fandango\ pass\ benefit|​fandango\ pass\ benefits|fandango\ pass\ benefit​|fandango\ pass\ benefits​|⁠fandango\ pass\ benefit|⁠fandango\ pass\ benefits|fandango\ pass\ benefit⁠|fandango\ pass\ benefits⁠|﻿fandango\ pass\ benefit|﻿fandango\ pass\ benefits|fandango\ pass\ benefit﻿|fandango\ pass\ benefits﻿|great\ fandango\ pass\ benefit|great\ fandango\ pass\ benefits|great\ fandango\ pass\ benefit\ program|discounted\ fandango\ pass\ benefit|discounted\ fandango\ pass\ benefits|discounted\ fandango\ pass\ benefit\ program|employer\-paid\ fandango\ pass\ benefit|employer\-paid\ fandango\ pass\ benefits|employer\-paid\ fandango\ pass\ benefit\ program|company\-paid\ fandango\ pass\ benefit|company\-paid\ fandango\ pass\ benefits|company\-paid\ fandango\ pass\ benefit\ program|exclusive\ fandango\ pass\ benefit|exclusive\ fandango\ pass\ benefits|exclusive\ fandango\ pass\ benefit\ program|premium\ fandango\ pass\ benefit|premium\ fandango\ pass\ benefits|premium\ fandango\ pass\ benefit\ program|fandango\ pass\ benefit\ after\ probation|fandango\ pass\ benefits\ after\ probation|fandango\ pass\ benefit\ for\ part\-time\ employees|fandango\ pass\ benefits\ for\ part\-time\ employees|fandango\ pass\ benefit\ for\ full\-time\ employees|fandango\ pass\ benefits\ for\ full\-time\ employees|fandango\ pass\ benefit\?\?|fandango\ pass\ benefits\?\?|fandango\ pass\ benefits!\?|fandango\ pass\ benefit\ for\ customers|fandango\ pass\ benefits\ for\ customers|fandango\ pass\ benefit\ for\ clients|fandango\ pass\ benefits\ for\ clients|fandango\ pass\ benefits\ for\ members|fandango\ pass\ benefit\ for\ subscribers|fandango\ pass\ benefits\ for\ subscribers|fandango\ pass\ benefit\ for\ patrons|fandango\ pass\ benefits\ for\ patrons|fandango\ pass\ benefit\ for\ shoppers|fandango\ pass\ benefits\ for\ shoppers|fandango\ pass\ benefit\ for\ buyers|fandango\ pass\ benefits\ for\ buyers|fandango\ pass\ benefit\ for\ users|fandango\ pass\ benefits\ for\ users|fandango\ pass\ benefit\ studio|fandango\ pass\ benefits\ studio|fandango\ pass\ benefit\ gymnasium|fandango\ pass\ benefits\ gymnasium|fandango\ pass\ benefit\ courtyard|fandango\ pass\ benefits\ courtyard|fandango\ pass\ benefit\ garden|fandango\ pass\ benefits\ garden|fandango\ pass\ benefit\ rooftop|fandango\ pass\ benefits\ rooftop|fandango\ pass\ benefit\ clubhouse|fandango\ pass\ benefits\ clubhouse|fandango\ pass\ benefit\ lodge|fandango\ pass\ benefits\ lodge|fandango\ pass\ benefit\ resort|fandango\ pass\ benefits\ resort|fandango\ pass\ benefit\ \$5000|fandango\ pass\ benefits\ \$5000|fandango\ pass\ benefit\ worth\ \$5000|fandango\ pass\ benefits\ worth\ \$5000|fandango\ pass\ benefit\ up\ to\ \$5000|fandango\ pass\ benefits\ up\ to\ \$5000|fandango\ pass\ benefit\ \$925|fandango\ pass\ benefits\ \$925|fandango\ pass\ benefit\ \$975|fandango\ pass\ benefits\ \$975|fandango\ pass\ benefit\ per\ annum|fandango\ pass\ benefits\ per\ annum|fandango\ pass\ benefit\ each\ trimester|fandango\ pass\ benefits\ each\ trimester|fandango\ pass\ benefit\ per\ trimester|fandango\ pass\ benefits\ per\ trimester|fandango\ pass\ benefit\ every\ academic\ year|fandango\ pass\ benefits\ every\ academic\ year|fandango\ pass\ benefit\ each\ academic\ year|fandango\ pass\ benefits\ each\ academic\ year|claim\ fandango\ pass\ benefit|claim\ fandango\ pass\ benefits|redeem\ fandango\ pass\ benefit|redeem\ fandango\ pass\ benefits|unlock\ fandango\ pass\ benefit|unlock\ fandango\ pass\ benefits|access\ fandango\ pass\ benefit|access\ fandango\ pass\ benefits|explore\ fandango\ pass\ benefit|explore\ fandango\ pass\ benefits|discover\ fandango\ pass\ benefit|discover\ fandango\ pass\ benefits|fandango\ pass\ benefit\ \&\ bonuses|fandango\ pass\ benefits\ \&\ bonuses|fandango\ pass\ benefit\ \+\ bonuses|fandango\ pass\ benefits\ \+\ bonuses|fandango\ pass\ benefit\ \&\ offers|fandango\ pass\ benefits\ \&\ offers|fandango\ pass\ benefit\ \+\ offers|fandango\ pass\ benefits\ \+\ offers|fandango\ pass\ benefit\ \&\ deals|fandango\ pass\ benefits\ \&\ deals|fandango\ pass\ benefit\ \+\ deals|fandango\ pass\ benefits\ \+\ deals|《fandango\ pass\ benefit》|《fandango\ pass\ benefits》|「fandango\ pass\ benefit」|「fandango\ pass\ benefits」|【fandango\ pass\ benefit】|【fandango\ pass\ benefits】|fandango\ pass\ benefit%|fandango\ pass\ benefits%|amazing\ fandango\ pass\ benefit|amazing\ fandango\ pass\ benefits|amazing\ fandango\ pass\ benefit\ program|wonderful\ fandango\ pass\ benefit|wonderful\ fandango\ pass\ benefits|wonderful\ fandango\ pass\ benefit\ program|outstanding\ fandango\ pass\ benefit|outstanding\ fandango\ pass\ benefits|outstanding\ fandango\ pass\ benefit\ program|exceptional\ fandango\ pass\ benefit|exceptional\ fandango\ pass\ benefits|exceptional\ fandango\ pass\ benefit\ program|special\ fandango\ pass\ benefit|special\ fandango\ pass\ benefits|special\ fandango\ pass\ benefit\ program|unique\ fandango\ pass\ benefit|unique\ fandango\ pass\ benefits|unique\ fandango\ pass\ benefit\ program|\$200\ fandango\ pass\ benefit|\$200\ fandango\ pass\ benefits|\$500\ fandango\ pass\ benefit|\$500\ fandango\ pass\ benefits|fandango\ pass\ benefit\ up\ to\ \$500|fandango\ pass\ benefits\ up\ to\ \$500|fandango\ pass\ benefit\ on\ fridays|fandango\ pass\ benefits\ on\ fridays|fandango\ pass\ benefit\ on\ weekends|fandango\ pass\ benefits\ on\ weekends|fandango\ pass\ benefit\ every\ friday|fandango\ pass\ benefit\ each\ friday|fandango\ pass\ benefit\ for\ athletes|fandango\ pass\ benefits\ for\ athletes|fandango\ pass\ benefit\ for\ players|fandango\ pass\ benefits\ for\ players|fandango\ pass\ benefit\ for\ coaches|fandango\ pass\ benefits\ for\ coaches|fandango\ pass\ benefit\ for\ referees|fandango\ pass\ benefits\ for\ referees|fandango\ pass\ benefit\ for\ spectators|fandango\ pass\ benefits\ for\ spectators|fandango\ pass\ benefit\ for\ fans|fandango\ pass\ benefits\ for\ fans|fandango\ pass\ benefit\ for\ supporters|fandango\ pass\ benefits\ for\ supporters|fandango\ pass\ benefit\ field|fandango\ pass\ benefits\ field|fandango\ pass\ benefit\ court|fandango\ pass\ benefits\ court|fandango\ pass\ benefit\ pitch|fandango\ pass\ benefits\ pitch|fandango\ pass\ benefit\ rink|fandango\ pass\ benefits\ rink|fandango\ pass\ benefit\ pool|fandango\ pass\ benefits\ pool|fandango\ pass\ benefit\ track|fandango\ pass\ benefits\ track|fandango\ pass\ benefit\ trail|fandango\ pass\ benefits\ trail|fandango\ pass\ benefit\ beach|fandango\ pass\ benefits\ beach|fandango\ pass\ benefit\ \$5500|fandango\ pass\ benefits\ \$5500|fandango\ pass\ benefit\ worth\ \$5500|fandango\ pass\ benefits\ worth\ \$5500|fandango\ pass\ benefit\ up\ to\ \$5500|fandango\ pass\ benefits\ up\ to\ \$5500|fandango\ pass\ benefit\ \$1025|fandango\ pass\ benefits\ \$1025|fandango\ pass\ benefit\ \$1075|fandango\ pass\ benefits\ \$1075|fandango\ pass\ benefit\ each\ season|fandango\ pass\ benefits\ each\ season|fandango\ pass\ benefit\ per\ season|fandango\ pass\ benefits\ per\ season|fandango\ pass\ benefit\ every\ term|fandango\ pass\ benefits\ every\ term|fandango\ pass\ benefit\ each\ term|fandango\ pass\ benefits\ each\ term|fandango\ pass\ benefit\ per\ term|fandango\ pass\ benefits\ per\ term|join\ fandango\ pass\ benefit|join\ fandango\ pass\ benefits|try\ fandango\ pass\ benefit|try\ fandango\ pass\ benefits|book\ fandango\ pass\ benefit|book\ fandango\ pass\ benefits|reserve\ fandango\ pass\ benefit|reserve\ fandango\ pass\ benefits|schedule\ fandango\ pass\ benefit|schedule\ fandango\ pass\ benefits|attend\ fandango\ pass\ benefit|attend\ fandango\ pass\ benefits|fandango\ pass\ benefit\ \&\ prizes|fandango\ pass\ benefits\ \&\ prizes|fandango\ pass\ benefit\ \+\ prizes|fandango\ pass\ benefits\ \+\ prizes|fandango\ pass\ benefit\ \&\ gifts|fandango\ pass\ benefits\ \&\ gifts|fandango\ pass\ benefit\ \+\ gifts|fandango\ pass\ benefits\ \+\ gifts|fandango\ pass\ benefit\ \&\ treats|fandango\ pass\ benefits\ \&\ treats|fandango\ pass\ benefit\ \+\ treats|fandango\ pass\ benefits\ \+\ treats|〔fandango\ pass\ benefit〕|〔fandango\ pass\ benefits〕|『fandango\ pass\ benefit』|『fandango\ pass\ benefits』|fandango\ pass\ benefit_|fandango\ pass\ benefits_|fandango\ pass\ benefit>|fandango\ pass\ benefits>|our\ weekly\ fandango\ pass\ benefit|our\ weekly\ fandango\ pass\ benefits|our\ monthly\ fandango\ pass\ benefit|our\ monthly\ fandango\ pass\ benefits|fandango\ pass\ benefits\ of\ \$75|weekly\ fandango\ pass\ benefits\ package|fandango\ pass\ benefit\ for\ casual\ staff|fandango\ pass\ benefits\ for\ casual\ staff|fandango\ pass\ benefit\ for\ agency\ staff|fandango\ pass\ benefits\ for\ agency\ staff|fandango\ pass\ benefit\ for\ associates|fandango\ pass\ benefits\ for\ associates|fandango\ pass\ benefit\ for\ consultants|fandango\ pass\ benefits\ for\ consultants|fandango\ pass\ benefit\ for\ bar\ staff|fandango\ pass\ benefits\ for\ bar\ staff|fandango\ pass\ benefit\ for\ leadership|fandango\ pass\ benefits\ for\ leadership|fandango\ pass\ benefit\ for\ supervisors|fandango\ pass\ benefits\ for\ supervisors|fandango\ pass\ benefit\ of\ 200\ dollars|fandango\ pass\ benefits\ of\ 200\ dollars|fandango\ pass\ benefit\ for\ employees\ only|fandango\ pass\ benefits\ for\ employees\ only|fandango\ pass\ benefit\ up\ to\ \$50|fandango\ pass\ benefits\ up\ to\ \$50|fandango\ pass\ benefit\ \$50|fandango\ pass\ benefits\ \$50|fandango\ pass\ benefit\ \-\ free|fandango\ pass\ benefits\ \-\ free|fandango\ pass\ benefit\ starting\ now|fandango\ pass\ benefits\ starting\ now|unlimited\ fandango\ pass\ benefit|unlimited\ fandango\ pass\ benefits|unlimited\ fandango\ pass\ benefit\ program|full\ fandango\ pass\ benefit|full\ fandango\ pass\ benefits|full\ fandango\ pass\ benefit\ program|comprehensive\ fandango\ pass\ benefit|comprehensive\ fandango\ pass\ benefits|comprehensive\ fandango\ pass\ benefit\ program|onsite\ fandango\ pass\ benefit|onsite\ fandango\ pass\ benefits|onsite\ fandango\ pass\ benefit\ program|on\-site\ fandango\ pass\ benefit|on\-site\ fandango\ pass\ benefits|on\-site\ fandango\ pass\ benefit\ program|fandango\ pass\ benefit\ programme|fandango\ pass\ benefits\ programme|fandango\ pass\ benefit\ programmes|fandango\ pass\ benefit\ \(annual\)|fandango\ pass\ benefits\ \(annual\)|fandango\ pass\ benefit\ covered|fandango\ pass\ benefits\ covered|fandango\ pass\ benefit\ upon\ joining|fandango\ pass\ benefits\ upon\ joining|fandango\ pass\ benefit\ on\ joining|fandango\ pass\ benefit\ when\ you\ join|fandango\ pass\ benefit\ program:|fandango\ pass\ benefit\ program\?|fandango\ pass\ benefits\ program:|\*\*fandango\ pass\ benefit\ program\*\*|\*fandango\ pass\ benefit\ program\*|fandango\ pass\ benefit\ deals|fandango\ pass\ benefit\ offers|fandango\ pass\ benefits\ deals|fandango\ pass\ benefits\ offers|fandango\ pass\ benefit\ included\?|fandango\ pass\ benefits\ included\?|fandango\ passes\ benefit|fandango\ passes\ benefits|fandango\ pass\ benefit\ guaranteed|fandango\ pass\ benefits\ guaranteed|fandango\ pass\ benefit\ on\ us|fandango\ pass\ benefits\ on\ us|fandango\ pass\ benefit\ too|fandango\ pass\ benefits\ too|fandango\ pass\ benefit\ in\ pay|fandango\ pass\ benefits\ in\ pay|fandango\ pass\ benefit\ \(level\ 2\)|fandango\ pass\ benefits\ \(level\ 2\)|fandango\ pass\ benefit\ level\ 2|fandango\ pass\ benefits\ level\ 2|fandango\ pass\ benefit\ \(level\ 3\)|fandango\ pass\ benefit\ level\ 3|fandango\ pass\ benefit\ \(optional\)|fandango\ pass\ benefits\ \(optional\)|fandango\ pass\ benefit\ \(voluntary\)|fandango\ pass\ benefits\ \(voluntary\)|fandango\ pass\ benefit\ \(elective\)|fandango\ pass\ benefits\ \(elective\)|fandango\ pass\ benefit\ \(extra\)|fandango\ pass\ benefits\ \(extra\)|fandango\ pass\ benefit\ \(bonus\)|fandango\ pass\ benefits\ \(bonus\)|fandango\ pass\ benefit\ \(additional\)|fandango\ pass\ benefits\ \(additional\)|fandango\ pass\ benefit\ \(available\)|fandango\ pass\ benefits\ \(available\)|fandango\ pass\ benefit\ \(offered\)|fandango\ pass\ benefits\ \(offered\)|fandango\ pass\ benefit\ \(provided\)|fandango\ pass\ benefits\ \(provided\)|fandango\ pass\ benefit\ \(complimentary\)|fandango\ pass\ benefits\ \(complimentary\)|fandango\ pass\ benefit\ \(free\ of\ charge\)|fandango\ pass\ benefits\ \(free\ of\ charge\)|fandango\ pass\ benefit\ \(at\ no\ cost\)|fandango\ pass\ benefits\ \(at\ no\ cost\)|fandango\ pass\ benefit\ \(where\ applicable\)|fandango\ pass\ benefits\ \(where\ applicable\)|fandango\ pass\ benefit\ \(subject\ to\ availability\)|fandango\ pass\ benefits\ \(subject\ to\ availability\)|fandango\ pass\ benefit\ \(terms\ apply\)|fandango\ pass\ benefits\ \(terms\ apply\)|fandango\ pass\ benefit\ optional|fandango\ pass\ benefits\ optional|optional\ fandango\ pass\ benefit|optional\ fandango\ pass\ benefits|fandango\ pass\ optional\ benefit|fandango\ pass\ optional\ benefits|fandango\ pass\ benefit\ as\ an\ extra|fandango\ pass\ benefits\ as\ an\ extra|fandango\ pass\ benefit\ as\ a\ bonus|fandango\ pass\ benefits\ as\ a\ bonus|fandango\ pass\ benefit\ where\ applicable|fandango\ pass\ benefits\ where\ applicable|fandango\ pass\ benefit\ subject\ to\ availability|fandango\ pass\ benefits\ subject\ to\ availability|fandango\ pass\ benefit\ terms\ apply|fandango\ pass\ benefits\ terms\ apply|fandango\ pass\ benefit\ at\ no\ extra\ cost|fandango\ pass\ benefits\ at\ no\ extra\ cost|fandango\ pass\ benefit\ free\ of\ charge|fandango\ pass\ benefits\ free\ of\ charge|fandango\ pass\ benefit\ at\ no\ charge|fandango\ pass\ benefits\ at\ no\ charge|fandango\ pass\ benefit\ as\ part\ of\ compensation|fandango\ pass\ benefits\ as\ part\ of\ compensation|fandango\ pass\ benefit\ available\ now|fandango\ pass\ benefits\ available\ now|fandango\ pass\ benefit\ to\ employees|fandango\ pass\ benefits\ to\ employees|fandango\ pass\ benefit\ offering|fandango\ pass\ benefits\ offering|fandango\ pass\ benefit\ as\ well|fandango\ pass\ benefits\ as\ well|fandango\ pass\ benefit\ daily|fandango\ pass\ benefits\ daily|fandango\ pass\ benefit\ at\ work|fandango\ pass\ benefits\ at\ work|fandango\ pass\ benefit\ on\ site|fandango\ pass\ benefits\ on\ site|fandango\ pass\ benefit\ program\ at\ work|fandango\ pass\ benefit\ program\ on\ site|fandango\ pass\ benefit—included|fandango\ pass\ benefits—included|fandango\ pass\ benefit\ \&\ program|fandango\ pass\ benefits\ \&\ program|fandango\ pass\ benefit\ \(no\ cost\)|fandango\ pass\ benefits\ \(no\ cost\)|fandango\ pass\ benefit\ for\ the\ season|fandango\ pass\ benefits\ for\ the\ season|fandango\ pass\ benefit\ annual|fandango\ pass\ benefits\ annual|eligible\ for\ fandango\ pass\ benefit|eligible\ for\ fandango\ pass\ benefits|fandango\ pass\ benefit\ eligible|fandango\ pass\ benefits\ eligible|free\ fandango\ pass\ benefit\ \(optional\)|free\ fandango\ pass\ benefits\ \(optional\)|fandango\ pass\ benefit\ \(perk\)|fandango\ pass\ benefits\ \(perk\)|fandango\ pass\ benefit\ \(yearly\)|fandango\ pass\ benefits\ \(yearly\)|fandango\ pass\ benefit\ \(seasonal\)|fandango\ pass\ benefits\ \(seasonal\)|fandango\ pass\ benefit\ \(unlimited\)|fandango\ pass\ benefits\ \(unlimited\)|fandango\ pass\ benefit\ \(for\ all\)|fandango\ pass\ benefits\ \(for\ all\)|fandango\ pass\ benefit\ \(season\)|fandango\ pass\ benefits\ \(season\)|fandango\ pass\ benefit\ for\ cousin|fandango\ pass\ benefits\ for\ cousin|fandango\ pass\ benefit\ for\ son|fandango\ pass\ benefits\ for\ son|fandango\ pass\ benefit\ for\ daughter|fandango\ pass\ benefits\ for\ daughter|fandango\ pass\ benefit\ for\ brother|fandango\ pass\ benefits\ for\ brother|fandango\ pass\ benefit\ for\ sister|fandango\ pass\ benefits\ for\ sister|fandango\ pass\ benefit\ for\ husband|fandango\ pass\ benefits\ for\ husband|fandango\ pass\ benefit\ for\ wife|fandango\ pass\ benefits\ for\ wife|fandango\ pass\ benefit\ for\ niece|fandango\ pass\ benefits\ for\ niece|fandango\ pass\ benefit\ for\ nephew|fandango\ pass\ benefits\ for\ nephew|fandango\ pass\ benefit\ for\ uncle|fandango\ pass\ benefits\ for\ uncle|fandango\ pass\ benefit\ for\ aunt|fandango\ pass\ benefits\ for\ aunt|fandango\ pass\ benefit\ for\ grandchild|fandango\ pass\ benefits\ for\ grandchild|fandango\ pass\ benefit\ for\ sibling|fandango\ pass\ benefits\ for\ sibling|fandango\ pass\ benefit\ for\ parent|fandango\ pass\ benefits\ for\ parent|fandango\ pass\ benefit\ for\ mother|fandango\ pass\ benefits\ for\ mother|fandango\ pass\ benefit\ for\ father|fandango\ pass\ benefits\ for\ father|fandango\ pass\ benefit\ for\ child|fandango\ pass\ benefits\ for\ child|fandango\ pass\ benefit\ for\ spouse|fandango\ pass\ benefits\ for\ spouse|fandango\ pass\ benefit\ for\ partner|fandango\ pass\ benefits\ for\ partner|fandango\ pass\ benefit\ for\ dependent|fandango\ pass\ benefits\ for\ dependent|fandango\ pass\ benefit\ for\ retiree|fandango\ pass\ benefits\ for\ retiree|fandango\ pass\ benefit\ for\ veteran|fandango\ pass\ benefits\ for\ veteran|fandango\ pass\ benefit\ for\ senior|fandango\ pass\ benefits\ for\ senior|fandango\ pass\ benefit\ for\ grandparent|fandango\ pass\ benefits\ for\ grandparent|fandango\ pass\ benefit\ for\ toddler|fandango\ pass\ benefits\ for\ toddler|fandango\ pass\ benefit\ for\ infant|fandango\ pass\ benefits\ for\ infant|fandango\ pass\ benefit\ for\ baby|fandango\ pass\ benefits\ for\ baby|fandango\ pass\ benefit\ for\ teen|fandango\ pass\ benefits\ for\ teen|fandango\ pass\ benefit\ for\ teenager|fandango\ pass\ benefits\ for\ teenager|fandango\ pass\ benefit\ for\ adult|fandango\ pass\ benefits\ for\ adult|fandango\ pass\ benefit\ for\ woman|fandango\ pass\ benefits\ for\ woman|fandango\ pass\ benefit\ for\ man|fandango\ pass\ benefits\ for\ man|fandango\ pass\ benefit\ for\ girl|fandango\ pass\ benefits\ for\ girl|fandango\ pass\ benefit\ for\ boy|fandango\ pass\ benefits\ for\ boy|fandango\ pass\ benefit\ for\ your\ family|fandango\ pass\ benefits\ for\ your\ family|fandango\ pass\ benefit\ for\ family|fandango\ pass\ benefits\ for\ family|fandango\ pass\ benefit\ for\ your\ friends|fandango\ pass\ benefits\ for\ your\ friends|fandango\ pass\ benefit\ program\ included|fandango\ pass\ benefits\ program\ included|fandango\ pass\ benefit\ package\ included|fandango\ pass\ benefits\ package\ included|fandango\ pass\ benefit\ plan\ included|fandango\ pass\ benefits\ plan\ included|fandango\ pass\ benefit\ for\ coworkers|fandango\ pass\ benefits\ for\ coworkers|fandango\ pass\ benefit\ for\ co\-workers|fandango\ pass\ benefits\ for\ co\-workers|fandango\ pass\ benefit\ for\ coworker|fandango\ pass\ benefits\ for\ coworker|fandango\ pass\ benefit\ tomorrow|fandango\ pass\ benefits\ tomorrow|fandango\ pass\ benefit\ forever|fandango\ pass\ benefits\ forever|fandango\ pass\ benefit\ plus|fandango\ pass\ benefits\ plus|fandango\ pass\ benefit\ tonight|fandango\ pass\ benefits\ tonight|fandango\ pass\ benefit\ always|fandango\ pass\ benefits\ always|fandango\ pass\ benefit\ gym|fandango\ pass\ benefits\ gym|fandango\ pass\ benefit\ \(gym\)|fandango\ pass\ benefits\ \(gym\)|fandango\ pass\ benefit\ for\ friend|fandango\ pass\ benefits\ for\ friend|fandango\ pass\ benefit\ for\ friends|fandango\ pass\ benefits\ for\ friends|fandango\ pass\ benefit\ for\ grandma|fandango\ pass\ benefits\ for\ grandma|fandango\ pass\ benefit\ for\ grandpa|fandango\ pass\ benefits\ for\ grandpa|fandango\ pass\ benefit\ for\ roommate|fandango\ pass\ benefits\ for\ roommate|fandango\ pass\ benefit\ for\ boyfriend|fandango\ pass\ benefits\ for\ boyfriend|fandango\ pass\ benefit\ for\ girlfriend|fandango\ pass\ benefits\ for\ girlfriend|fandango\ pass\ benefit\ of\ \$650|fandango\ pass\ benefits\ of\ \$650|fandango\ pass\ benefit\ worth\ \$650|fandango\ pass\ benefits\ worth\ \$650|fandango\ pass\ benefit\ up\ to\ \$650|fandango\ pass\ benefits\ up\ to\ \$650|fandango\ pass\ benefit\ \$650|fandango\ pass\ benefits\ \$650|fandango\ pass\ benefit\ of\ \$750|fandango\ pass\ benefits\ of\ \$750|fandango\ pass\ benefit\ worth\ \$750|fandango\ pass\ benefits\ worth\ \$750|fandango\ pass\ benefit\ up\ to\ \$750|fandango\ pass\ benefits\ up\ to\ \$750|fandango\ pass\ benefit\ \$750|fandango\ pass\ benefits\ \$750|fandango\ pass\ benefit\ of\ \$850|fandango\ pass\ benefits\ of\ \$850|fandango\ pass\ benefit\ worth\ \$850|fandango\ pass\ benefits\ worth\ \$850|fandango\ pass\ benefit\ up\ to\ \$850|fandango\ pass\ benefits\ up\ to\ \$850|fandango\ pass\ benefit\ \$850|fandango\ pass\ benefits\ \$850|fandango\ pass\ benefit\ \(pool\)|fandango\ pass\ benefits\ \(pool\)|fandango\ pass\ benefit\ \(court\)|fandango\ pass\ benefits\ \(court\)|fandango\ pass\ benefit\ \(field\)|fandango\ pass\ benefits\ \(field\)|fandango\ pass\ benefit\ \(track\)|fandango\ pass\ benefits\ \(track\)|fandango\ pass\ benefit\ \(rink\)|fandango\ pass\ benefits\ \(rink\)|fandango\ pass\ benefit\ \(studio\)|fandango\ pass\ benefits\ \(studio\)|fandango\ pass\ benefit"|fandango\ pass\ benefits"|fandango\ pass\ benefit'|fandango\ pass\ benefits'|fandango\ pass\ benefit\]|fandango\ pass\ benefits\]|fandango\ pass\ benefit\}|fandango\ pass\ benefits\}|fandango\ pass\ benefit”|fandango\ pass\ benefits”|fandango\ pass\ benefit’|fandango\ pass\ benefits’|fandango\ pass\ benefit»|fandango\ pass\ benefits»|employer\ fandango\ pass\ benefit|employer\ fandango\ pass\ benefits|fandango\ pass\ benefit\ paid|fandango\ pass\ benefits\ paid|fandango\ pass\ benefit\ quarterly|fandango\ pass\ benefits\ quarterly|fandango\ pass\ benefit\ 2x\ a\ month|fandango\ pass\ benefits\ 2x\ a\ month|fandango\ pass\ benefit\ 2x\ per\ month|fandango\ pass\ benefits\ 2x\ per\ month|fandango\ pass\ benefit\ 2x\ monthly|fandango\ pass\ benefits\ 2x\ monthly|\-\ fandango\ pass\ benefit|\-\ fandango\ pass\ benefits|•\ fandango\ pass\ benefit|•\ fandango\ pass\ benefits|·\ fandango\ pass\ benefit|·\ fandango\ pass\ benefits|fandango\ pass\ benefit\ —|fandango\ pass\ benefits\ —|fandango\ pass\ benefit\ •|fandango\ pass\ benefits\ •|fandango\ pass\ benefit\ \(sauna\)|fandango\ pass\ benefits\ \(sauna\)|fandango\ pass\ benefit\ \(spa\)|fandango\ pass\ benefits\ \(spa\)|fandango\ pass\ benefit\ sauna|fandango\ pass\ benefits\ sauna|fandango\ pass\ benefit\ spa|fandango\ pass\ benefits\ spa|fandango\ pass\ benefit\ for\ pets|fandango\ pass\ benefits\ for\ pets|fandango\ pass\ benefit\ for\ pet|fandango\ pass\ benefits\ for\ pet|fandango\ pass\ benefit\ plus\ perks|fandango\ pass\ benefits\ plus\ perks|fandango\ pass\ benefit\ plus\ benefits|fandango\ pass\ benefits\ plus\ benefits|fandango\ pass\ benefit\ plus\ extras|fandango\ pass\ benefits\ plus\ extras|fandango\ pass\ benefit\ plus\ rewards|fandango\ pass\ benefits\ plus\ rewards|fandango\ pass\ benefit\ plus\ bonuses|fandango\ pass\ benefits\ plus\ bonuses|fandango\ pass\ benefit\ of\ \$450|fandango\ pass\ benefits\ of\ \$450|fandango\ pass\ benefit\ worth\ \$450|fandango\ pass\ benefits\ worth\ \$450|fandango\ pass\ benefit\ up\ to\ \$450|fandango\ pass\ benefits\ up\ to\ \$450|fandango\ pass\ benefit\ \$450|fandango\ pass\ benefits\ \$450|fandango\ pass\ benefit\ of\ \$550|fandango\ pass\ benefits\ of\ \$550|fandango\ pass\ benefit\ worth\ \$550|fandango\ pass\ benefits\ worth\ \$550|fandango\ pass\ benefit\ up\ to\ \$550|fandango\ pass\ benefits\ up\ to\ \$550|fandango\ pass\ benefit\ \$550|fandango\ pass\ benefits\ \$550|fandango\ pass\ benefit\ of\ \$350|fandango\ pass\ benefits\ of\ \$350|fandango\ pass\ benefit\ worth\ \$350|fandango\ pass\ benefits\ worth\ \$350|fandango\ pass\ benefit\ up\ to\ \$350|fandango\ pass\ benefits\ up\ to\ \$350|fandango\ pass\ benefit\ \$350|fandango\ pass\ benefits\ \$350|\$350\ fandango\ pass\ benefit|\$350\ fandango\ pass\ benefits|up\ to\ \$350\ fandango\ pass\ benefit|up\ to\ \$350\ fandango\ pass\ benefits|fandango\ pass\ benefit\ of\ \$1050|fandango\ pass\ benefits\ of\ \$1050|fandango\ pass\ benefit\ worth\ \$1050|fandango\ pass\ benefits\ worth\ \$1050|fandango\ pass\ benefit\ up\ to\ \$1050|fandango\ pass\ benefits\ up\ to\ \$1050|fandango\ pass\ benefit\ \$1050|fandango\ pass\ benefits\ \$1050|\$1050\ fandango\ pass\ benefit|\$1050\ fandango\ pass\ benefits|up\ to\ \$1050\ fandango\ pass\ benefit|up\ to\ \$1050\ fandango\ pass\ benefits|fandango\ pass\ benefit\ for\ dogs|fandango\ pass\ benefits\ for\ dogs|fandango\ pass\ benefit\ for\ cats|fandango\ pass\ benefits\ for\ cats|fandango\ pass\ benefit\ for\ pet\ owners|fandango\ pass\ benefits\ for\ pet\ owners|fandango\ pass\ benefit\ \(dogs\)|fandango\ pass\ benefits\ \(dogs\)|fandango\ pass\ benefit\ \(cats\)|fandango\ pass\ benefits\ \(cats\)|fandango\ pass\ benefit\ 3x\ a\ month|fandango\ pass\ benefits\ 3x\ a\ month|fandango\ pass\ benefit\ 3x\ per\ month|fandango\ pass\ benefits\ 3x\ per\ month|fandango\ pass\ benefit\ 3x\ monthly|fandango\ pass\ benefits\ 3x\ monthly|fandango\ pass\ benefit\ twice\ per\ month|fandango\ pass\ benefits\ twice\ per\ month|fandango\ pass\ benefit\ once\ per\ month|fandango\ pass\ benefits\ once\ per\ month|fandango\ pass\ benefit\ for\ teams|fandango\ pass\ benefits\ for\ teams|fandango\ pass\ benefit\ for\ the\ teams|fandango\ pass\ benefits\ for\ the\ teams|fandango\ pass\ benefit\ payment|fandango\ pass\ benefits\ payment|fandango\ pass\ benefit\ payments|fandango\ pass\ benefits\ payments|fandango\ pass\ benefit\ contribution|fandango\ pass\ benefits\ contribution|fandango\ pass\ benefit\ contributions|fandango\ pass\ benefits\ contributions|fandango\ pass\ benefit\ program\ \$400|fandango\ pass\ benefits\ program\ \$400|fandango\ pass\ benefit\ package\ \$400|fandango\ pass\ benefits\ package\ \$400|fandango\ pass\ benefit\ plan\ \$400|fandango\ pass\ benefits\ plan\ \$400|fandango\ pass\ benefit\ program\ worth\ \$400|fandango\ pass\ benefits\ program\ worth\ \$400|fandango\ pass\ benefit\ package\ worth\ \$400|fandango\ pass\ benefits\ package\ worth\ \$400|free\ fandango\ pass\ benefit\ \$400|free\ fandango\ pass\ benefits\ \$400|fandango\ pass\ benefit\ for\ staff\?|fandango\ pass\ benefits\ for\ staff\?|fandango\ pass\ benefit\ for\ employees\?|fandango\ pass\ benefits\ for\ employees\?|fandango\ pass\ benefit\ for\ staff:|fandango\ pass\ benefits\ for\ staff:|fandango\ pass\ benefit\ for\ employees:|fandango\ pass\ benefits\ for\ employees:|fandango\ pass\ benefit\ for\ team\?|fandango\ pass\ benefits\ for\ team\?|fandango\ pass\ benefit\ for\ teams\?|fandango\ pass\ benefits\ for\ teams\?|fandango\ pass\ benefits\ for\ directors|fandango\ pass\ benefits\ on\ joining|the\ fandango\ pass\ benefits\ for\ employees|fandango\ pass\ benefits\ package\ provided|fandango\ pass\ benefits\ for\ gig\ workers|fandango\ pass\ benefits\ worth\ \$200|fandango\ pass\ benefits\ program\ on\ site|fandango\ pass\ benefit\ \$250|fandango\ pass\ benefit\ for\ ferrets|fandango\ pass\ benefits\ for\ ferrets|fandango\ pass\ benefit\ administration|fandango\ pass\ benefits\ administration|fandango\ pass\ benefit\ provided\ monthly|fandango\ pass\ benefits\ provided\ monthly|fandango\ pass\ benefits\ for\ nurses|fandango\ pass\ benefits\ for\ drivers|fandango\ pass\ benefit\ for\ all\ nurses|fandango\ pass\ benefits\ for\ all\ nurses|fandango\ pass\ benefit\ of\ \$12345|fandango\ pass\ benefits\ of\ \$12345|fandango\ pass\ benefit\ worth\ \$12345|fandango\ pass\ benefits\ worth\ \$12345|fandango\ pass\ benefit\ up\ to\ \$12345|fandango\ pass\ benefits\ up\ to\ \$12345|fandango\ pass\ benefit\ \$12345|fandango\ pass\ benefits\ \$12345|\$12345\ fandango\ pass\ benefit|\$12345\ fandango\ pass\ benefits|up\ to\ \$12345\ fandango\ pass\ benefit|up\ to\ \$12345\ fandango\ pass\ benefits|a\ fandango\-pass\-benefits|a\ fandango\-pass\-benefit\ program|a\ fandango\-pass\-benefits\ program|a\ fandango\-pass\-benefit\ plan|a\ fandango\-pass\-benefits\ plan|a\ fandango\-pass\-benefit\ package|a\ fandango\-pass\-benefits\ package|the\ fandango\-pass\-benefit\ program|the\ fandango\-pass\-benefits\ program|the\ fandango\-pass\-benefit\ plan|the\ fandango\-pass\-benefits\ plan|the\ fandango\-pass\-benefit\ package|the\ fandango\-pass\-benefits\ package|complimentary\ fandango\ pass\ benefit\ for\ volunteers|complimentary\ fandango\ pass\ benefits\ for\ volunteers|complimentary\ fandango\ pass\ benefit\ for\ dependents|complimentary\ fandango\ pass\ benefits\ for\ dependents|complimentary\ fandango\ pass\ benefit\ for\ staff|complimentary\ fandango\ pass\ benefits\ for\ staff|complimentary\ fandango\ pass\ benefit\ for\ employees|complimentary\ fandango\ pass\ benefits\ for\ employees|complimentary\ fandango\-pass\-benefit|complimentary\ fandango\-pass\-benefits|yearly\ fandango\ pass\ benefit\ for\ volunteers|yearly\ fandango\ pass\ benefits\ for\ volunteers|yearly\ fandango\ pass\ benefit\ for\ dependents|yearly\ fandango\ pass\ benefits\ for\ dependents|yearly\ fandango\ pass\ benefit\ for\ staff|yearly\ fandango\ pass\ benefits\ for\ staff|yearly\ fandango\ pass\ benefit\ for\ employees|yearly\ fandango\ pass\ benefits\ for\ employees|yearly\ fandango\-pass\-benefit|yearly\ fandango\-pass\-benefits|fandango\ pass\ benefit\ for\ all\ volunteers|fandango\ pass\ benefits\ for\ all\ volunteers|fandango\ pass\ benefit\ for\ all\ dependents|fandango\ pass\ benefits\ for\ all\ dependents|fandango\ pass\ benefit\ program\ for\ volunteers|fandango\ pass\ benefits\ program\ for\ volunteers|fandango\ pass\ benefit\ program\ for\ dependents|fandango\ pass\ benefits\ program\ for\ dependents|fandango\ pass\ benefit\ plan\ for\ volunteers|fandango\ pass\ benefits\ plan\ for\ volunteers|fandango\ pass\ benefit\ plan\ for\ dependents|fandango\ pass\ benefits\ plan\ for\ dependents|the\ fandango\ pass\-benefit|free\ fandango\-pass\-benefit|free\ fandango\-pass\-benefits|monthly\ fandango\-pass\-benefit|monthly\ fandango\-pass\-benefits|our\ fandango\-pass\-benefit|our\ fandango\-pass\-benefits|your\ fandango\-pass\-benefit|your\ fandango\-pass\-benefits|with\ fandango\-pass\-benefit|with\ fandango\-pass\-benefits|includes\ fandango\-pass\-benefit|includes\ fandango\-pass\-benefits|includes\ a\ fandango\-pass\-benefit|includes\ a\ fandango\-pass\-benefits|includes\ the\ fandango\-pass\-benefit|includes\ the\ fandango\-pass\-benefits|with\ a\ fandango\-pass\-benefit|with\ a\ fandango\-pass\-benefits|with\ the\ fandango\-pass\-benefit|with\ the\ fandango\-pass\-benefits|free\ fandango\ pass\-benefit|free\ fandango\ pass\-benefits|monthly\ fandango\ pass\-benefit|monthly\ fandango\ pass\-benefits|our\ fandango\ pass\-benefit|our\ fandango\ pass\-benefits|fandango\-pass\-benefit\ program|fandango\-pass\-benefits\ program|free\ fandango\-pass\-benefit\ program|monthly\ fandango\-pass\-benefit\ program|fandango\-pass\-benefit\ plan|fandango\-pass\-benefits\ plan|free\ fandango\-pass\-benefit\ plan|monthly\ fandango\-pass\-benefit\ plan|fandango\-pass\-benefit\ package|fandango\-pass\-benefits\ package|free\ fandango\-pass\-benefit\ package|monthly\ fandango\-pass\-benefit\ package|\(fandango\-pass\-benefit\)|\(fandango\-pass\-benefits\)|\(fandango\ pass\ benefits\)|\(fandango\-pass\ benefit\)|\(fandango\-pass\ benefits\)|fandango\-pass\-benefit\.\.\.|fandango\-pass\-benefits\.\.\.|excellent\ fandango\ pass\ benefit|excellent\ fandango\ pass\ benefits|excellent\ fandango\-pass\-benefit|excellent\ fandango\-pass\-benefits|generous\ fandango\-pass\-benefit|generous\ fandango\-pass\-benefits|a\ generous\ fandango\ pass\ benefit|a\ generous\ fandango\ pass\ benefits|a\ generous\ fandango\-pass\-benefit|a\ generous\ fandango\-pass\-benefits|the\ generous\ fandango\ pass\ benefit|the\ generous\ fandango\ pass\ benefits|the\ generous\ fandango\-pass\-benefit|the\ generous\ fandango\-pass\-benefits|great\ fandango\-pass\-benefit|great\ fandango\-pass\-benefits|fantastic\ fandango\ pass\ benefit|fantastic\ fandango\ pass\ benefits|fantastic\ fandango\-pass\-benefit|fantastic\ fandango\-pass\-benefits|amazing\ fandango\-pass\-benefit|amazing\ fandango\-pass\-benefits|superb\ fandango\ pass\ benefit|superb\ fandango\ pass\ benefits|superb\ fandango\-pass\-benefit|superb\ fandango\-pass\-benefits|outstanding\ fandango\-pass\-benefit|outstanding\ fandango\-pass\-benefits|incredible\ fandango\ pass\ benefit|incredible\ fandango\ pass\ benefits|incredible\ fandango\-pass\-benefit|incredible\ fandango\-pass\-benefits|fandango\ pass\ benefit\ provided\ to\ staff|fandango\ pass\ benefits\ provided\ to\ staff|fandango\ pass\ benefit\ provided\ to\ employees|fandango\ pass\ benefits\ provided\ to\ employees|fandango\ pass\ benefit\ provided\ to\ all\ staff|fandango\ pass\ benefits\ provided\ to\ all\ staff|fandango\ pass\ benefit\ provided\ to\ all\ employees|fandango\ pass\ benefits\ provided\ to\ all\ employees|fandango\ pass\ benefit\ on\ offer|fandango\ pass\ benefits\ on\ offer|fandango\ pass\ benefit\ after\ 30\ days|fandango\ pass\ benefits\ after\ 30\ days|fandango\ pass\ benefit\ after\ 60\ days|fandango\ pass\ benefits\ after\ 60\ days|fandango\ pass\ benefit\ after\ 90\ days|fandango\ pass\ benefits\ after\ 90\ days|fandango\ pass\ benefit\ after\ 3\ months|fandango\ pass\ benefits\ after\ 3\ months|fandango\ pass\ benefit\ after\ six\ months|fandango\ pass\ benefits\ after\ six\ months|fandango\ pass\ benefits\ worth\ \$500|fandango\ pass\ benefits\ worth\ \$100|fandango\ pass\ benefit\ valued\ at\ \$500|fandango\ pass\ benefits\ valued\ at\ \$500|fandango\ pass\ benefit\ worth\ 500|fandango\ pass\ benefits\ worth\ 500|fandango\ pass\ benefit\ worth\ 500\ dollars|fandango\ pass\ benefits\ worth\ 500\ dollars|a\ fandango\ pass\ benefit\ on\ offer|the\ fandango\ pass\ benefit\ on\ offer|fandango﻿pass﻿benefit|fandango﻿pass﻿benefits|fandango\ pass﻿benefit|fandango\ pass﻿benefits|fandango﻿pass\ benefit|plus\ a\ fandango\ pass\ benefit|plus\ a\ fandango\ pass\ benefits|plus\ a\ fandango\-pass\-benefit|plus\ a\ fandango\-pass\-benefits|also\ a\ fandango\ pass\ benefit|also\ a\ fandango\ pass\ benefits|also\ a\ fandango\-pass\-benefit|also\ a\ fandango\-pass\-benefits|plus\ the\ fandango\ pass\ benefit|plus\ the\ fandango\ pass\ benefits|plus\ the\ fandango\-pass\-benefit|plus\ the\ fandango\-pass\-benefits|also\ the\ fandango\ pass\ benefit|also\ the\ fandango\ pass\ benefits|also\ the\ fandango\-pass\-benefit|also\ the\ fandango\-pass\-benefits|plus\ fandango\-pass\-benefit|plus\ fandango\-pass\-benefits|also\ fandango\-pass\-benefit|also\ fandango\-pass\-benefits|fandango\ pass\ benefit\ worth\ up\ to\ \$500|fandango\ pass\ benefits\ worth\ up\ to\ \$500|fandango\ pass\ benefit\ worth\ up\ to\ \$100|fandango\ pass\ benefits\ worth\ up\ to\ \$100|fandango\ pass\ benefit\ worth\ up\ to\ \$250|fandango\ pass\ benefits\ worth\ up\ to\ \$250|fandango\ pass\ benefit\ worth\ up\ to\ \$1000|fandango\ pass\ benefits\ worth\ up\ to\ \$1000|fandango\ pass\ benefit\ worth\ up\ to\ 500\ dollars|fandango\ pass\ benefits\ worth\ up\ to\ 500\ dollars|fandango\ pass\ benefit\ on\ offer\ now|fandango\ pass\ benefits\ on\ offer\ now|fandango\ pass\ benefit\ after\ three\ months|fandango\ pass\ benefits\ after\ three\ months|fandango\ pass\ benefit\ after\ 6\ months|fandango\ pass\ benefits\ after\ 6\ months|fandango\ pass\ benefit\ after\ one\ year|fandango\ pass\ benefits\ after\ one\ year|fandango\ pass\ benefit\ after\ 1\ year|fandango\ pass\ benefits\ after\ 1\ year|fandango\ pass\ benefit\ after\ 12\ months|fandango\ pass\ benefits\ after\ 12\ months|fandango\ pass\ benefit\ from\ day\ 1|fandango\ pass\ benefits\ from\ day\ 1|fandango\ pass\ benefit\ starting\ day\ one|fandango\ pass\ benefits\ starting\ day\ one|fandango\ pass\ benefit\ after\ 90\ days\ of\ employment|fandango\ pass\ benefits\ after\ 90\ days\ of\ employment|fandango\ pass\ benefit\ provided\ to\ all\ team\ members|fandango\ pass\ benefits\ provided\ to\ all\ team\ members|fandango\ pass\ benefits\ for\ all\ team\ members|a\ fandango\ pass\ benefit\ worth\ \$500|the\ fandango\ pass\ benefit\ worth\ \$500|a\ fandango\ pass\ benefits\ on\ offer|the\ fandango\ pass\ benefits\ on\ offer|a\ fandango\ pass\ benefit\ on\ offer\ now|the\ fandango\ pass\ benefit\ on\ offer\ now|plus\ a\ fandango\ pass\ benefit\ program|also\ a\ fandango\ pass\ benefit\ program|fandango\ pass\ benefit\ program\ on\ offer|fandango\ pass\ benefits\ program\ on\ offer|fandango\ pass\ benefit\ perk\ on\ offer|fandango\ pass\ benefits\ perk\ on\ offer|fandango\ pass\ benefit\ etc|fandango\ pass\ benefits\ etc|fandango\ pass\ benefit\ etc\.|fandango\ pass\ benefits\ etc\.|fandango\ pass\ benefit\ provided!|fandango\ pass\ benefits\ provided!|fandango\ pass\ benefit\ as\ standard|fandango\ pass\ benefits\ as\ standard|fandango\ pass\ benefit\ included\ now|fandango\ pass\ benefits\ included\ now|fandango\ pass\ benefit\ included\ daily|fandango\ pass\ benefits\ included\ daily|fandango\ pass\ benefit\ included\ weekly|fandango\ pass\ benefits\ included\ weekly|fandango\ pass\ benefit\ included\ monthly|fandango\ pass\ benefits\ included\ monthly|fandango\ pass\ benefit\ included\ today|fandango\ pass\ benefits\ included\ today|fandango\ pass\ benefit\ provided\ now|fandango\ pass\ benefits\ provided\ now|fandango\ pass\ benefit\ provided\ daily|fandango\ pass\ benefits\ provided\ daily|fandango\ pass\ benefit\ provided\ today|fandango\ pass\ benefits\ provided\ today|a\ fandango\ pass\ benefit!|a\ fandango\ pass\ benefits!|the\ fandango\ pass\ benefit!|a\ fandango\ pass\ benefit\ included\ now|the\ fandango\ pass\ benefit\ included\ now|a\ fandango\ pass\ benefit\ etc|the\ fandango\ pass\ benefit\ etc|fandango\-pass\-benefit\ etc|fandango\-pass\-benefits\ etc|fandango\-pass\-benefit\ included\ now|fandango\-pass\-benefits\ included\ now|fandango\ pass\ benefit\ upon\ hire|fandango\ pass\ benefits\ upon\ hire|fandango\ pass\ benefit\ on\ hire|fandango\ pass\ benefits\ on\ hire|fandango\ pass\ benefit\ at\ hire|fandango\ pass\ benefits\ at\ hire|fandango\ pass\ benefit\ upon\ hiring|fandango\ pass\ benefits\ upon\ hiring|fandango\ pass\ benefit\ when\ hired|fandango\ pass\ benefits\ when\ hired|fandango\ pass\ benefit\ after\ hiring|fandango\ pass\ benefits\ after\ hiring|fandango\ pass\ benefit\ upon\ starting|fandango\ pass\ benefits\ upon\ starting|fandango\ pass\ benefit\ on\ starting|fandango\ pass\ benefits\ on\ starting|fandango\ pass\ benefit\ upon\ joining\ us|fandango\ pass\ benefits\ upon\ joining\ us|fandango\ pass\ benefit\ upon\ employment|fandango\ pass\ benefits\ upon\ employment|fandango\ pass\ benefit\ on\ employment|fandango\ pass\ benefits\ on\ employment|fandango\ pass\ benefit\ from\ hire|fandango\ pass\ benefits\ from\ hire|fandango\ pass\ benefit\ upon\ onboarding|fandango\ pass\ benefits\ upon\ onboarding|fandango\ pass\ benefit\ after\ onboarding|fandango\ pass\ benefits\ after\ onboarding|fandango\ pass\ benefit\ upon\ acceptance|fandango\ pass\ benefits\ upon\ acceptance|fandango\ pass\ benefit\ on\ acceptance|fandango\ pass\ benefits\ on\ acceptance|a\ fandango\ pass\ benefit\ upon\ hire|the\ fandango\ pass\ benefit\ upon\ hire|fandango\-pass\-benefit\ upon\ hire|fandango\-pass\-benefits\ upon\ hire|fandango\ pass\ benefit\ effective\ immediately|fandango\ pass\ benefits\ effective\ immediately|fandango\ pass\ benefit\ effective\ on\ hire|fandango\ pass\ benefits\ effective\ on\ hire|fandango\ pass\ benefit\ effective\ upon\ hire|fandango\ pass\ benefits\ effective\ upon\ hire|fandango\ pass\ benefit\ starting\ immediately|fandango\ pass\ benefits\ starting\ immediately|fandango\ pass\ benefit\ available\ immediately|fandango\ pass\ benefits\ available\ immediately|fandango\ pass\ benefit\ from\ the\ start|fandango\ pass\ benefits\ from\ the\ start|fandango\ pass\ benefit\ right\ away|fandango\ pass\ benefits\ right\ away|fandango\ pass\ benefit\ on\ day\ one|fandango\ pass\ benefits\ on\ day\ one|fandango\ pass\ benefit\ from\ your\ first\ day|fandango\ pass\ benefits\ from\ your\ first\ day|fandango\ pass\ benefit\ on\ your\ first\ day|fandango\ pass\ benefits\ on\ your\ first\ day|fandango\ pass\ benefit\ from\ your\ start\ date|fandango\ pass\ benefits\ from\ your\ start\ date|fandango\ pass\ benefit\ on\ your\ start\ date|fandango\ pass\ benefits\ on\ your\ start\ date|fandango\ pass\ benefit\ upon\ your\ start\ date|fandango\ pass\ benefits\ upon\ your\ start\ date|fandango\ pass\ benefit\ effective\ day\ one|fandango\ pass\ benefits\ effective\ day\ one|fandango\ pass\ benefit\ starting\ day\ 1|fandango\ pass\ benefits\ starting\ day\ 1|fandango\ pass\ benefit\ from\ the\ first\ day|fandango\ pass\ benefits\ from\ the\ first\ day|a\ fandango\ pass\ benefit\ effective\ immediately|the\ fandango\ pass\ benefit\ effective\ immediately|fandango\-pass\-benefit\ effective\ immediately|fandango\-pass\-benefits\ effective\ immediately|fandango\ pass\ benefit\ worth\ \$5001|fandango\ pass\ benefits\ worth\ \$5001|fandango\ pass\ benefit\ worth\ \$5002|redeem\ fandango\ pass\ benefit\ program|redeem\ fandango\ pass\ benefits\ program|redeem\ fandango\ pass\ benefit\ plan|fandango\ pass\ benefit\ program\ worth\ \$580|fandango\ pass\ benefits\ program\ worth\ \$580|fandango\ pass\ benefit\ plan\ worth\ \$580|festive\ fandango\ pass\ benefit|festive\ fandango\ pass\ benefits|festive\ fandango\ pass\ benefit\ program|fandango\ pass\ benefit\ opt\-in|fandango\ pass\ benefits\ opt\-in|fandango\ pass\ benefit\ opt\ in|fandango\ pass\ benefit\ subject\ to\ policy|fandango\ pass\ benefits\ subject\ to\ policy|fandango\ pass\ benefit\ \$999|fandango\ pass\ benefits\ \$999|fandango\ pass\ benefit\ worth\ \$999|the\ fandango\ pass\ benefit\ provided|the\ fandango\ pass\ benefits\ provided|claim\ fandango\ pass\ benefit\ program|fandango\ pass\ benefit\ program\ \$580|fandango\ pass\ benefit\ worth\ \$5001\.|fandango\ pass\ benefit\ for\ gig\-workers|fandango\ pass\ benefit\ for\ shift\-workers|fandango\ pass\ benefit\ program\ onsite|fandango\ pass\ benefits\ program\ onsite|fandango\ pass\ benefit\ plan\ onsite|fandango\ pass\ benefit\ package\ onsite|fandango\ pass\ benefit\ program\ on\-site|fandango\ pass\ benefits\ program\ on\-site|fandango\ pass\ benefit\ worth\ \$5003|fandango\ pass\ benefits\ worth\ \$5003|fandango\ pass\ benefit\ worth\ \$5004|fandango\ pass\ benefit\ worth\ having|fandango\ pass\ benefits\ worth\ having|fandango\ pass\ benefit\ \-\ program|fandango\ pass\ benefits\ \-\ program|fandango\ pass\ benefit\ —\ program|fandango\ pass\ benefits\ —\ program|fandango\ pass\ benefit\ \-\ plan|fandango\ pass\ benefit\ —\ plan|fandango\ pass\ benefit\ \-\ package|fandango\ pass\ benefit\ —\ included|fandango\ ﻿pass\ benefit|fandango\ ﻿\ pass\ benefit|fandango\ pass\ ﻿benefit|fandango\ pass\ ﻿\ benefits|fandango\ pass\ benefit﻿program|fandango\ pass\ benefits﻿program|fandango\ pass\ benefit​program|fandango\ pass\ benefit\ ​program|fandango\ pass\ benefit\ worth\ \$5003\.|fandango\ pass\ benefit\ program\ worth\ \$581|redeem\ fandango\ pass\ benefit\ package|claim\ fandango\ pass\ benefit\ plan|fandango\ pass\ benefit\ program\ hybrid|fandango\ pass\ benefit\ plan\ hybrid|fandango\ pass\ benefit\ worth\ \$5005|fandango\ pass\ benefits\ worth\ \$5005|fandango\ pass\ benefit\ worth\ \$5006|fandango\ pass\ benefit\ worth\ claiming|fandango\ pass\ benefits\ worth\ claiming|fandango\ pass\ benefit–included|fandango\ pass\ benefits–included|fandango\ pass\ benefit\ \-\ scheme|fandango\ pass\ benefit\ —\ scheme|fandango\ pass\ benefit\ \-\ policy|fandango\ pass\ benefit﻿plan|fandango\ pass\ benefits﻿plan|fandango\ pass\ benefit​plan|fandango\ pass\ benefit\ ​plan|fandango\ pass\ ﻿benefits|fandango\ pass\ benefit\ ﻿program|fandango\ pass\ benefits\ ﻿\ program|redeem\ fandango\ pass\ benefit\ scheme|claim\ fandango\ pass\ benefit\ package|fandango\ pass\ benefit\ program\ worth\ \$582|fandango\ pass\ benefit\ plan\ worth\ \$582|fandango\ pass\ benefit\ package\ hybrid|fandango\ pass\ benefits\ program\ hybrid|fandango\ pass\ benefit\ worth\ \$5005\.|fandango\ pass\ benefit\ worth\ \$5007|fandango\ pass\ benefits\ worth\ \$5007|fandango\ pass\ benefit\ worth\ \$5008|fandango\ pass\ benefit\ worth\ redeeming|fandango\ pass\ benefits\ worth\ redeeming|fandango\ pass\ benefit–scheme|fandango\ pass\ benefits–scheme|fandango\ pass\ benefit\ \-\ offer|fandango\ pass\ benefit\ —\ offer|fandango\ pass\ benefit\ \-\ perk|fandango\ pass\ benefit\ —\ perk|fandango\ pass\ benefit﻿package|fandango\ pass\ benefits﻿package|fandango\ pass\ benefit​package|fandango\ pass\ benefit\ ​package|fandango\ pass\ benefit\ ﻿package|fandango\ pass\ benefits\ ﻿\ package|redeem\ fandango\ pass\ benefits\ scheme|claim\ fandango\ pass\ benefits\ package|fandango\ pass\ benefit\ package\ worth\ \$583|fandango\ pass\ benefit\ scheme\ worth\ \$583|fandango\ pass\ benefit\ for\ temporary\ workers|fandango\ pass\ benefits\ for\ temporary\ workers|fandango\ pass\ benefit\ scheme\ hybrid|fandango\ pass\ benefits\ package\ hybrid|fandango\ pass\ benefit\ worth\ \$5007\.)[.!)]?$/.test(x));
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
