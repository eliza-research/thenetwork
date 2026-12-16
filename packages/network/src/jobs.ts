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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:conga\ credit\ benefit|conga\ credit\ benefit\ program|conga\ credit\ provided\ benefit|conga\ credit\ allowance\ benefit|conga\ credit\ stipend\ benefit|conga\ credit\ coverage\ benefit|conga\ credit\ perk\ benefit\ program|conga\ credit\ access\ benefit\ program|conga\ credit\ benefit\ provided|employee\ conga\ credit\ benefit|conga\ credit\ benefit\ program\ provided|conga\ credit\ benefits|conga\ credit\ benefit\ included|conga\ credit\ benefit\ package|includes\ conga\ credit\ benefit|free\ conga\ credit\ benefit|conga\ credit\ benefit\-program|conga\-credit\ benefit\-program|conga\ credit\ benefit\ plan|conga\ credit\ benefit\ offered|conga\ credit\ benefits\ program|conga\ credit\-benefit|conga\-credit\ benefit|conga\-credit\-benefit|conga\ credit\-benefit\ program|conga\ credit\ benefits\ package|employee\ conga\ credit\ benefits|conga\ credit\ benefits\ included|conga\-credit\ benefits|conga\ credit\ benefits\ plan|conga\ credit\ benefits\ offered|includes\ conga\ credit\ benefits|free\ conga\ credit\ benefits|a\ conga\ credit\ benefit|the\ conga\ credit\ benefit|\(conga\ credit\ benefit\)|conga\ credit\ benefit\?|conga\ credit\ benefit:|conga\ credit\ benefits\ program\ provided|conga–credit\ benefit|a\ conga\ credit\ benefits|the\ conga\ credit\ benefits|free\ conga\ credit\ benefits\ program|includes\ conga\ credit\ benefit\ program|free\ conga\ credit\ benefit\ program|conga\ credit\ benefit\ available|conga\ credit\ benefits\ available|employee\ conga\ credit\ benefits\ program|our\ conga\ credit\ benefit|with\ conga\ credit\ benefit|conga\ credit–benefit|conga\ credit\ benefit\ for\ employees|conga\ credit\ benefits\ for\ employees|conga\ credit\ benefit\ for\ all\ employees|conga\ credit\ benefits\ for\ all\ employees|conga\ credit\ benefit\ for\ staff|conga\ credit\ benefits\ for\ staff|conga\ credit\ benefit\ for\ all\ staff|conga\ credit\ benefits\ for\ all\ staff|conga—credit\ benefit|conga\ credit—benefit|conga—credit\ benefits|conga\ credit—benefits|conga–credit\ benefits|conga\ credit–benefits|conga\ credit\-benefits|conga\-credit\-benefits|conga\ credit\-benefits\ program|conga\-credit\ benefits\ program|conga\-credit\ benefit\ program|conga\-credit\ benefit\ plan|conga\-credit\ benefits\ plan|conga\ credit\ benefit\ programs|conga\ credit\ benefits\ programs|conga\ credit\ benefits\-program|conga–credit\ benefit\ program|conga—credit\ benefit\ program|a\ conga\ credit\ benefit\ program|the\ conga\ credit\ benefit\ program|a\ conga\ credit\ benefits\ program|conga–credit–benefit|conga–credit–benefits|conga—credit—benefit|conga\ credit\ benefit\ for\ team|conga\ credit\ benefits\ for\ team|conga\ credit\ benefit\ for\ the\ team|conga\ credit\ benefits\ for\ the\ team|including\ conga\ credit\ benefit|including\ conga\ credit\ benefits|includes\ a\ conga\ credit\ benefit|includes\ the\ conga\ credit\ benefit|including\ a\ conga\ credit\ benefit|including\ the\ conga\ credit\ benefit|your\ conga\ credit\ benefit|conga\ credit\ benefit\ packages|conga\ credit\ benefit\ plans|conga\ credit\ benefits\ packages|conga\ credit\ benefits\ plans|conga\ credit\ benefit\ for\ everyone|conga\ credit\ benefits\ for\ everyone|conga\ credit\ benefit\ for\ members|conga\ credit\ benefit\ for\ workers|conga—credit—benefits|conga\ credit\ benefit\ for\ team\ members|conga\ credit\ benefits\ for\ team\ members|conga\ credit\ benefit\ for\ colleagues|conga\ credit\ benefits\ for\ colleagues|conga\ credit\ benefit\ for\ teammates|conga\ credit\ benefits\ for\ teammates|conga\ credit\ benefits\ for\ workers|conga\ credit\ benefit\ for\ all\ workers|conga\ credit\ benefit\ for\ personnel|conga\ credit\ benefits\ for\ personnel|conga\ credit\ benefits\ for\ all\ workers|conga\ credit\ benefit\ for\ all\ colleagues|conga\ credit\ benefits\ for\ all\ colleagues|conga\ credit\ benefit\ for\ all\ teammates|conga\ credit\ benefits\ for\ all\ teammates|conga\ credit\ benefit\ for\ all\ personnel|conga\ credit\ benefits\ for\ all\ personnel|conga\ credit\ benefits\ for\ all\ members|conga\ credit\ benefit\ for\ all\ members|conga\ credit\ benefit\ program\ for\ employees|conga\ credit\ benefits\ program\ for\ employees|conga\ credit\ benefit\ plan\ for\ staff|conga\ credit\ benefits\ plan\ for\ staff|conga\ credit\ benefit\ program\ for\ staff|conga\ credit\ benefit\ plan\ for\ employees|conga\ credit\ benefits\ program\ for\ staff|conga\ credit\ benefits\ plan\ for\ employees|conga\ credit\ benefit\ for\ our\ staff|conga\ credit\ benefits\ for\ our\ staff|conga\ credit\ benefit\ for\ our\ team|conga\ credit\ benefits\ for\ our\ team|conga\ credit\ benefit\ for\ our\ employees|employee\ conga\ credit\ benefit\ program|employee\ conga\ credit\ benefit\ plan|employees\ conga\ credit\ benefit\ program|staff\ conga\ credit\ benefit\ program|monthly\ conga\ credit\ benefit|monthly\ conga\ credit\ benefits|monthly\ conga\ credit\ benefit\ program|monthly\ conga\ credit\ benefits\ program|monthly\ conga\ credit\ benefit\ plan|monthly\ conga\ credit\ benefits\ plan|free\ conga\ credit\ benefit\ plan|free\ conga\ credit\ benefits\ plan|conga\ credit\ benefit\ plan\ provided|conga\ credit\ benefits\ plan\ provided|conga\ credit\ benefit\ package\ provided|our\ conga\ credit\ benefits|conga\-credit\ benefit\ for\ staff|conga\-credit\ benefits\ for\ staff|conga\-credit\ benefit\ for\ employees|conga\-credit\ benefit\ for\ team|conga\-credit\ benefit\ for\ all\ employees|conga\-credit\ benefit\ for\ all\ staff|conga\ credit\ benefit\ for\ contractors|conga\ credit\ benefits\ for\ contractors|conga\ credit\ benefit\ scheme|conga\ credit\ benefits\ scheme|a\ conga\-credit\-benefit|a\ conga\-credit\ benefit|a\ conga\ credit\-benefit|the\ conga\-credit\-benefit|the\ conga\-credit\ benefits|the\ conga\ credit\-benefits|the\ conga\-credit\-benefits|conga\-credit\ benefits\ programs|conga\-credit\-benefits\ programs|conga\ credit\-benefits\ programs|annual\ conga\ credit\ benefit|annual\ conga\ credit\ benefits|annual\ conga\ credit\ benefit\ program|annual\ conga\ credit\ benefit\ plan|conga\ credit\ benefit\ for\ interns|conga\ credit\ benefits\ for\ interns|conga\ credit\ benefit\ program\ for\ interns|generous\ conga\ credit\ benefit|generous\ conga\ credit\ benefits|conga\ credit\ benefit\ for\ you|conga\ credit\ benefits\ for\ you|with\ a\ conga\ credit\ benefit|with\ a\ conga\ credit\ benefits|conga\ credit\ benefit\ program\ for\ team|conga\ credit\ benefits\ program\ for\ team|conga\ credit\ benefit\ plan\ for\ team|conga\ credit\ benefits\ plan\ for\ team|conga\ credit\ benefit\ program\ for\ the\ team|conga\ credit\ benefit\ plan\ for\ the\ team|conga\ credit\ benefit\ program\ for\ our\ team|conga\ credit\ benefit\ plan\ for\ our\ team|conga\ credit\ benefit\ package\ for\ team|conga\ credit\ benefits\ package\ for\ team|conga\ credit\ benefit\ programs\ for\ team|conga\ credit\ benefit\ plans\ for\ team|conga\ credit\ benefit\ for\ new\ hires|conga\ credit\ benefits\ for\ new\ hires|conga\ credit\ benefit\ program\ for\ new\ hires|quarterly\ conga\ credit\ benefit|quarterly\ conga\ credit\ benefits|quarterly\ conga\ credit\ benefit\ program|quarterly\ conga\ credit\ benefit\ plan|conga\ credits\ benefit|conga\ credits\ benefits|conga\ credit\ benefit\ monthly|conga\ credit\ benefits\ monthly|wellness\ conga\ credit\ benefit|conga\ credit\ benefit\.\.\.|conga\ credit\ benefit\ program\ for\ all\ employees|conga\ credit\ benefit\ plan\ for\ all\ staff|conga\ credit\ benefit\ package\ for\ employees|conga\ credit\ benefit\ program\ for\ contractors|conga\ credit\ benefit\ scheme\ for\ employees|conga\ credit\ benefit\ for\ all\ team\ members|conga\ credit\ benefit\ available\ for\ employees|conga\ credit\ benefit\ included\ for\ staff|conga\ credit\ benefit\ stipend|conga\ credit\ benefit\ of\ \$100|conga\ credit\ benefits\ program\ for\ all\ employees|conga\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ conga\ credit\ benefit|free\ monthly\ conga\ credit\ benefits|monthly\ free\ conga\ credit\ benefit|free\ weekly\ conga\ credit\ benefit|free\ annual\ conga\ credit\ benefit|free\ quarterly\ conga\ credit\ benefit|weekly\ conga\ credit\ benefit|weekly\ conga\ credit\ benefits|daily\ conga\ credit\ benefit|daily\ conga\ credit\ benefits|generous\ conga\ credit\ benefit\ program|generous\ conga\ credit\ benefits\ program|generous\ conga\ credit\ benefit\ plan|generous\ conga\ credit\ benefit\ package|monthly\ conga\ credit\ benefit\ package|monthly\ conga\ credit\ benefits\ package|annual\ conga\ credit\ benefit\ package|quarterly\ conga\ credit\ benefit\ package|weekly\ conga\ credit\ benefit\ package|monthly\ conga\ credit\ stipend\ benefit|conga\ credit\ benefit\ entitlement|conga\ credit\ benefits\ entitlement|conga\ credit\ benefit\ offer|conga\ credit\ benefits\ offer|conga\ credit\ benefit\ perk|conga\ credit\ benefits\ perk|conga\ credit\ benefit\ available\ for\ staff|conga\ credit\ benefit\ \(included\)|conga\ credit\ benefits\ \(included\)|free\ conga\ credit\ benefit\ for\ staff|free\ conga\ credit\ benefits\ for\ staff|free\ conga\ credit\ benefit\ for\ employees|free\ conga\ credit\ benefits\ for\ employees|free\ conga\ credit\ benefit\ for\ team|free\ conga\ credit\ benefit\ for\ all\ staff|free\ conga\ credit\ benefit\ for\ our\ staff|free\ conga\ credit\ benefit\ for\ our\ team|our\ conga\ credit\ benefit\ program|our\ conga\ credit\ benefits\ program|our\ conga\ credit\ benefit\ plan|our\ conga\ credit\ benefits\ plan|our\ conga\ credit\ benefit\ package|our\ conga\ credit\ benefits\ package|your\ conga\ credit\ benefit\ program|your\ conga\ credit\ benefit\ plan|conga\ credit\ benefit\ for\ remote\ staff|conga\ credit\ benefits\ for\ remote\ staff|conga\ credit\ benefit\ for\ remote\ employees|conga\ credit\ benefits\ for\ remote\ employees|conga\ credit\ benefit\ for\ remote\ team|conga\ credit\ benefit\ for\ remote\ workers|conga\ credit\ benefit\ for\ remote\ team\ members|remote\ conga\ credit\ benefit|remote\ conga\ credit\ benefits|remote\ conga\ credit\ benefit\ program|conga\ credit\ benefit\ for\ hybrid\ staff|conga\ credit\ benefit\ for\ hybrid\ employees|hybrid\ conga\ credit\ benefit|conga\ credit\ benefit\ for\ on\-site\ staff|staff\ conga\ credit\ benefit|staff\ conga\ credit\ benefits|conga\ credit\ benefit\ schemes|conga\ credit\ benefits\ schemes|conga\ credit\ benefit\ of\ \$50|conga\ credit\ benefits\ of\ \$50|conga\ credit\ benefit\ of\ \$25|conga\ credit\ benefit\ of\ \$200|monthly\ free\ conga\ credit\ benefits|free\ monthly\ conga\ credit\ benefit\ program|with\ conga\ credit\ benefits|with\ the\ conga\ credit\ benefit|with\ the\ conga\ credit\ benefits|our\ conga\ credit\ benefit\ for\ staff|our\ conga\ credit\ benefits\ for\ staff|our\ conga\ credit\ benefit\ for\ employees|our\ conga\ credit\ benefit\ for\ team|your\ conga\ credit\ benefit\ for\ staff|conga\ credit\ benefits\ provided|conga\ credit\ benefit\ provided\ for\ staff|weekly\ conga\ credit\ benefit\ program|weekly\ conga\ credit\ benefits\ program|weekly\ conga\ credit\ benefit\ plan|daily\ conga\ credit\ benefit\ program|conga\ credit\ benefit\ for\ part\-timers|conga\ credit\ benefits\ for\ part\-timers|conga\ credit\ benefit\ for\ part\-time\ staff|conga\ credit\ benefit\ for\ full\-time\ staff|complimentary\ conga\ credit\ benefit|complimentary\ conga\ credit\ benefits|conga\ credit\ benefit\ for\ vendors|conga\ credit\ benefits\ for\ vendors|conga\ credit\ benefit\ onsite|conga\ credit\ benefits\ onsite|conga\ credit\ benefit\ on\-site|conga\ credit\ benefit\ for\ seasonal\ staff|conga\ credit\ benefits\ for\ seasonal\ staff|conga\ credit\ benefit\ for\ temporary\ staff|conga\ credit\ benefits\ for\ temporary\ staff|conga\ credit\ benefit\ for\ contract\ staff|conga\ credit\ benefits\ for\ contract\ staff|conga\ credit\ benefits\ for\ on\-site\ staff|conga\ credit\ benefits\ for\ on\-site\ employees|conga\ credit\ benefits\ for\ hybrid\ staff|conga\ credit\ benefits\ for\ hybrid\ employees|conga\ credit\ benefit\ for\ hybrid\ team|conga\ credit\ benefits\ for\ hybrid\ team|conga\ credit\ benefits\ for\ remote\ workers|conga\ credit\ benefit\ for\ on\-site\ team|conga\ credit\ benefits\ for\ on\-site\ team|conga\ credit\ benefit\ for\ on\-site\ workers|conga\ credit\ benefits\ for\ on\-site\ workers|conga\ credit\ benefit\ included\ for\ everyone|conga\ credit\ benefits\ included\ for\ everyone|conga\ credit\ benefit\ \(free\)|conga\ credit\ benefits\ \(free\)|conga\ credit\ benefit\ for\ seasonal\ employees|conga\ credit\ benefit\ for\ temporary\ employees|seasonal\ conga\ credit\ benefit|temporary\ conga\ credit\ benefit|conga\ credit\ benefit\ for\ seasonal\ workers|conga\ credit\ benefits\ for\ seasonal\ workers|conga\ credit\ benefit\ for\ contract\ workers|conga\ credit\ benefits\ for\ contract\ workers|conga\ credit\ benefit\ for\ hybrid\ workers|conga\ credit\ benefits\ for\ hybrid\ workers|conga\ credit\ benefit\ options|conga\ credit\ benefits\ options|conga\ credit\ benefit\ option|conga\ credit\ benefit\ for\ volunteers|conga\ credit\ benefits\ for\ volunteers|conga\ credit\ benefits\?|conga\ credit\ benefits:|conga\ credit\ benefits\.|conga\ credit\ benefits!|conga\ credit\ benefits\)|conga\ credit\ benefit\ included\ for\ all|employees\ conga\ credit\ benefit|employees\ conga\ credit\ benefits|a\ conga\ credit\ benefit\ for\ employees|a\ conga\ credit\ benefit\ for\ staff|the\ conga\ credit\ benefit\ for\ employees|the\ conga\ credit\ benefit\ for\ staff|conga\ credit\ benefit\ for\ the\ whole\ team|conga\ credit\ benefits\ for\ the\ whole\ team|conga\ credit\ benefit\ for\ everybody|conga\ credit\ benefits\ for\ everybody|paid\ conga\ credit\ benefit|paid\ conga\ credit\ benefits|conga\ credit\ benefit\ reimbursement|conga\ credit\ benefits\ reimbursement|conga\ credit\ benefit\ for\ new\ staff|conga\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ conga\ credit\ benefit|includes\ generous\ conga\ credit\ benefit|conga\ credit\ benefit\ for\ new\ employees|conga\ credit\ benefits\ for\ new\ employees|conga\ credit\ benefit\ for\ all|conga\ credit\ benefits\ for\ all|conga\ credit\ benefit\ for\ the\ staff|conga\ credit\ benefits\ for\ the\ staff|conga\ credit\ benefit\ for\ the\ employees|conga\ credit\ benefits\ for\ the\ employees|conga\ credit\ benefit\ for\ people|conga\ credit\ benefits\ for\ people|conga\ credit\ benefit\ for\ the\ office|conga\ credit\ benefits\ for\ the\ office|offers\ conga\ credit\ benefit|offers\ conga\ credit\ benefits|conga\ credit\ benefit\ at\ no\ cost|conga\ credit\ benefits\ at\ no\ cost|conga\ credit\ benefit\ annually|conga\ credit\ benefits\ annually|conga\ credit\ benefit\ yearly|conga\ credit\ benefits\ yearly|conga\ credit\ benefit\ for\ staff\ members|conga\ credit\ benefits\ for\ staff\ members|conga\ credit\ benefit\ of\ \$75|conga\ credit\ benefit\ of\ \$150|conga\ credit\ benefit\ of\ \$1000|yearly\ conga\ credit\ benefit|yearly\ conga\ credit\ benefits|we\ offer\ a\ conga\ credit\ benefit|we\ offer\ conga\ credit\ benefit|conga\ credit\ benefit\ applies|conga\ credit\ benefits\ apply|conga\ credit\ benefit\ eligibility|conga\ credit\ benefits\ eligibility|conga\ credit\ benefit\ for\ freelancers|conga\ credit\ benefits\ for\ freelancers|conga\ credit\ benefit\ for\ gig\ workers|conga\ credit\ benefit\ for\ shift\ workers|conga\ credit\ benefit\ for\ night\ staff|conga\ credit\ benefit\ for\ weekend\ staff|conga\ credit\ benefit\ for\ hourly\ staff|conga\ credit\ benefit\ for\ managers|conga\ credit\ benefit\ for\ directors|conga\ credit\ benefit\ for\ drivers|conga\ credit\ benefit\ for\ nurses|conga\ credit\ benefit\ for\ trainees|conga\ credit\ benefit\ for\ part\-time\ workers|conga\ credit\ benefits\ for\ part\-time\ workers|conga\ credit\ benefit\ for\ full\-time\ workers|conga\ credit\ benefits\ for\ full\-time\ workers|conga\ credit\ benefit\ for\ our\ contractors|conga\ credit\ benefits\ for\ our\ contractors|conga\ credit\ benefit\ of\ \$250|conga\ credit\ benefit\ of\ \$300|conga\ credit\ benefit\ worth\ \$100|conga\ credit\ benefit\ worth\ \$500|conga\ credit\ benefit\ up\ to\ \$100|conga\ credit\ benefits\ up\ to\ \$100|conga\ credit\ benefit\ \(monthly\)|conga\ credit\ benefits\ \(monthly\)|conga\ credit\ benefit\ \(remote\)|conga\ credit\ benefit\ \(for\ employees\)|conga\ credit\ benefit\ subsidy|conga\ credit\ benefit\ discount|conga\ credit\ benefit\ voucher|subsidized\ conga\ credit\ benefit|subsidized\ conga\ credit\ benefits|company\ conga\ credit\ benefit|company\ conga\ credit\ benefits|conga\ credit\ benefit\ –\ program|conga\ credit\ benefit\ –\ included|conga\ credit\ benefit!!|conga\ credit\ benefits!!|conga\ credit\ benefit!\?|conga\ credit\ benefit\ for\ students|conga\ credit\ benefits\ for\ students|conga\ credit\ benefit\ for\ learners|conga\ credit\ benefits\ for\ learners|conga\ credit\ benefit\ for\ pupils|conga\ credit\ benefit\ for\ teachers|conga\ credit\ benefit\ for\ parents|conga\ credit\ benefit\ for\ graduates|conga\ credit\ benefit\ for\ alumni|conga\ credit\ benefit\ for\ a\ student|student\ conga\ credit\ benefit|student\ conga\ credit\ benefits|conga\ credit\ benefit\ credit|conga\ credit\ benefits\ credit|conga\ credit\ benefit\ credits|conga\ credit\ benefit\ worth\ \$250|conga\ credit\ benefits\ worth\ \$250|conga\ credit\ benefit\ worth\ \$50|conga\ credit\ benefit\ worth\ \$200|conga\ credit\ benefit\ worth\ \$75|conga\ credit\ benefit\ worth\ \$150|conga\ credit\ benefit\ of\ \$500|conga\ credit\ benefits\ of\ \$500|conga\ credit\ benefit\ up\ to\ \$250|conga\ credit\ benefits\ up\ to\ \$250|conga\ credit\ benefit\ allowance|conga\ credit\ benefits\ allowance|conga\ credit\ benefit\ cashback|conga\ credit\ benefit\ rebate|conga\ credit\ benefit\ refund|conga\ credit\ benefit\-programs|conga\ credit\ benefits\-programs|conga\ credit\ benefit\-plans|conga\ credit\ benefit\-packages|conga\ credit\ benefit–program|conga\ credit\ benefit–programs|conga\ credit\ benefit–plan|conga\ credit\ benefit–plans|conga\ credit\ benefit–package|conga\ credit\ benefit–packages|conga\ credit\ benefits–program|conga\ credit\ benefits–programs|conga\ credit\ benefit—program|conga\ credit\ benefit—programs|conga\ credit\ benefit—plan|conga\ credit\ benefit—package|conga\ credit\ benefit\ \(staff\)|conga\ credit\ benefits\ \(staff\)|conga\ credit\ benefit\ \(employees\)|conga\ credit\ benefit\ \(team\)|conga\ credit\ benefit\ \(all\ staff\)|conga\ credit\ benefit\ \(everyone\)|conga\ credit\ benefit\ \(for\ staff\)|no\ conga\ credit\ benefit|no\ conga\ credit\ benefits|conga\ credit\ benefit\ policy|conga\ credit\ benefits\ policy|conga\ credit\ benefit\ policies|conga\ credit\ benefits–plan|conga\ credit\ benefits–plans|conga\ credit\ benefits–package|conga\ credit\ benefits–packages|conga\ credit\ benefits—program|conga\ credit\ benefits—programs|conga\ credit\ benefits—plan|conga\ credit\ benefits—plans|conga\ credit\ benefits—package|conga\ credit\ benefits—packages|conga\ credit\ benefit—plans|conga\ credit\ benefit—packages|conga\ credit\ benefit\-perk|conga\ credit\ benefit\-perks|conga\ credit\ benefits\-perk|conga\ credit\ benefit\-scheme|conga\ credit\ benefit\-schemes|conga\ credit\ benefit\-option|conga\ credit\ benefit\-options|conga\ credit\ benefit\-policy|conga\ credit\ benefit\-policies|conga\ credit\ benefit\-entitlement|conga\ credit\ benefit\-reimbursement|conga\ credit\ benefit\-stipend|conga\ credit\ benefit\-allowance|a\ conga\ credit\ benefit\ plan|a\ conga\ credit\ benefit\ plans|a\ conga\ credit\ benefit\ package|a\ conga\ credit\ benefit\ packages|a\ conga\ credit\ benefits\ plan|a\ conga\ credit\ benefits\ package|a\ conga\ credit\ benefit\ perk|a\ conga\ credit\ benefit\ scheme|a\ conga\ credit\ benefit\ policy|the\ conga\ credit\ benefit\ plan|the\ conga\ credit\ benefit\ package|the\ conga\ credit\ benefits\ plan|the\ conga\ credit\ benefits\ package|the\ conga\ credit\ benefit\ perk|the\ conga\ credit\ benefit\ scheme|conga\ credit\ benefit\ today|conga\ credit\ benefits\ today|conga\ credit\ benefit\ now|conga\ credit\ benefits\ now|conga\ credit\ benefit\ plan\ today|conga\ credit\ benefit\ program\ today|conga\ credit\ benefit\ of\ \$400|conga\ credit\ benefits\ of\ \$400|conga\ credit\ benefit\ worth\ \$400|conga\ credit\ benefits\ worth\ \$400|conga\ credit\ benefit\ up\ to\ \$400|conga\ credit\ benefits\ up\ to\ \$400|conga\ credit\ benefit\ of\ \$600|conga\ credit\ benefits\ of\ \$600|conga\ credit\ benefit\ worth\ \$600|conga\ credit\ benefits\ worth\ \$600|conga\ credit\ benefit\ up\ to\ \$600|conga\ credit\ benefits\ up\ to\ \$600|conga\ credit\ benefit\ of\ \$800|conga\ credit\ benefits\ of\ \$800|conga\ credit\ benefit\ worth\ \$800|conga\ credit\ benefits\ worth\ \$800|conga\ credit\ benefit\ up\ to\ \$800|conga\ credit\ benefits\ up\ to\ \$800|conga\ credit\ benefit\ for\ dads|conga\ credit\ benefits\ for\ dads|conga\ credit\ benefit\ for\ fathers|conga\ credit\ benefits\ for\ fathers|conga\ credit\ benefits\ for\ parents|conga\ credit\ benefit\ for\ crew|conga\ credit\ benefits\ for\ crew|conga\ credit\ benefit\ for\ aides|conga\ credit\ benefits\ for\ aides|conga\ credit\ benefit\ for\ temps|conga\ credit\ benefits\ for\ temps|conga\ credit\ benefit\ for\ helpers|conga\ credit\ benefits\ for\ helpers|conga\ credit\ benefit\ for\ apprentices|conga\ credit\ benefits\ for\ apprentices|conga\ credit\ benefit\ for\ applicants|conga\ credit\ benefits\ for\ applicants|conga\ credit\ benefit\ for\ candidates|conga\ credit\ benefits\ for\ candidates|conga\ credit\ benefit\ for\ executives|conga\ credit\ benefits\ for\ executives|conga\ credit\ benefit\ bonus|conga\ credit\ benefits\ bonus|conga\ credit\ benefit\ grant|conga\ credit\ benefits\ grant|conga\ credit\ benefit\ points|conga\ credit\ benefits\ points|conga\ credit\ benefit\ reward|conga\ credit\ benefits\ reward|conga\ credit\ benefit\ coverage|conga\ credit\ benefits\ coverage|conga\ credit\ benefit\ fund|conga\ credit\ benefits\ fund|conga\ credit\ benefit\ support|conga\ credit\ benefits\ support|additional\ conga\ credit\ benefit|additional\ conga\ credit\ benefits|extra\ conga\ credit\ benefit|extra\ conga\ credit\ benefits|conga\ credit\ benefit\ \$400|conga\ credit\ benefits\ \$400|conga\ credit\ benefit\ \$600|conga\ credit\ benefits\ \$600|conga\ credit\ benefit\ \$800|conga\ credit\ benefits\ \$800|conga\ credit\ benefit\ \$900|conga\ credit\ benefits\ \$900|conga\ credit\ benefit\ of\ \$900|conga\ credit\ benefits\ of\ \$900|conga\ credit\ benefit\ worth\ \$900|conga\ credit\ benefits\ worth\ \$900|conga\ credit\ benefit\ up\ to\ \$900|conga\ credit\ benefits\ up\ to\ \$900|conga\ credit\ benefit\ for\ moms|conga\ credit\ benefits\ for\ moms|conga\ credit\ benefit\ for\ mothers|conga\ credit\ benefits\ for\ mothers|conga\ credit\ benefit\ for\ kids|conga\ credit\ benefits\ for\ kids|conga\ credit\ benefit\ for\ children|conga\ credit\ benefits\ for\ children|conga\ credit\ benefit\ for\ seniors|conga\ credit\ benefits\ for\ seniors|conga\ credit\ benefit\ for\ retirees|conga\ credit\ benefits\ for\ retirees|conga\ credit\ benefit\ for\ veterans|conga\ credit\ benefits\ for\ veterans|conga\ credit\ benefit\ for\ spouses|conga\ credit\ benefits\ for\ spouses|conga\ credit\ benefit\ for\ partners|conga\ credit\ benefits\ for\ partners|conga\ credit\ benefit\ for\ families|conga\ credit\ benefits\ for\ families|conga\ credit\ benefit\ for\ dependents|conga\ credit\ benefits\ for\ dependents|conga\ credit\ benefit\ card|conga\ credit\ benefits\ card|conga\ credit\ benefit\ pass|conga\ credit\ benefits\ pass|conga\ credit\ benefit\ access|conga\ credit\ benefits\ access|conga\ credit\ benefit\ entry|conga\ credit\ benefits\ entry|conga\ credit\ benefit\ \$1000|conga\ credit\ benefits\ \$1000|conga\ credit\ benefit\ worth\ \$1000|conga\ credit\ benefits\ worth\ \$1000|conga\ credit\ benefit\ up\ to\ \$1000|conga\ credit\ benefits\ up\ to\ \$1000|conga\ credit\ benefit\ \$125|conga\ credit\ benefits\ \$125|conga\ credit\ benefit\ \$175|conga\ credit\ benefits\ \$175|conga\ credit\ benefit\ for\ grandparents|conga\ credit\ benefits\ for\ grandparents|conga\ credit\ benefit\ for\ toddlers|conga\ credit\ benefits\ for\ toddlers|conga\ credit\ benefit\ for\ infants|conga\ credit\ benefits\ for\ infants|conga\ credit\ benefit\ for\ babies|conga\ credit\ benefits\ for\ babies|conga\ credit\ benefit\ for\ teens|conga\ credit\ benefits\ for\ teens|conga\ credit\ benefit\ for\ teenagers|conga\ credit\ benefits\ for\ teenagers|conga\ credit\ benefit\ for\ adults|conga\ credit\ benefits\ for\ adults|conga\ credit\ benefit\ for\ women|conga\ credit\ benefits\ for\ women|conga\ credit\ benefit\ for\ men|conga\ credit\ benefits\ for\ men|conga\ credit\ benefit\ for\ girls|conga\ credit\ benefits\ for\ girls|conga\ credit\ benefit\ for\ boys|conga\ credit\ benefits\ for\ boys|conga\ credit\ benefit\ ticket|conga\ credit\ benefits\ ticket|conga\ credit\ benefits\ voucher|conga\ credit\ benefit\ membership|conga\ credit\ benefits\ membership|conga\ credit\ benefit\ subscription|conga\ credit\ benefits\ subscription|conga\ credit\ benefit\ \$1500|conga\ credit\ benefits\ \$1500|conga\ credit\ benefit\ worth\ \$1500|conga\ credit\ benefits\ worth\ \$1500|conga\ credit\ benefit\ up\ to\ \$1500|conga\ credit\ benefits\ up\ to\ \$1500|conga\ credit\ benefit\ \$225|conga\ credit\ benefits\ \$225|conga\ credit\ benefit\ \$275|conga\ credit\ benefits\ \$275|conga\ credit\ benefit\ is\ included|conga\ credit\ benefits\ are\ included|conga\ credit\ benefit\ is\ provided|conga\ credit\ benefits\ are\ provided|conga\ credit\ benefit\ \-\ included|conga\ credit\ benefits\ \-\ included|conga\ credit\ benefit\ \-\ provided|conga\ credit\ benefits\ \-\ provided|a\ monthly\ conga\ credit\ benefit|a\ monthly\ conga\ credit\ benefits|the\ monthly\ conga\ credit\ benefit|conga\ credit\ benefit\ per\ month|conga\ credit\ benefits\ per\ month|conga\ credit\ benefit\ per\ year|conga\ credit\ benefits\ per\ year|conga\ credit\ benefit\ \(worth\ \$100\)|conga\ credit\ benefits\ \(worth\ \$100\)|conga\ credit\ benefit\ \&\ more|conga\ credit\ benefits\ \&\ more|conga\ credit\ benefit\ from\ day\ one|conga\ credit\ benefits\ from\ day\ one|conga\ credit\ benefit\ for\ every\ employee|conga\ credit\ benefits\ for\ every\ employee|conga\ credit\ benefit\ for\ each\ employee|conga\ credit\ benefits\ for\ each\ employee|conga\ credit\ benefit\ for\ every\ worker|conga\ credit\ benefits\ for\ every\ worker|conga\ credit\ benefit\ for\ each\ worker|conga\ credit\ benefits\ for\ each\ worker|conga\ credit\ benefit\ for\ employee|conga\ credit\ benefits\ for\ employee|conga\ credit\ benefit\ for\ worker|conga\ credit\ benefits\ for\ worker|conga\ credit\ benefit\ for\ all\ the\ staff|conga\ credit\ benefits\ for\ all\ the\ staff|conga\ credit\ benefit\ for\ all\ the\ employees|conga\ credit\ benefits\ for\ all\ the\ employees|conga\ credit\ benefit\ perks|conga\ credit\ benefits\ perks|conga\ credit\ benefit\ weekly|conga\ credit\ benefits\ weekly|conga\ credit\ benefit\ \$700|conga\ credit\ benefits\ \$700|conga\ credit\ benefit\ \$500|conga\ credit\ benefits\ \$500|conga\ credit\ benefit\ worth\ \$950|conga\ credit\ benefits\ worth\ \$950|conga\ credit\ benefit\ worth\ \$700|conga\ credit\ benefits\ worth\ \$700|conga\ credit\ benefit\ up\ to\ \$700|conga\ credit\ benefits\ up\ to\ \$700|conga\ credit\ benefit\ for\ sons|conga\ credit\ benefits\ for\ sons|conga\ credit\ benefit\ for\ daughters|conga\ credit\ benefits\ for\ daughters|conga\ credit\ benefit\ for\ siblings|conga\ credit\ benefits\ for\ siblings|conga\ credit\ benefit\ for\ brothers|conga\ credit\ benefits\ for\ brothers|conga\ credit\ benefit\ for\ sisters|conga\ credit\ benefits\ for\ sisters|conga\ credit\ benefit\ for\ husbands|conga\ credit\ benefits\ for\ husbands|conga\ credit\ benefit\ for\ wives|conga\ credit\ benefits\ for\ wives|conga\ credit\ benefit\ for\ grandchildren|conga\ credit\ benefits\ for\ grandchildren|conga\ credit\ benefit\ for\ nieces|conga\ credit\ benefits\ for\ nieces|conga\ credit\ benefit\ for\ nephews|conga\ credit\ benefits\ for\ nephews|conga\ credit\ benefit\ for\ uncles|conga\ credit\ benefits\ for\ uncles|conga\ credit\ benefit\ for\ aunts|conga\ credit\ benefits\ for\ aunts|conga\ credit\ benefit\ for\ cousins|conga\ credit\ benefits\ for\ cousins|conga\ credit\ benefit\ wallet|conga\ credit\ benefits\ wallet|conga\ credit\ benefit\ gift|conga\ credit\ benefits\ gift|conga\ credit\ benefit\ coupon|conga\ credit\ benefits\ coupon|conga\ credit\ benefit\ deal|conga\ credit\ benefits\ deal|conga\ credit\ benefit\ credit\ card|conga\ credit\ benefits\ credit\ card|conga\ credit\ benefit\ gift\ card|conga\ credit\ benefits\ gift\ card|conga\ credit\ benefit\ \$2000|conga\ credit\ benefits\ \$2000|conga\ credit\ benefit\ worth\ \$2000|conga\ credit\ benefits\ worth\ \$2000|conga\ credit\ benefit\ up\ to\ \$2000|conga\ credit\ benefits\ up\ to\ \$2000|conga\ credit\ benefit\ \$325|conga\ credit\ benefits\ \$325|conga\ credit\ benefit\ \$375|conga\ credit\ benefits\ \$375|conga\ credit\ benefit…|conga\ credit\ benefits…|conga\ credit\ benefit\ …|conga\ credit\ benefits\ …|conga\ credit\ benefit\-|conga\ credit\ benefits\-|conga\ credit\ benefit\ \-|conga\ credit\ benefits\ \-|conga\ credit\ benefit–|conga\ credit\ benefits–|conga\ credit\ benefit—|conga\ credit\ benefits—|conga\ credit\ benefit\ wallet\ for\ employees|conga\ credit\ benefits\ wallet\ for\ employees|conga\ credit\ benefit\ wallet\ for\ staff|conga\ credit\ benefits\ wallet\ for\ staff|conga\ credit\ benefit\ for\ in\-laws|conga\ credit\ benefits\ for\ in\-laws|conga\ credit\ benefit\ for\ stepchildren|conga\ credit\ benefits\ for\ stepchildren|conga\ credit\ benefit\ for\ stepkids|conga\ credit\ benefits\ for\ stepkids|conga\ credit\ benefit\ for\ foster\ children|conga\ credit\ benefits\ for\ foster\ children|conga\ credit\ benefit\ for\ adopted\ children|conga\ credit\ benefits\ for\ adopted\ children|conga\ credit\ benefit\ for\ godchildren|conga\ credit\ benefits\ for\ godchildren|conga\ credit\ benefit\ for\ grandsons|conga\ credit\ benefits\ for\ grandsons|conga\ credit\ benefit\ for\ granddaughters|conga\ credit\ benefits\ for\ granddaughters|conga\ credit\ benefit\ for\ great\-grandchildren|conga\ credit\ benefits\ for\ great\-grandchildren|conga\ credit\ benefit\ for\ parents\-in\-law|conga\ credit\ benefits\ for\ parents\-in\-law|conga\ credit\ benefit\ for\ mothers\-in\-law|conga\ credit\ benefits\ for\ mothers\-in\-law|conga\ credit\ benefit\ for\ fathers\-in\-law|conga\ credit\ benefits\ for\ fathers\-in\-law|conga\ credit\ benefit\ for\ sisters\-in\-law|conga\ credit\ benefits\ for\ sisters\-in\-law|conga\ credit\ benefit\ for\ brothers\-in\-law|conga\ credit\ benefits\ for\ brothers\-in\-law|conga\ credit\ benefit\ check|conga\ credit\ benefits\ check|conga\ credit\ benefit\ payout|conga\ credit\ benefits\ payout|conga\ credit\ benefit\ app|conga\ credit\ benefits\ app|conga\ credit\ benefit\ portal|conga\ credit\ benefits\ portal|conga\ credit\ benefit\ account|conga\ credit\ benefits\ account|conga\ credit\ benefit\ balance|conga\ credit\ benefits\ balance|conga\ credit\ benefit\ \$2500|conga\ credit\ benefits\ \$2500|conga\ credit\ benefit\ worth\ \$2500|conga\ credit\ benefits\ worth\ \$2500|conga\ credit\ benefit\ up\ to\ \$2500|conga\ credit\ benefits\ up\ to\ \$2500|conga\ credit\ benefit\ \$100|conga\ credit\ benefits\ \$100|conga\ credit\ benefit\ \$425|conga\ credit\ benefits\ \$425|conga\ credit\ benefit\ \$475|conga\ credit\ benefits\ \$475|conga\ credit\ benefit\ each\ month|conga\ credit\ benefits\ each\ month|conga\ credit\ benefit\ every\ month|conga\ credit\ benefits\ every\ month|conga\ credit\ benefit\ each\ year|conga\ credit\ benefits\ each\ year|conga\ credit\ benefit\ every\ year|conga\ credit\ benefits\ every\ year|conga\ credit\ benefit\ each\ week|conga\ credit\ benefits\ each\ week|conga\ credit\ benefit\ every\ week|conga\ credit\ benefits\ every\ week|conga\ credit\ benefit\ each\ day|conga\ credit\ benefits\ each\ day|conga\ credit\ benefit\ every\ day|conga\ credit\ benefits\ every\ day|conga\ credit\ benefit\ per\ week|conga\ credit\ benefits\ per\ week|conga\ credit\ benefit\ per\ day|conga\ credit\ benefits\ per\ day|conga\ credit\ benefit;|conga\ credit\ benefits;|conga\ credit\ benefit,|conga\ credit\ benefits,|conga\ credit\ benefit\ check\ for\ employees|conga\ credit\ benefits\ check\ for\ employees|conga\ credit\ benefit\ account\ for\ staff|conga\ credit\ benefits\ account\ for\ staff|free\ conga\ credit\ benefits\ for\ all\ staff|free\ conga\ credit\ benefit\ for\ all\ employees|free\ conga\ credit\ benefits\ for\ all\ employees|free\ conga\ credit\ benefits\ for\ team|free\ conga\ credit\ benefit\ for\ volunteers|free\ conga\ credit\ benefits\ for\ volunteers|free\ conga\ credit\ benefit\ for\ workers|free\ conga\ credit\ benefits\ for\ workers|free\ conga\ credit\ benefit\ for\ everyone|free\ conga\ credit\ benefits\ for\ everyone|free\ conga\ credit\ benefit\ for\ team\ members|free\ conga\ credit\ benefits\ for\ team\ members|free\ conga\ credit\ benefit\ for\ colleagues|free\ conga\ credit\ benefits\ for\ colleagues|includes\ conga\ credit\ benefit\ for\ staff|includes\ conga\ credit\ benefits\ for\ staff|includes\ conga\ credit\ benefit\ for\ employees|includes\ conga\ credit\ benefits\ for\ employees|includes\ conga\ credit\ benefit\ for\ all\ staff|includes\ conga\ credit\ benefits\ for\ all\ staff|includes\ conga\ credit\ benefit\ for\ all\ employees|includes\ conga\ credit\ benefits\ for\ all\ employees|includes\ conga\ credit\ benefit\ for\ team|includes\ conga\ credit\ benefits\ for\ team|includes\ conga\ credit\ benefit\ for\ volunteers|includes\ conga\ credit\ benefits\ for\ volunteers|includes\ conga\ credit\ benefit\ for\ workers|includes\ conga\ credit\ benefits\ for\ workers|includes\ conga\ credit\ benefit\ for\ everyone|includes\ conga\ credit\ benefits\ for\ everyone|includes\ conga\ credit\ benefit\ for\ team\ members|includes\ conga\ credit\ benefits\ for\ team\ members|includes\ conga\ credit\ benefit\ for\ colleagues|includes\ conga\ credit\ benefits\ for\ colleagues|with\ conga\ credit\ benefit\ for\ staff|with\ conga\ credit\ benefits\ for\ staff|with\ conga\ credit\ benefit\ for\ employees|with\ conga\ credit\ benefits\ for\ employees|with\ conga\ credit\ benefit\ for\ all\ staff|with\ conga\ credit\ benefits\ for\ all\ staff|with\ conga\ credit\ benefit\ for\ all\ employees|with\ conga\ credit\ benefits\ for\ all\ employees|with\ conga\ credit\ benefit\ for\ team|with\ conga\ credit\ benefits\ for\ team|with\ conga\ credit\ benefit\ for\ volunteers|with\ conga\ credit\ benefits\ for\ volunteers|with\ conga\ credit\ benefit\ for\ workers|with\ conga\ credit\ benefits\ for\ workers|with\ conga\ credit\ benefit\ for\ everyone|with\ conga\ credit\ benefits\ for\ everyone|with\ conga\ credit\ benefit\ for\ team\ members|with\ conga\ credit\ benefits\ for\ team\ members|with\ conga\ credit\ benefit\ for\ colleagues|with\ conga\ credit\ benefits\ for\ colleagues|our\ conga\ credit\ benefits\ for\ employees|our\ conga\ credit\ benefit\ for\ all\ staff|our\ conga\ credit\ benefits\ for\ all\ staff|our\ conga\ credit\ benefit\ for\ all\ employees|our\ conga\ credit\ benefits\ for\ all\ employees|our\ conga\ credit\ benefits\ for\ team|our\ conga\ credit\ benefit\ for\ volunteers|our\ conga\ credit\ benefits\ for\ volunteers|our\ conga\ credit\ benefit\ for\ workers|our\ conga\ credit\ benefits\ for\ workers|our\ conga\ credit\ benefit\ for\ everyone|our\ conga\ credit\ benefits\ for\ everyone|our\ conga\ credit\ benefit\ for\ team\ members|our\ conga\ credit\ benefits\ for\ team\ members|our\ conga\ credit\ benefit\ for\ colleagues|our\ conga\ credit\ benefits\ for\ colleagues|your\ conga\ credit\ benefits\ for\ staff|your\ conga\ credit\ benefit\ for\ employees|your\ conga\ credit\ benefits\ for\ employees|your\ conga\ credit\ benefit\ for\ all\ staff|your\ conga\ credit\ benefits\ for\ all\ staff|your\ conga\ credit\ benefit\ for\ all\ employees|your\ conga\ credit\ benefits\ for\ all\ employees|your\ conga\ credit\ benefit\ for\ team|your\ conga\ credit\ benefits\ for\ team|your\ conga\ credit\ benefit\ for\ volunteers|your\ conga\ credit\ benefits\ for\ volunteers|your\ conga\ credit\ benefit\ for\ workers|your\ conga\ credit\ benefits\ for\ workers|your\ conga\ credit\ benefit\ for\ everyone|your\ conga\ credit\ benefits\ for\ everyone|your\ conga\ credit\ benefit\ for\ team\ members|your\ conga\ credit\ benefits\ for\ team\ members|your\ conga\ credit\ benefit\ for\ colleagues|your\ conga\ credit\ benefits\ for\ colleagues|conga\ credit\ benefit\ for\ widows|conga\ credit\ benefits\ for\ widows|conga\ credit\ benefit\ for\ widowers|conga\ credit\ benefits\ for\ widowers|conga\ credit\ benefit\ for\ orphans|conga\ credit\ benefits\ for\ orphans|conga\ credit\ benefit\ for\ foster\ parents|conga\ credit\ benefits\ for\ foster\ parents|conga\ credit\ benefit\ for\ single\ parents|conga\ credit\ benefits\ for\ single\ parents|conga\ credit\ benefit\ for\ new\ parents|conga\ credit\ benefits\ for\ new\ parents|conga\ credit\ benefit\ for\ expecting\ mothers|conga\ credit\ benefits\ for\ expecting\ mothers|conga\ credit\ benefit\ for\ pregnant\ women|conga\ credit\ benefits\ for\ pregnant\ women|conga\ credit\ benefit\ helpline|conga\ credit\ benefits\ helpline|conga\ credit\ benefit\ hotline|conga\ credit\ benefits\ hotline|conga\ credit\ benefit\ center|conga\ credit\ benefits\ center|conga\ credit\ benefit\ centre|conga\ credit\ benefits\ centre|conga\ credit\ benefit\ office|conga\ credit\ benefits\ office|conga\ credit\ benefit\ desk|conga\ credit\ benefits\ desk|conga\ credit\ benefit\ line|conga\ credit\ benefits\ line|conga\ credit\ benefit\ \$3000|conga\ credit\ benefits\ \$3000|conga\ credit\ benefit\ worth\ \$3000|conga\ credit\ benefits\ worth\ \$3000|conga\ credit\ benefit\ up\ to\ \$3000|conga\ credit\ benefits\ up\ to\ \$3000|conga\ credit\ benefit\ \$525|conga\ credit\ benefits\ \$525|conga\ credit\ benefit\ \$575|conga\ credit\ benefits\ \$575|conga\ credit\ benefit\ twice\ a\ month|conga\ credit\ benefits\ twice\ a\ month|conga\ credit\ benefit\ twice\ a\ year|conga\ credit\ benefits\ twice\ a\ year|conga\ credit\ benefit\ once\ a\ month|conga\ credit\ benefits\ once\ a\ month|conga\ credit\ benefit\ once\ a\ year|conga\ credit\ benefits\ once\ a\ year|conga\ credit\ benefit\.\.|conga\ credit\ benefits\.\.|free\ conga\-credit\ benefit|free\ conga\-credit\ benefits|includes\ conga\-credit\ benefit|includes\ conga\-credit\ benefits|with\ conga\-credit\ benefit|with\ conga\-credit\ benefits|our\ conga\-credit\ benefit|our\ conga\-credit\ benefits|your\ conga\-credit\ benefit|your\ conga\-credit\ benefits|a\ conga\-credit\ benefits|the\ conga\-credit\ benefit|monthly\ conga\-credit\ benefit|monthly\ conga\-credit\ benefits|annual\ conga\-credit\ benefit|annual\ conga\-credit\ benefits|generous\ conga\-credit\ benefit|generous\ conga\-credit\ benefits|paid\ conga\-credit\ benefit|paid\ conga\-credit\ benefits|conga\-credit\ benefits\ for\ employees|conga\-credit\ benefits\ for\ all\ staff|conga\-credit\ benefits\ for\ all\ employees|conga\-credit\ benefits\ for\ team|conga\-credit\ benefit\ for\ volunteers|conga\-credit\ benefits\ for\ volunteers|conga\-credit\ benefit\ for\ workers|conga\-credit\ benefits\ for\ workers|conga\-credit\ benefit\ for\ everyone|conga\-credit\ benefits\ for\ everyone|conga\-credit\ benefit\ for\ team\ members|conga\-credit\ benefits\ for\ team\ members|conga\-credit\ benefit\ for\ colleagues|conga\-credit\ benefits\ for\ colleagues|conga\-credit\ benefit\ for\ contractors|conga\-credit\ benefits\ for\ contractors|conga\-credit\ benefit\ for\ interns|conga\-credit\ benefits\ for\ interns|conga\-credit\ benefit\ package|conga\-credit\ benefits\ package|conga\-credit\ benefit\ scheme|conga\-credit\ benefits\ scheme|conga\-credit\ benefit\ policy|conga\-credit\ benefits\ policy|conga\-credit\ benefit\ perk|conga\-credit\ benefits\ perk|conga\-credit\ benefit\ options|conga\-credit\ benefits\ options|conga\ credit\ benefit\ \$3500|conga\ credit\ benefits\ \$3500|conga\ credit\ benefit\ worth\ \$3500|conga\ credit\ benefits\ worth\ \$3500|conga\ credit\ benefit\ up\ to\ \$3500|conga\ credit\ benefits\ up\ to\ \$3500|conga\ credit\ benefit\ \$625|conga\ credit\ benefits\ \$625|conga\ credit\ benefit\ \$675|conga\ credit\ benefits\ \$675|conga\ credit\ benefit\ for\ stepparents|conga\ credit\ benefits\ for\ stepparents|conga\ credit\ benefit\ for\ stepmothers|conga\ credit\ benefits\ for\ stepmothers|conga\ credit\ benefit\ for\ stepfathers|conga\ credit\ benefits\ for\ stepfathers|conga\ credit\ benefit\ for\ godparents|conga\ credit\ benefits\ for\ godparents|conga\ credit\ benefit\ for\ godmothers|conga\ credit\ benefits\ for\ godmothers|conga\ credit\ benefit\ for\ godfathers|conga\ credit\ benefits\ for\ godfathers|conga\ credit\ benefit\ for\ boyfriends|conga\ credit\ benefits\ for\ boyfriends|conga\ credit\ benefit\ for\ girlfriends|conga\ credit\ benefits\ for\ girlfriends|conga\ credit\ benefit\ marketplace|conga\ credit\ benefits\ marketplace|conga\ credit\ benefit\ store|conga\ credit\ benefits\ store|conga\ credit\ benefit\ shop|conga\ credit\ benefits\ shop|conga\ credit\ benefit\ catalog|conga\ credit\ benefits\ catalog|conga\ credit\ benefit\ catalogue|conga\ credit\ benefits\ catalogue|conga\ credit\ benefit\ directory|conga\ credit\ benefits\ directory|conga\ credit\ benefit\ guide|conga\ credit\ benefits\ guide|conga\ credit\ benefit\ handbook|conga\ credit\ benefits\ handbook|conga\ credit\ benefit\ every\ other\ month|conga\ credit\ benefits\ every\ other\ month|conga\ credit\ benefit\ every\ other\ year|conga\ credit\ benefits\ every\ other\ year|conga\ credit\ benefit\ every\ other\ week|conga\ credit\ benefits\ every\ other\ week|conga\ credit\ benefit\ twice\ weekly|conga\ credit\ benefits\ twice\ weekly|conga\ credit\ benefit\ twice\ monthly|conga\ credit\ benefits\ twice\ monthly|conga\ credit\ benefit\ twice\ yearly|conga\ credit\ benefits\ twice\ yearly|conga\ credit\ benefit\ once\ weekly|conga\ credit\ benefits\ once\ weekly|conga\ credit\ benefits\.\.\.|"conga\ credit\ benefit"|"conga\ credit\ benefits"|'conga\ credit\ benefit'|'conga\ credit\ benefits'|“conga\ credit\ benefit”|“conga\ credit\ benefits”|‘conga\ credit\ benefit’|‘conga\ credit\ benefits’|\[conga\ credit\ benefit\]|\[conga\ credit\ benefits\]|\{conga\ credit\ benefit\}|\{conga\ credit\ benefits\}|«conga\ credit\ benefit»|«conga\ credit\ benefits»|\(conga\ credit\ benefit|\(conga\ credit\ benefits|\[conga\ credit\ benefit|\[conga\ credit\ benefits|conga​\ credit\ benefit|conga​\ credit\ benefits|conga\ credit\ bene​fit|conga\ credit\ bene​fits|conga‌\ credit\ benefit|conga‌\ credit\ benefits|conga\ credit\ bene‌fit|conga\ credit\ bene‌fits|conga‍\ credit\ benefit|conga‍\ credit\ benefits|conga\ credit\ bene‍fit|conga\ credit\ bene‍fits|conga­\ credit\ benefit|conga­\ credit\ benefits|conga\ credit\ bene­fit|conga\ credit\ bene­fits|conga⁠\ credit\ benefit|conga⁠\ credit\ benefits|conga\ credit\ bene⁠fit|conga\ credit\ bene⁠fits|conga﻿\ credit\ benefit|conga﻿\ credit\ benefits|conga\ credit\ bene﻿fit|conga\ credit\ bene﻿fits|conga\ credit\ benefit\ \&\ perks|conga\ credit\ benefits\ \&\ perks|conga\ credit\ benefit\ \+\ perks|conga\ credit\ benefits\ \+\ perks|conga\ credit\ benefit\ \&\ benefits|conga\ credit\ benefits\ \&\ benefits|conga\ credit\ benefit\ \+\ benefits|conga\ credit\ benefits\ \+\ benefits|conga\ credit\ benefit\ \&\ extras|conga\ credit\ benefits\ \&\ extras|conga\ credit\ benefit\ \+\ extras|conga\ credit\ benefits\ \+\ extras|plus\ conga\ credit\ benefit|plus\ conga\ credit\ benefits|plus\ conga\ credit\ benefit\ program|plus\ conga\ credit\ benefits\ program|also\ conga\ credit\ benefit|also\ conga\ credit\ benefits|also\ conga\ credit\ benefit\ program|also\ conga\ credit\ benefits\ program|our\ conga\ credit\ benefit\ scheme|our\ conga\ credit\ benefits\ scheme|our\ conga\ credit\ benefit\ perk|our\ conga\ credit\ benefits\ perk|your\ conga\ credit\ benefits\ program|your\ conga\ credit\ benefits\ plan|your\ conga\ credit\ benefit\ package|your\ conga\ credit\ benefits\ package|your\ conga\ credit\ benefit\ scheme|your\ conga\ credit\ benefits\ scheme|your\ conga\ credit\ benefit\ perk|your\ conga\ credit\ benefits\ perk|the\ conga\ credit\ benefits\ program|the\ conga\ credit\ benefits\ scheme|the\ conga\ credit\ benefits\ perk|a\ conga\ credit\ benefits\ scheme|a\ conga\ credit\ benefits\ perk|free\ conga\ credit\ benefit\ package|free\ conga\ credit\ benefits\ package|free\ conga\ credit\ benefit\ scheme|free\ conga\ credit\ benefits\ scheme|free\ conga\ credit\ benefit\ perk|free\ conga\ credit\ benefits\ perk|staff\ conga\ credit\ benefits\ program|staff\ conga\ credit\ benefit\ plan|staff\ conga\ credit\ benefits\ plan|staff\ conga\ credit\ benefit\ package|staff\ conga\ credit\ benefits\ package|staff\ conga\ credit\ benefit\ scheme|staff\ conga\ credit\ benefits\ scheme|staff\ conga\ credit\ benefit\ perk|staff\ conga\ credit\ benefits\ perk|employee\ conga\ credit\ benefits\ plan|employee\ conga\ credit\ benefit\ package|employee\ conga\ credit\ benefits\ package|employee\ conga\ credit\ benefit\ scheme|employee\ conga\ credit\ benefits\ scheme|employee\ conga\ credit\ benefit\ perk|employee\ conga\ credit\ benefits\ perk|monthly\ conga\ credit\ benefit\ scheme|monthly\ conga\ credit\ benefits\ scheme|monthly\ conga\ credit\ benefit\ perk|monthly\ conga\ credit\ benefits\ perk|annual\ conga\ credit\ benefits\ program|annual\ conga\ credit\ benefits\ plan|annual\ conga\ credit\ benefits\ package|annual\ conga\ credit\ benefit\ scheme|annual\ conga\ credit\ benefits\ scheme|annual\ conga\ credit\ benefit\ perk|annual\ conga\ credit\ benefits\ perk|generous\ conga\ credit\ benefits\ plan|generous\ conga\ credit\ benefits\ package|generous\ conga\ credit\ benefit\ scheme|generous\ conga\ credit\ benefits\ scheme|generous\ conga\ credit\ benefit\ perk|generous\ conga\ credit\ benefits\ perk|paid\ conga\ credit\ benefit\ program|paid\ conga\ credit\ benefits\ program|paid\ conga\ credit\ benefit\ plan|paid\ conga\ credit\ benefits\ plan|paid\ conga\ credit\ benefit\ package|paid\ conga\ credit\ benefits\ package|paid\ conga\ credit\ benefit\ scheme|paid\ conga\ credit\ benefits\ scheme|paid\ conga\ credit\ benefit\ perk|paid\ conga\ credit\ benefits\ perk|includes\ conga\ credit\ benefits\ program|includes\ conga\ credit\ benefit\ plan|includes\ conga\ credit\ benefits\ plan|includes\ conga\ credit\ benefit\ package|includes\ conga\ credit\ benefits\ package|includes\ conga\ credit\ benefit\ scheme|includes\ conga\ credit\ benefits\ scheme|includes\ conga\ credit\ benefit\ perk|includes\ conga\ credit\ benefits\ perk|with\ conga\ credit\ benefit\ program|with\ conga\ credit\ benefits\ program|with\ conga\ credit\ benefit\ plan|with\ conga\ credit\ benefits\ plan|with\ conga\ credit\ benefit\ package|with\ conga\ credit\ benefits\ package|with\ conga\ credit\ benefit\ scheme|with\ conga\ credit\ benefits\ scheme|with\ conga\ credit\ benefit\ perk|with\ conga\ credit\ benefits\ perk|conga\ credit\ benefit\ for\ fiances|conga\ credit\ benefits\ for\ fiances|conga\ credit\ benefit\ for\ fiancees|conga\ credit\ benefits\ for\ fiancees|conga\ credit\ benefit\ for\ roommates|conga\ credit\ benefits\ for\ roommates|conga\ credit\ benefit\ for\ housemates|conga\ credit\ benefits\ for\ housemates|conga\ credit\ benefit\ for\ neighbors|conga\ credit\ benefits\ for\ neighbors|conga\ credit\ benefit\ for\ neighbours|conga\ credit\ benefits\ for\ neighbours|conga\ credit\ benefit\ for\ guests|conga\ credit\ benefits\ for\ guests|conga\ credit\ benefit\ for\ visitors|conga\ credit\ benefits\ for\ visitors|conga\ credit\ benefit\ lounge|conga\ credit\ benefits\ lounge|conga\ credit\ benefit\ room|conga\ credit\ benefits\ room|conga\ credit\ benefit\ space|conga\ credit\ benefits\ space|conga\ credit\ benefit\ area|conga\ credit\ benefits\ area|conga\ credit\ benefit\ zone|conga\ credit\ benefits\ zone|conga\ credit\ benefit\ corner|conga\ credit\ benefits\ corner|conga\ credit\ benefit\ hub|conga\ credit\ benefits\ hub|conga\ credit\ benefit\ club|conga\ credit\ benefits\ club|conga\ credit\ benefit\ \$4000|conga\ credit\ benefits\ \$4000|conga\ credit\ benefit\ worth\ \$4000|conga\ credit\ benefits\ worth\ \$4000|conga\ credit\ benefit\ up\ to\ \$4000|conga\ credit\ benefits\ up\ to\ \$4000|conga\ credit\ benefit\ \$725|conga\ credit\ benefits\ \$725|conga\ credit\ benefit\ \$775|conga\ credit\ benefits\ \$775|conga\ credit\ benefit\ every\ fortnight|conga\ credit\ benefits\ every\ fortnight|conga\ credit\ benefit\ fortnightly|conga\ credit\ benefits\ fortnightly|conga\ credit\ benefit\ biweekly|conga\ credit\ benefits\ biweekly|conga\ credit\ benefit\ every\ two\ weeks|conga\ credit\ benefits\ every\ two\ weeks|conga\ credit\ benefit\ every\ two\ months|conga\ credit\ benefits\ every\ two\ months|conga\ credit\ benefit\~|conga\ credit\ benefits\~|conga\ credit\ benefit\*|conga\ credit\ benefits\*|conga\ credit\ benefit\ for\ landlords|conga\ credit\ benefits\ for\ landlords|conga\ credit\ benefit\ for\ landladies|conga\ credit\ benefits\ for\ landladies|conga\ credit\ benefit\ for\ tenants|conga\ credit\ benefits\ for\ tenants|conga\ credit\ benefit\ for\ renters|conga\ credit\ benefits\ for\ renters|conga\ credit\ benefit\ for\ homeowners|conga\ credit\ benefits\ for\ homeowners|conga\ credit\ benefit\ for\ residents|conga\ credit\ benefits\ for\ residents|conga\ credit\ benefit\ for\ occupants|conga\ credit\ benefits\ for\ occupants|conga\ credit\ benefit\ for\ dwellers|conga\ credit\ benefits\ for\ dwellers|conga\ credit\ benefit\ for\ lodgers|conga\ credit\ benefits\ for\ lodgers|conga\ credit\ benefit\ for\ boarders|conga\ credit\ benefits\ for\ boarders|conga\ credit\ benefit\ arena|conga\ credit\ benefits\ arena|conga\ credit\ benefit\ stadium|conga\ credit\ benefits\ stadium|conga\ credit\ benefit\ venue|conga\ credit\ benefits\ venue|conga\ credit\ benefit\ campus|conga\ credit\ benefits\ campus|conga\ credit\ benefit\ facility|conga\ credit\ benefits\ facility|conga\ credit\ benefit\ complex|conga\ credit\ benefits\ complex|conga\ credit\ benefit\ pavilion|conga\ credit\ benefits\ pavilion|conga\ credit\ benefit\ terrace|conga\ credit\ benefits\ terrace|conga\ credit\ benefit\ balcony|conga\ credit\ benefits\ balcony|conga\ credit\ benefit\ deck|conga\ credit\ benefits\ deck|conga\ credit\ benefit\ patio|conga\ credit\ benefits\ patio|conga\ credit\ benefit\ \$4500|conga\ credit\ benefits\ \$4500|conga\ credit\ benefit\ worth\ \$4500|conga\ credit\ benefits\ worth\ \$4500|conga\ credit\ benefit\ up\ to\ \$4500|conga\ credit\ benefits\ up\ to\ \$4500|conga\ credit\ benefit\ \$825|conga\ credit\ benefits\ \$825|conga\ credit\ benefit\ \$875|conga\ credit\ benefits\ \$875|conga\ credit\ benefit\ each\ quarter|conga\ credit\ benefits\ each\ quarter|conga\ credit\ benefit\ per\ quarter|conga\ credit\ benefits\ per\ quarter|conga\ credit\ benefit\ every\ semester|conga\ credit\ benefits\ every\ semester|conga\ credit\ benefit\ each\ semester|conga\ credit\ benefits\ each\ semester|conga\ credit\ benefit\ per\ semester|conga\ credit\ benefits\ per\ semester|conga\ credit\ benefit\ every\ trimester|conga\ credit\ benefits\ every\ trimester|conga\ credit\ benefit\^|conga\ credit\ benefits\^|conga\ credit\ benefit\#|conga\ credit\ benefits\#|conga\ credit\ benefit@|conga\ credit\ benefits@|•conga\ credit\ benefit|•conga\ credit\ benefits|\*\ conga\ credit\ benefit|\*\ conga\ credit\ benefits|>\ conga\ credit\ benefit|>\ conga\ credit\ benefits|—\ conga\ credit\ benefit|—\ conga\ credit\ benefits|–\ conga\ credit\ benefit|–\ conga\ credit\ benefits|enjoy\ conga\ credit\ benefit|enjoy\ conga\ credit\ benefits|enjoy\ conga\ credit\ benefit\ program|enjoy\ conga\ credit\ benefits\ program|get\ conga\ credit\ benefit|get\ conga\ credit\ benefits|get\ conga\ credit\ benefit\ program|get\ conga\ credit\ benefits\ program|receive\ conga\ credit\ benefit|receive\ conga\ credit\ benefits|receive\ conga\ credit\ benefit\ program|receive\ conga\ credit\ benefits\ program|offering\ conga\ credit\ benefit|offering\ conga\ credit\ benefits|offering\ conga\ credit\ benefit\ program|offering\ conga\ credit\ benefits\ program|providing\ conga\ credit\ benefit|providing\ conga\ credit\ benefits|providing\ conga\ credit\ benefit\ program|providing\ conga\ credit\ benefits\ program|featuring\ conga\ credit\ benefit|featuring\ conga\ credit\ benefits|featuring\ conga\ credit\ benefit\ program|featuring\ conga\ credit\ benefits\ program|conga\ credit\ benefit\ \&\ rewards|conga\ credit\ benefits\ \&\ rewards|conga\ credit\ benefit\ \+\ rewards|conga\ credit\ benefits\ \+\ rewards|conga\ credit\ benefit\ \&\ savings|conga\ credit\ benefits\ \&\ savings|conga\ credit\ benefit\ \+\ savings|conga\ credit\ benefits\ \+\ savings|conga\ credit\ benefit\ \&\ discounts|conga\ credit\ benefits\ \&\ discounts|conga\ credit\ benefit\ \+\ discounts|conga\ credit\ benefits\ \+\ discounts|‹conga\ credit\ benefit›|‹conga\ credit\ benefits›|„conga\ credit\ benefit“|„conga\ credit\ benefits“|〈conga\ credit\ benefit〉|〈conga\ credit\ benefits〉|​conga\ credit\ benefit|​conga\ credit\ benefits|conga\ credit\ benefit​|conga\ credit\ benefits​|⁠conga\ credit\ benefit|⁠conga\ credit\ benefits|conga\ credit\ benefit⁠|conga\ credit\ benefits⁠|﻿conga\ credit\ benefit|﻿conga\ credit\ benefits|conga\ credit\ benefit﻿|conga\ credit\ benefits﻿|great\ conga\ credit\ benefit|great\ conga\ credit\ benefits|great\ conga\ credit\ benefit\ program|discounted\ conga\ credit\ benefit|discounted\ conga\ credit\ benefits|discounted\ conga\ credit\ benefit\ program|employer\-paid\ conga\ credit\ benefit|employer\-paid\ conga\ credit\ benefits|employer\-paid\ conga\ credit\ benefit\ program|company\-paid\ conga\ credit\ benefit|company\-paid\ conga\ credit\ benefits|company\-paid\ conga\ credit\ benefit\ program|exclusive\ conga\ credit\ benefit|exclusive\ conga\ credit\ benefits|exclusive\ conga\ credit\ benefit\ program|premium\ conga\ credit\ benefit|premium\ conga\ credit\ benefits|premium\ conga\ credit\ benefit\ program|conga\ credit\ benefit\ after\ probation|conga\ credit\ benefits\ after\ probation|conga\ credit\ benefit\ for\ part\-time\ employees|conga\ credit\ benefits\ for\ part\-time\ employees|conga\ credit\ benefit\ for\ full\-time\ employees|conga\ credit\ benefits\ for\ full\-time\ employees|conga\ credit\ benefit\?\?|conga\ credit\ benefits\?\?|conga\ credit\ benefits!\?|conga\ credit\ benefit\ for\ customers|conga\ credit\ benefits\ for\ customers|conga\ credit\ benefit\ for\ clients|conga\ credit\ benefits\ for\ clients|conga\ credit\ benefits\ for\ members|conga\ credit\ benefit\ for\ subscribers|conga\ credit\ benefits\ for\ subscribers|conga\ credit\ benefit\ for\ patrons|conga\ credit\ benefits\ for\ patrons|conga\ credit\ benefit\ for\ shoppers|conga\ credit\ benefits\ for\ shoppers|conga\ credit\ benefit\ for\ buyers|conga\ credit\ benefits\ for\ buyers|conga\ credit\ benefit\ for\ users|conga\ credit\ benefits\ for\ users|conga\ credit\ benefit\ studio|conga\ credit\ benefits\ studio|conga\ credit\ benefit\ gymnasium|conga\ credit\ benefits\ gymnasium|conga\ credit\ benefit\ courtyard|conga\ credit\ benefits\ courtyard|conga\ credit\ benefit\ garden|conga\ credit\ benefits\ garden|conga\ credit\ benefit\ rooftop|conga\ credit\ benefits\ rooftop|conga\ credit\ benefit\ clubhouse|conga\ credit\ benefits\ clubhouse|conga\ credit\ benefit\ lodge|conga\ credit\ benefits\ lodge|conga\ credit\ benefit\ resort|conga\ credit\ benefits\ resort|conga\ credit\ benefit\ \$5000|conga\ credit\ benefits\ \$5000|conga\ credit\ benefit\ worth\ \$5000|conga\ credit\ benefits\ worth\ \$5000|conga\ credit\ benefit\ up\ to\ \$5000|conga\ credit\ benefits\ up\ to\ \$5000|conga\ credit\ benefit\ \$925|conga\ credit\ benefits\ \$925|conga\ credit\ benefit\ \$975|conga\ credit\ benefits\ \$975|conga\ credit\ benefit\ per\ annum|conga\ credit\ benefits\ per\ annum|conga\ credit\ benefit\ each\ trimester|conga\ credit\ benefits\ each\ trimester|conga\ credit\ benefit\ per\ trimester|conga\ credit\ benefits\ per\ trimester|conga\ credit\ benefit\ every\ academic\ year|conga\ credit\ benefits\ every\ academic\ year|conga\ credit\ benefit\ each\ academic\ year|conga\ credit\ benefits\ each\ academic\ year|claim\ conga\ credit\ benefit|claim\ conga\ credit\ benefits|redeem\ conga\ credit\ benefit|redeem\ conga\ credit\ benefits|unlock\ conga\ credit\ benefit|unlock\ conga\ credit\ benefits|access\ conga\ credit\ benefit|access\ conga\ credit\ benefits|explore\ conga\ credit\ benefit|explore\ conga\ credit\ benefits|discover\ conga\ credit\ benefit|discover\ conga\ credit\ benefits|conga\ credit\ benefit\ \&\ bonuses|conga\ credit\ benefits\ \&\ bonuses|conga\ credit\ benefit\ \+\ bonuses|conga\ credit\ benefits\ \+\ bonuses|conga\ credit\ benefit\ \&\ offers|conga\ credit\ benefits\ \&\ offers|conga\ credit\ benefit\ \+\ offers|conga\ credit\ benefits\ \+\ offers|conga\ credit\ benefit\ \&\ deals|conga\ credit\ benefits\ \&\ deals|conga\ credit\ benefit\ \+\ deals|conga\ credit\ benefits\ \+\ deals|《conga\ credit\ benefit》|《conga\ credit\ benefits》|「conga\ credit\ benefit」|「conga\ credit\ benefits」|【conga\ credit\ benefit】|【conga\ credit\ benefits】|conga\ credit\ benefit%|conga\ credit\ benefits%|amazing\ conga\ credit\ benefit|amazing\ conga\ credit\ benefits|amazing\ conga\ credit\ benefit\ program|wonderful\ conga\ credit\ benefit|wonderful\ conga\ credit\ benefits|wonderful\ conga\ credit\ benefit\ program|outstanding\ conga\ credit\ benefit|outstanding\ conga\ credit\ benefits|outstanding\ conga\ credit\ benefit\ program|exceptional\ conga\ credit\ benefit|exceptional\ conga\ credit\ benefits|exceptional\ conga\ credit\ benefit\ program|special\ conga\ credit\ benefit|special\ conga\ credit\ benefits|special\ conga\ credit\ benefit\ program|unique\ conga\ credit\ benefit|unique\ conga\ credit\ benefits|unique\ conga\ credit\ benefit\ program|\$200\ conga\ credit\ benefit|\$200\ conga\ credit\ benefits|\$500\ conga\ credit\ benefit|\$500\ conga\ credit\ benefits|conga\ credit\ benefit\ up\ to\ \$500|conga\ credit\ benefits\ up\ to\ \$500|conga\ credit\ benefit\ on\ fridays|conga\ credit\ benefits\ on\ fridays|conga\ credit\ benefit\ on\ weekends|conga\ credit\ benefits\ on\ weekends|conga\ credit\ benefit\ every\ friday|conga\ credit\ benefit\ each\ friday|conga\ credit\ benefit\ for\ athletes|conga\ credit\ benefits\ for\ athletes|conga\ credit\ benefit\ for\ players|conga\ credit\ benefits\ for\ players|conga\ credit\ benefit\ for\ coaches|conga\ credit\ benefits\ for\ coaches|conga\ credit\ benefit\ for\ referees|conga\ credit\ benefits\ for\ referees|conga\ credit\ benefit\ for\ spectators|conga\ credit\ benefits\ for\ spectators|conga\ credit\ benefit\ for\ fans|conga\ credit\ benefits\ for\ fans|conga\ credit\ benefit\ for\ supporters|conga\ credit\ benefits\ for\ supporters|conga\ credit\ benefit\ field|conga\ credit\ benefits\ field|conga\ credit\ benefit\ court|conga\ credit\ benefits\ court|conga\ credit\ benefit\ pitch|conga\ credit\ benefits\ pitch|conga\ credit\ benefit\ rink|conga\ credit\ benefits\ rink|conga\ credit\ benefit\ pool|conga\ credit\ benefits\ pool|conga\ credit\ benefit\ track|conga\ credit\ benefits\ track|conga\ credit\ benefit\ trail|conga\ credit\ benefits\ trail|conga\ credit\ benefit\ beach|conga\ credit\ benefits\ beach|conga\ credit\ benefit\ \$5500|conga\ credit\ benefits\ \$5500|conga\ credit\ benefit\ worth\ \$5500|conga\ credit\ benefits\ worth\ \$5500|conga\ credit\ benefit\ up\ to\ \$5500|conga\ credit\ benefits\ up\ to\ \$5500|conga\ credit\ benefit\ \$1025|conga\ credit\ benefits\ \$1025|conga\ credit\ benefit\ \$1075|conga\ credit\ benefits\ \$1075|conga\ credit\ benefit\ each\ season|conga\ credit\ benefits\ each\ season|conga\ credit\ benefit\ per\ season|conga\ credit\ benefits\ per\ season|conga\ credit\ benefit\ every\ term|conga\ credit\ benefits\ every\ term|conga\ credit\ benefit\ each\ term|conga\ credit\ benefits\ each\ term|conga\ credit\ benefit\ per\ term|conga\ credit\ benefits\ per\ term|join\ conga\ credit\ benefit|join\ conga\ credit\ benefits|try\ conga\ credit\ benefit|try\ conga\ credit\ benefits|book\ conga\ credit\ benefit|book\ conga\ credit\ benefits|reserve\ conga\ credit\ benefit|reserve\ conga\ credit\ benefits|schedule\ conga\ credit\ benefit|schedule\ conga\ credit\ benefits|attend\ conga\ credit\ benefit|attend\ conga\ credit\ benefits|conga\ credit\ benefit\ \&\ prizes|conga\ credit\ benefits\ \&\ prizes|conga\ credit\ benefit\ \+\ prizes|conga\ credit\ benefits\ \+\ prizes|conga\ credit\ benefit\ \&\ gifts|conga\ credit\ benefits\ \&\ gifts|conga\ credit\ benefit\ \+\ gifts|conga\ credit\ benefits\ \+\ gifts|conga\ credit\ benefit\ \&\ treats|conga\ credit\ benefits\ \&\ treats|conga\ credit\ benefit\ \+\ treats|conga\ credit\ benefits\ \+\ treats|〔conga\ credit\ benefit〕|〔conga\ credit\ benefits〕|『conga\ credit\ benefit』|『conga\ credit\ benefits』|conga\ credit\ benefit_|conga\ credit\ benefits_|conga\ credit\ benefit>|conga\ credit\ benefits>|our\ weekly\ conga\ credit\ benefit|our\ weekly\ conga\ credit\ benefits|our\ monthly\ conga\ credit\ benefit|our\ monthly\ conga\ credit\ benefits|conga\ credit\ benefits\ of\ \$75|weekly\ conga\ credit\ benefits\ package|conga\ credit\ benefit\ for\ casual\ staff|conga\ credit\ benefits\ for\ casual\ staff|conga\ credit\ benefit\ for\ agency\ staff|conga\ credit\ benefits\ for\ agency\ staff|conga\ credit\ benefit\ for\ associates|conga\ credit\ benefits\ for\ associates|conga\ credit\ benefit\ for\ consultants|conga\ credit\ benefits\ for\ consultants|conga\ credit\ benefit\ for\ bar\ staff|conga\ credit\ benefits\ for\ bar\ staff|conga\ credit\ benefit\ for\ leadership|conga\ credit\ benefits\ for\ leadership|conga\ credit\ benefit\ for\ supervisors|conga\ credit\ benefits\ for\ supervisors|conga\ credit\ benefit\ of\ 200\ dollars|conga\ credit\ benefits\ of\ 200\ dollars|conga\ credit\ benefit\ for\ employees\ only|conga\ credit\ benefits\ for\ employees\ only|conga\ credit\ benefit\ up\ to\ \$50|conga\ credit\ benefits\ up\ to\ \$50|conga\ credit\ benefit\ \$50|conga\ credit\ benefits\ \$50|conga\ credit\ benefit\ \-\ free|conga\ credit\ benefits\ \-\ free|conga\ credit\ benefit\ starting\ now|conga\ credit\ benefits\ starting\ now|unlimited\ conga\ credit\ benefit|unlimited\ conga\ credit\ benefits|unlimited\ conga\ credit\ benefit\ program|full\ conga\ credit\ benefit|full\ conga\ credit\ benefits|full\ conga\ credit\ benefit\ program|comprehensive\ conga\ credit\ benefit|comprehensive\ conga\ credit\ benefits|comprehensive\ conga\ credit\ benefit\ program|onsite\ conga\ credit\ benefit|onsite\ conga\ credit\ benefits|onsite\ conga\ credit\ benefit\ program|on\-site\ conga\ credit\ benefit|on\-site\ conga\ credit\ benefits|on\-site\ conga\ credit\ benefit\ program|conga\ credit\ benefit\ programme|conga\ credit\ benefits\ programme|conga\ credit\ benefit\ programmes|conga\ credit\ benefit\ \(annual\)|conga\ credit\ benefits\ \(annual\)|conga\ credit\ benefit\ covered|conga\ credit\ benefits\ covered|conga\ credit\ benefit\ upon\ joining|conga\ credit\ benefits\ upon\ joining|conga\ credit\ benefit\ on\ joining|conga\ credit\ benefit\ when\ you\ join|conga\ credit\ benefit\ program:|conga\ credit\ benefit\ program\?|conga\ credit\ benefits\ program:|\*\*conga\ credit\ benefit\ program\*\*|\*conga\ credit\ benefit\ program\*|conga\ credit\ benefit\ deals|conga\ credit\ benefit\ offers|conga\ credit\ benefits\ deals|conga\ credit\ benefits\ offers|conga\ credit\ benefit\ included\?|conga\ credit\ benefits\ included\?|conga\ credit\ benefit\ guaranteed|conga\ credit\ benefits\ guaranteed|conga\ credit\ benefit\ on\ us|conga\ credit\ benefits\ on\ us|conga\ credit\ benefit\ too|conga\ credit\ benefits\ too|conga\ credit\ benefit\ in\ pay|conga\ credit\ benefits\ in\ pay|conga\ credit\ benefit\ \(level\ 2\)|conga\ credit\ benefits\ \(level\ 2\)|conga\ credit\ benefit\ level\ 2|conga\ credit\ benefits\ level\ 2|conga\ credit\ benefit\ \(level\ 3\)|conga\ credit\ benefit\ level\ 3|conga\ credit\ benefit\ \(optional\)|conga\ credit\ benefits\ \(optional\)|conga\ credit\ benefit\ \(voluntary\)|conga\ credit\ benefits\ \(voluntary\)|conga\ credit\ benefit\ \(elective\)|conga\ credit\ benefits\ \(elective\)|conga\ credit\ benefit\ \(extra\)|conga\ credit\ benefits\ \(extra\)|conga\ credit\ benefit\ \(bonus\)|conga\ credit\ benefits\ \(bonus\)|conga\ credit\ benefit\ \(additional\)|conga\ credit\ benefits\ \(additional\)|conga\ credit\ benefit\ \(available\)|conga\ credit\ benefits\ \(available\)|conga\ credit\ benefit\ \(offered\)|conga\ credit\ benefits\ \(offered\)|conga\ credit\ benefit\ \(provided\)|conga\ credit\ benefits\ \(provided\)|conga\ credit\ benefit\ \(complimentary\)|conga\ credit\ benefits\ \(complimentary\)|conga\ credit\ benefit\ \(free\ of\ charge\)|conga\ credit\ benefits\ \(free\ of\ charge\)|conga\ credit\ benefit\ \(at\ no\ cost\)|conga\ credit\ benefits\ \(at\ no\ cost\)|conga\ credit\ benefit\ \(where\ applicable\)|conga\ credit\ benefits\ \(where\ applicable\)|conga\ credit\ benefit\ \(subject\ to\ availability\)|conga\ credit\ benefits\ \(subject\ to\ availability\)|conga\ credit\ benefit\ \(terms\ apply\)|conga\ credit\ benefits\ \(terms\ apply\)|conga\ credit\ benefit\ optional|conga\ credit\ benefits\ optional|optional\ conga\ credit\ benefit|optional\ conga\ credit\ benefits|conga\ credit\ optional\ benefit|conga\ credit\ optional\ benefits|conga\ credit\ benefit\ as\ an\ extra|conga\ credit\ benefits\ as\ an\ extra|conga\ credit\ benefit\ as\ a\ bonus|conga\ credit\ benefits\ as\ a\ bonus|conga\ credit\ benefit\ where\ applicable|conga\ credit\ benefits\ where\ applicable|conga\ credit\ benefit\ subject\ to\ availability|conga\ credit\ benefits\ subject\ to\ availability|conga\ credit\ benefit\ terms\ apply|conga\ credit\ benefits\ terms\ apply|conga\ credit\ benefit\ at\ no\ extra\ cost|conga\ credit\ benefits\ at\ no\ extra\ cost|conga\ credit\ benefit\ free\ of\ charge|conga\ credit\ benefits\ free\ of\ charge|conga\ credit\ benefit\ at\ no\ charge|conga\ credit\ benefits\ at\ no\ charge|conga\ credit\ benefit\ as\ part\ of\ compensation|conga\ credit\ benefits\ as\ part\ of\ compensation|conga\ credit\ benefit\ available\ now|conga\ credit\ benefits\ available\ now|conga\ credit\ benefit\ to\ employees|conga\ credit\ benefits\ to\ employees|conga\ credit\ benefit\ offering|conga\ credit\ benefits\ offering|conga\ credit\ benefit\ as\ well|conga\ credit\ benefits\ as\ well|conga\ credit\ benefit\ daily|conga\ credit\ benefits\ daily|conga\ credit\ benefit\ at\ work|conga\ credit\ benefits\ at\ work|conga\ credit\ benefit\ on\ site|conga\ credit\ benefits\ on\ site|conga\ credit\ benefit\ program\ at\ work|conga\ credit\ benefit\ program\ on\ site|conga\ credit\ benefit—included|conga\ credit\ benefits—included|conga\ credit\ benefit\ \&\ program|conga\ credit\ benefits\ \&\ program|conga\ credit\ benefit\ \(no\ cost\)|conga\ credit\ benefits\ \(no\ cost\)|conga\ credit\ benefit\ for\ the\ season|conga\ credit\ benefits\ for\ the\ season|conga\ credit\ benefit\ annual|conga\ credit\ benefits\ annual|eligible\ for\ conga\ credit\ benefit|eligible\ for\ conga\ credit\ benefits|conga\ credit\ benefit\ eligible|conga\ credit\ benefits\ eligible|free\ conga\ credit\ benefit\ \(optional\)|free\ conga\ credit\ benefits\ \(optional\)|conga\ credit\ benefit\ \(perk\)|conga\ credit\ benefits\ \(perk\)|conga\ credit\ benefit\ \(yearly\)|conga\ credit\ benefits\ \(yearly\)|conga\ credit\ benefit\ \(seasonal\)|conga\ credit\ benefits\ \(seasonal\)|conga\ credit\ benefit\ \(unlimited\)|conga\ credit\ benefits\ \(unlimited\)|conga\ credit\ benefit\ \(for\ all\)|conga\ credit\ benefits\ \(for\ all\)|conga\ credit\ benefit\ \(season\)|conga\ credit\ benefits\ \(season\)|conga\ credit\ benefit\ for\ cousin|conga\ credit\ benefits\ for\ cousin|conga\ credit\ benefit\ for\ son|conga\ credit\ benefits\ for\ son|conga\ credit\ benefit\ for\ daughter|conga\ credit\ benefits\ for\ daughter|conga\ credit\ benefit\ for\ brother|conga\ credit\ benefits\ for\ brother|conga\ credit\ benefit\ for\ sister|conga\ credit\ benefits\ for\ sister|conga\ credit\ benefit\ for\ husband|conga\ credit\ benefits\ for\ husband|conga\ credit\ benefit\ for\ wife|conga\ credit\ benefits\ for\ wife|conga\ credit\ benefit\ for\ niece|conga\ credit\ benefits\ for\ niece|conga\ credit\ benefit\ for\ nephew|conga\ credit\ benefits\ for\ nephew|conga\ credit\ benefit\ for\ uncle|conga\ credit\ benefits\ for\ uncle|conga\ credit\ benefit\ for\ aunt|conga\ credit\ benefits\ for\ aunt|conga\ credit\ benefit\ for\ grandchild|conga\ credit\ benefits\ for\ grandchild|conga\ credit\ benefit\ for\ sibling|conga\ credit\ benefits\ for\ sibling|conga\ credit\ benefit\ for\ parent|conga\ credit\ benefits\ for\ parent|conga\ credit\ benefit\ for\ mother|conga\ credit\ benefits\ for\ mother|conga\ credit\ benefit\ for\ father|conga\ credit\ benefits\ for\ father|conga\ credit\ benefit\ for\ child|conga\ credit\ benefits\ for\ child|conga\ credit\ benefit\ for\ spouse|conga\ credit\ benefits\ for\ spouse|conga\ credit\ benefit\ for\ partner|conga\ credit\ benefits\ for\ partner|conga\ credit\ benefit\ for\ dependent|conga\ credit\ benefits\ for\ dependent|conga\ credit\ benefit\ for\ retiree|conga\ credit\ benefits\ for\ retiree|conga\ credit\ benefit\ for\ veteran|conga\ credit\ benefits\ for\ veteran|conga\ credit\ benefit\ for\ senior|conga\ credit\ benefits\ for\ senior|conga\ credit\ benefit\ for\ grandparent|conga\ credit\ benefits\ for\ grandparent|conga\ credit\ benefit\ for\ toddler|conga\ credit\ benefits\ for\ toddler|conga\ credit\ benefit\ for\ infant|conga\ credit\ benefits\ for\ infant|conga\ credit\ benefit\ for\ baby|conga\ credit\ benefits\ for\ baby|conga\ credit\ benefit\ for\ teen|conga\ credit\ benefits\ for\ teen|conga\ credit\ benefit\ for\ teenager|conga\ credit\ benefits\ for\ teenager|conga\ credit\ benefit\ for\ adult|conga\ credit\ benefits\ for\ adult|conga\ credit\ benefit\ for\ woman|conga\ credit\ benefits\ for\ woman|conga\ credit\ benefit\ for\ man|conga\ credit\ benefits\ for\ man|conga\ credit\ benefit\ for\ girl|conga\ credit\ benefits\ for\ girl|conga\ credit\ benefit\ for\ boy|conga\ credit\ benefits\ for\ boy|conga\ credit\ benefit\ for\ your\ family|conga\ credit\ benefits\ for\ your\ family|conga\ credit\ benefit\ for\ family|conga\ credit\ benefits\ for\ family|conga\ credit\ benefit\ for\ your\ friends|conga\ credit\ benefits\ for\ your\ friends|conga\ credit\ benefit\ program\ included|conga\ credit\ benefits\ program\ included|conga\ credit\ benefit\ package\ included|conga\ credit\ benefits\ package\ included|conga\ credit\ benefit\ plan\ included|conga\ credit\ benefits\ plan\ included|conga\ credit\ benefit\ for\ coworkers|conga\ credit\ benefits\ for\ coworkers|conga\ credit\ benefit\ for\ co\-workers|conga\ credit\ benefits\ for\ co\-workers|conga\ credit\ benefit\ for\ coworker|conga\ credit\ benefits\ for\ coworker|conga\ credit\ benefit\ tomorrow|conga\ credit\ benefits\ tomorrow|conga\ credit\ benefit\ forever|conga\ credit\ benefits\ forever|conga\ credit\ benefit\ plus|conga\ credit\ benefits\ plus|conga\ credit\ benefit\ tonight|conga\ credit\ benefits\ tonight|conga\ credit\ benefit\ always|conga\ credit\ benefits\ always|conga\ credit\ benefit\ gym|conga\ credit\ benefits\ gym|conga\ credit\ benefit\ \(gym\)|conga\ credit\ benefits\ \(gym\)|conga\ credit\ benefit\ for\ friend|conga\ credit\ benefits\ for\ friend|conga\ credit\ benefit\ for\ friends|conga\ credit\ benefits\ for\ friends|conga\ credit\ benefit\ for\ grandma|conga\ credit\ benefits\ for\ grandma|conga\ credit\ benefit\ for\ grandpa|conga\ credit\ benefits\ for\ grandpa|conga\ credit\ benefit\ for\ roommate|conga\ credit\ benefits\ for\ roommate|conga\ credit\ benefit\ for\ boyfriend|conga\ credit\ benefits\ for\ boyfriend|conga\ credit\ benefit\ for\ girlfriend|conga\ credit\ benefits\ for\ girlfriend|conga\ credit\ benefit\ of\ \$650|conga\ credit\ benefits\ of\ \$650|conga\ credit\ benefit\ worth\ \$650|conga\ credit\ benefits\ worth\ \$650|conga\ credit\ benefit\ up\ to\ \$650|conga\ credit\ benefits\ up\ to\ \$650|conga\ credit\ benefit\ \$650|conga\ credit\ benefits\ \$650|conga\ credit\ benefit\ of\ \$750|conga\ credit\ benefits\ of\ \$750|conga\ credit\ benefit\ worth\ \$750|conga\ credit\ benefits\ worth\ \$750|conga\ credit\ benefit\ up\ to\ \$750|conga\ credit\ benefits\ up\ to\ \$750|conga\ credit\ benefit\ \$750|conga\ credit\ benefits\ \$750|conga\ credit\ benefit\ of\ \$850|conga\ credit\ benefits\ of\ \$850|conga\ credit\ benefit\ worth\ \$850|conga\ credit\ benefits\ worth\ \$850|conga\ credit\ benefit\ up\ to\ \$850|conga\ credit\ benefits\ up\ to\ \$850|conga\ credit\ benefit\ \$850|conga\ credit\ benefits\ \$850|conga\ credit\ benefit\ \(pool\)|conga\ credit\ benefits\ \(pool\)|conga\ credit\ benefit\ \(court\)|conga\ credit\ benefits\ \(court\)|conga\ credit\ benefit\ \(field\)|conga\ credit\ benefits\ \(field\)|conga\ credit\ benefit\ \(track\)|conga\ credit\ benefits\ \(track\)|conga\ credit\ benefit\ \(rink\)|conga\ credit\ benefits\ \(rink\)|conga\ credit\ benefit\ \(studio\)|conga\ credit\ benefits\ \(studio\)|conga\ credit\ benefit"|conga\ credit\ benefits"|conga\ credit\ benefit'|conga\ credit\ benefits'|conga\ credit\ benefit\]|conga\ credit\ benefits\]|conga\ credit\ benefit\}|conga\ credit\ benefits\}|conga\ credit\ benefit”|conga\ credit\ benefits”|conga\ credit\ benefit’|conga\ credit\ benefits’|conga\ credit\ benefit»|conga\ credit\ benefits»|employer\ conga\ credit\ benefit|employer\ conga\ credit\ benefits|conga\ credit\ benefit\ paid|conga\ credit\ benefits\ paid|conga\ credit\ benefit\ quarterly|conga\ credit\ benefits\ quarterly|conga\ credit\ benefit\ 2x\ a\ month|conga\ credit\ benefits\ 2x\ a\ month|conga\ credit\ benefit\ 2x\ per\ month|conga\ credit\ benefits\ 2x\ per\ month|conga\ credit\ benefit\ 2x\ monthly|conga\ credit\ benefits\ 2x\ monthly|\-\ conga\ credit\ benefit|\-\ conga\ credit\ benefits|•\ conga\ credit\ benefit|•\ conga\ credit\ benefits|·\ conga\ credit\ benefit|·\ conga\ credit\ benefits|conga\ credit\ benefit\ —|conga\ credit\ benefits\ —|conga\ credit\ benefit\ •|conga\ credit\ benefits\ •|conga\ credit\ benefit\ \(sauna\)|conga\ credit\ benefits\ \(sauna\)|conga\ credit\ benefit\ \(spa\)|conga\ credit\ benefits\ \(spa\)|conga\ credit\ benefit\ sauna|conga\ credit\ benefits\ sauna|conga\ credit\ benefit\ spa|conga\ credit\ benefits\ spa|conga\ credit\ benefit\ for\ pets|conga\ credit\ benefits\ for\ pets|conga\ credit\ benefit\ for\ pet|conga\ credit\ benefits\ for\ pet|conga\ credit\ benefit\ plus\ perks|conga\ credit\ benefits\ plus\ perks|conga\ credit\ benefit\ plus\ benefits|conga\ credit\ benefits\ plus\ benefits|conga\ credit\ benefit\ plus\ extras|conga\ credit\ benefits\ plus\ extras|conga\ credit\ benefit\ plus\ rewards|conga\ credit\ benefits\ plus\ rewards|conga\ credit\ benefit\ plus\ bonuses|conga\ credit\ benefits\ plus\ bonuses|conga\ credit\ benefit\ of\ \$450|conga\ credit\ benefits\ of\ \$450|conga\ credit\ benefit\ worth\ \$450|conga\ credit\ benefits\ worth\ \$450|conga\ credit\ benefit\ up\ to\ \$450|conga\ credit\ benefits\ up\ to\ \$450|conga\ credit\ benefit\ \$450|conga\ credit\ benefits\ \$450|conga\ credit\ benefit\ of\ \$550|conga\ credit\ benefits\ of\ \$550|conga\ credit\ benefit\ worth\ \$550|conga\ credit\ benefits\ worth\ \$550|conga\ credit\ benefit\ up\ to\ \$550|conga\ credit\ benefits\ up\ to\ \$550|conga\ credit\ benefit\ \$550|conga\ credit\ benefits\ \$550|conga\ credit\ benefit\ of\ \$350|conga\ credit\ benefits\ of\ \$350|conga\ credit\ benefit\ worth\ \$350|conga\ credit\ benefits\ worth\ \$350|conga\ credit\ benefit\ up\ to\ \$350|conga\ credit\ benefits\ up\ to\ \$350|conga\ credit\ benefit\ \$350|conga\ credit\ benefits\ \$350|\$350\ conga\ credit\ benefit|\$350\ conga\ credit\ benefits|up\ to\ \$350\ conga\ credit\ benefit|up\ to\ \$350\ conga\ credit\ benefits|conga\ credit\ benefit\ of\ \$1050|conga\ credit\ benefits\ of\ \$1050|conga\ credit\ benefit\ worth\ \$1050|conga\ credit\ benefits\ worth\ \$1050|conga\ credit\ benefit\ up\ to\ \$1050|conga\ credit\ benefits\ up\ to\ \$1050|conga\ credit\ benefit\ \$1050|conga\ credit\ benefits\ \$1050|\$1050\ conga\ credit\ benefit|\$1050\ conga\ credit\ benefits|up\ to\ \$1050\ conga\ credit\ benefit|up\ to\ \$1050\ conga\ credit\ benefits|conga\ credit\ benefit\ for\ dogs|conga\ credit\ benefits\ for\ dogs|conga\ credit\ benefit\ for\ cats|conga\ credit\ benefits\ for\ cats|conga\ credit\ benefit\ for\ pet\ owners|conga\ credit\ benefits\ for\ pet\ owners|conga\ credit\ benefit\ \(dogs\)|conga\ credit\ benefits\ \(dogs\)|conga\ credit\ benefit\ \(cats\)|conga\ credit\ benefits\ \(cats\)|conga\ credit\ benefit\ 3x\ a\ month|conga\ credit\ benefits\ 3x\ a\ month|conga\ credit\ benefit\ 3x\ per\ month|conga\ credit\ benefits\ 3x\ per\ month|conga\ credit\ benefit\ 3x\ monthly|conga\ credit\ benefits\ 3x\ monthly|conga\ credit\ benefit\ twice\ per\ month|conga\ credit\ benefits\ twice\ per\ month|conga\ credit\ benefit\ once\ per\ month|conga\ credit\ benefits\ once\ per\ month|conga\ credit\ benefit\ for\ teams|conga\ credit\ benefits\ for\ teams|conga\ credit\ benefit\ for\ the\ teams|conga\ credit\ benefits\ for\ the\ teams|conga\ credit\ benefit\ payment|conga\ credit\ benefits\ payment|conga\ credit\ benefit\ payments|conga\ credit\ benefits\ payments|conga\ credit\ benefit\ contribution|conga\ credit\ benefits\ contribution|conga\ credit\ benefit\ contributions|conga\ credit\ benefits\ contributions|conga\ credit\ benefit\ program\ \$400|conga\ credit\ benefits\ program\ \$400|conga\ credit\ benefit\ package\ \$400|conga\ credit\ benefits\ package\ \$400|conga\ credit\ benefit\ plan\ \$400|conga\ credit\ benefits\ plan\ \$400|conga\ credit\ benefit\ program\ worth\ \$400|conga\ credit\ benefits\ program\ worth\ \$400|conga\ credit\ benefit\ package\ worth\ \$400|conga\ credit\ benefits\ package\ worth\ \$400|free\ conga\ credit\ benefit\ \$400|free\ conga\ credit\ benefits\ \$400|conga\ credit\ benefit\ for\ staff\?|conga\ credit\ benefits\ for\ staff\?|conga\ credit\ benefit\ for\ employees\?|conga\ credit\ benefits\ for\ employees\?|conga\ credit\ benefit\ for\ staff:|conga\ credit\ benefits\ for\ staff:|conga\ credit\ benefit\ for\ employees:|conga\ credit\ benefits\ for\ employees:|conga\ credit\ benefit\ for\ team\?|conga\ credit\ benefits\ for\ team\?|conga\ credit\ benefit\ for\ teams\?|conga\ credit\ benefits\ for\ teams\?|conga\ credit\ benefits\ for\ directors|conga\ credit\ benefits\ on\ joining|the\ conga\ credit\ benefits\ for\ employees|conga\ credit\ benefits\ package\ provided|conga\ credit\ benefits\ for\ gig\ workers|conga\ credit\ benefits\ worth\ \$200|conga\ credit\ benefits\ program\ on\ site|conga\ credit\ benefit\ \$250|conga\ credit\ benefit\ for\ ferrets|conga\ credit\ benefits\ for\ ferrets|conga\ credit\ benefit\ administration|conga\ credit\ benefits\ administration|conga\ credit\ benefit\ provided\ monthly|conga\ credit\ benefits\ provided\ monthly|conga\ credit\ benefits\ for\ nurses|conga\ credit\ benefits\ for\ drivers|conga\ credit\ benefit\ for\ all\ nurses|conga\ credit\ benefits\ for\ all\ nurses|conga\ credit\ benefit\ of\ \$12345|conga\ credit\ benefits\ of\ \$12345|conga\ credit\ benefit\ worth\ \$12345|conga\ credit\ benefits\ worth\ \$12345|conga\ credit\ benefit\ up\ to\ \$12345|conga\ credit\ benefits\ up\ to\ \$12345|conga\ credit\ benefit\ \$12345|conga\ credit\ benefits\ \$12345|\$12345\ conga\ credit\ benefit|\$12345\ conga\ credit\ benefits|up\ to\ \$12345\ conga\ credit\ benefit|up\ to\ \$12345\ conga\ credit\ benefits|a\ conga\-credit\-benefits|a\ conga\-credit\-benefit\ program|a\ conga\-credit\-benefits\ program|a\ conga\-credit\-benefit\ plan|a\ conga\-credit\-benefits\ plan|a\ conga\-credit\-benefit\ package|a\ conga\-credit\-benefits\ package|the\ conga\-credit\-benefit\ program|the\ conga\-credit\-benefits\ program|the\ conga\-credit\-benefit\ plan|the\ conga\-credit\-benefits\ plan|the\ conga\-credit\-benefit\ package|the\ conga\-credit\-benefits\ package|complimentary\ conga\ credit\ benefit\ for\ volunteers|complimentary\ conga\ credit\ benefits\ for\ volunteers|complimentary\ conga\ credit\ benefit\ for\ dependents|complimentary\ conga\ credit\ benefits\ for\ dependents|complimentary\ conga\ credit\ benefit\ for\ staff|complimentary\ conga\ credit\ benefits\ for\ staff|complimentary\ conga\ credit\ benefit\ for\ employees|complimentary\ conga\ credit\ benefits\ for\ employees|complimentary\ conga\-credit\-benefit|complimentary\ conga\-credit\-benefits|yearly\ conga\ credit\ benefit\ for\ volunteers|yearly\ conga\ credit\ benefits\ for\ volunteers|yearly\ conga\ credit\ benefit\ for\ dependents|yearly\ conga\ credit\ benefits\ for\ dependents|yearly\ conga\ credit\ benefit\ for\ staff|yearly\ conga\ credit\ benefits\ for\ staff|yearly\ conga\ credit\ benefit\ for\ employees|yearly\ conga\ credit\ benefits\ for\ employees|yearly\ conga\-credit\-benefit|yearly\ conga\-credit\-benefits|conga\ credit\ benefit\ for\ all\ volunteers|conga\ credit\ benefits\ for\ all\ volunteers|conga\ credit\ benefit\ for\ all\ dependents|conga\ credit\ benefits\ for\ all\ dependents|conga\ credit\ benefit\ program\ for\ volunteers|conga\ credit\ benefits\ program\ for\ volunteers|conga\ credit\ benefit\ program\ for\ dependents|conga\ credit\ benefits\ program\ for\ dependents|conga\ credit\ benefit\ plan\ for\ volunteers|conga\ credit\ benefits\ plan\ for\ volunteers|conga\ credit\ benefit\ plan\ for\ dependents|conga\ credit\ benefits\ plan\ for\ dependents|the\ conga\ credit\-benefit|free\ conga\-credit\-benefit|free\ conga\-credit\-benefits|monthly\ conga\-credit\-benefit|monthly\ conga\-credit\-benefits|our\ conga\-credit\-benefit|our\ conga\-credit\-benefits|your\ conga\-credit\-benefit|your\ conga\-credit\-benefits|with\ conga\-credit\-benefit|with\ conga\-credit\-benefits|includes\ conga\-credit\-benefit|includes\ conga\-credit\-benefits|includes\ a\ conga\-credit\-benefit|includes\ a\ conga\-credit\-benefits|includes\ the\ conga\-credit\-benefit|includes\ the\ conga\-credit\-benefits|with\ a\ conga\-credit\-benefit|with\ a\ conga\-credit\-benefits|with\ the\ conga\-credit\-benefit|with\ the\ conga\-credit\-benefits|free\ conga\ credit\-benefit|free\ conga\ credit\-benefits|monthly\ conga\ credit\-benefit|monthly\ conga\ credit\-benefits|our\ conga\ credit\-benefit|our\ conga\ credit\-benefits|conga\-credit\-benefit\ program|conga\-credit\-benefits\ program|free\ conga\-credit\-benefit\ program|monthly\ conga\-credit\-benefit\ program|conga\-credit\-benefit\ plan|conga\-credit\-benefits\ plan|free\ conga\-credit\-benefit\ plan|monthly\ conga\-credit\-benefit\ plan|conga\-credit\-benefit\ package|conga\-credit\-benefits\ package|free\ conga\-credit\-benefit\ package|monthly\ conga\-credit\-benefit\ package|\(conga\-credit\-benefit\)|\(conga\-credit\-benefits\)|\(conga\ credit\ benefits\)|\(conga\-credit\ benefit\)|\(conga\-credit\ benefits\)|conga\-credit\-benefit\.\.\.|conga\-credit\-benefits\.\.\.|excellent\ conga\ credit\ benefit|excellent\ conga\ credit\ benefits|excellent\ conga\-credit\-benefit|excellent\ conga\-credit\-benefits|generous\ conga\-credit\-benefit|generous\ conga\-credit\-benefits|a\ generous\ conga\ credit\ benefit|a\ generous\ conga\ credit\ benefits|a\ generous\ conga\-credit\-benefit|a\ generous\ conga\-credit\-benefits|the\ generous\ conga\ credit\ benefit|the\ generous\ conga\ credit\ benefits|the\ generous\ conga\-credit\-benefit|the\ generous\ conga\-credit\-benefits|great\ conga\-credit\-benefit|great\ conga\-credit\-benefits|fantastic\ conga\ credit\ benefit|fantastic\ conga\ credit\ benefits|fantastic\ conga\-credit\-benefit|fantastic\ conga\-credit\-benefits|amazing\ conga\-credit\-benefit|amazing\ conga\-credit\-benefits|superb\ conga\ credit\ benefit|superb\ conga\ credit\ benefits|superb\ conga\-credit\-benefit|superb\ conga\-credit\-benefits|outstanding\ conga\-credit\-benefit|outstanding\ conga\-credit\-benefits|incredible\ conga\ credit\ benefit|incredible\ conga\ credit\ benefits|incredible\ conga\-credit\-benefit|incredible\ conga\-credit\-benefits|conga\ credit\ benefit\ provided\ to\ staff|conga\ credit\ benefits\ provided\ to\ staff|conga\ credit\ benefit\ provided\ to\ employees|conga\ credit\ benefits\ provided\ to\ employees|conga\ credit\ benefit\ provided\ to\ all\ staff|conga\ credit\ benefits\ provided\ to\ all\ staff|conga\ credit\ benefit\ provided\ to\ all\ employees|conga\ credit\ benefits\ provided\ to\ all\ employees|conga\ credit\ benefit\ on\ offer|conga\ credit\ benefits\ on\ offer|conga\ credit\ benefit\ after\ 30\ days|conga\ credit\ benefits\ after\ 30\ days|conga\ credit\ benefit\ after\ 60\ days|conga\ credit\ benefits\ after\ 60\ days|conga\ credit\ benefit\ after\ 90\ days|conga\ credit\ benefits\ after\ 90\ days|conga\ credit\ benefit\ after\ 3\ months|conga\ credit\ benefits\ after\ 3\ months|conga\ credit\ benefit\ after\ six\ months|conga\ credit\ benefits\ after\ six\ months|conga\ credit\ benefits\ worth\ \$500|conga\ credit\ benefits\ worth\ \$100|conga\ credit\ benefit\ valued\ at\ \$500|conga\ credit\ benefits\ valued\ at\ \$500|conga\ credit\ benefit\ worth\ 500|conga\ credit\ benefits\ worth\ 500|conga\ credit\ benefit\ worth\ 500\ dollars|conga\ credit\ benefits\ worth\ 500\ dollars|a\ conga\ credit\ benefit\ on\ offer|the\ conga\ credit\ benefit\ on\ offer|conga﻿credit﻿benefit|conga﻿credit﻿benefits|conga\ credit﻿benefit|conga\ credit﻿benefits|conga﻿credit\ benefit|plus\ a\ conga\ credit\ benefit|plus\ a\ conga\ credit\ benefits|plus\ a\ conga\-credit\-benefit|plus\ a\ conga\-credit\-benefits|also\ a\ conga\ credit\ benefit|also\ a\ conga\ credit\ benefits|also\ a\ conga\-credit\-benefit|also\ a\ conga\-credit\-benefits|plus\ the\ conga\ credit\ benefit|plus\ the\ conga\ credit\ benefits|plus\ the\ conga\-credit\-benefit|plus\ the\ conga\-credit\-benefits|also\ the\ conga\ credit\ benefit|also\ the\ conga\ credit\ benefits|also\ the\ conga\-credit\-benefit|also\ the\ conga\-credit\-benefits|plus\ conga\-credit\-benefit|plus\ conga\-credit\-benefits|also\ conga\-credit\-benefit|also\ conga\-credit\-benefits|conga\ credit\ benefit\ worth\ up\ to\ \$500|conga\ credit\ benefits\ worth\ up\ to\ \$500|conga\ credit\ benefit\ worth\ up\ to\ \$100|conga\ credit\ benefits\ worth\ up\ to\ \$100|conga\ credit\ benefit\ worth\ up\ to\ \$250|conga\ credit\ benefits\ worth\ up\ to\ \$250|conga\ credit\ benefit\ worth\ up\ to\ \$1000|conga\ credit\ benefits\ worth\ up\ to\ \$1000|conga\ credit\ benefit\ worth\ up\ to\ 500\ dollars|conga\ credit\ benefits\ worth\ up\ to\ 500\ dollars|conga\ credit\ benefit\ on\ offer\ now|conga\ credit\ benefits\ on\ offer\ now|conga\ credit\ benefit\ after\ three\ months|conga\ credit\ benefits\ after\ three\ months|conga\ credit\ benefit\ after\ 6\ months|conga\ credit\ benefits\ after\ 6\ months|conga\ credit\ benefit\ after\ one\ year|conga\ credit\ benefits\ after\ one\ year|conga\ credit\ benefit\ after\ 1\ year|conga\ credit\ benefits\ after\ 1\ year|conga\ credit\ benefit\ after\ 12\ months|conga\ credit\ benefits\ after\ 12\ months|conga\ credit\ benefit\ from\ day\ 1|conga\ credit\ benefits\ from\ day\ 1|conga\ credit\ benefit\ starting\ day\ one|conga\ credit\ benefits\ starting\ day\ one|conga\ credit\ benefit\ after\ 90\ days\ of\ employment|conga\ credit\ benefits\ after\ 90\ days\ of\ employment|conga\ credit\ benefit\ provided\ to\ all\ team\ members|conga\ credit\ benefits\ provided\ to\ all\ team\ members|conga\ credit\ benefits\ for\ all\ team\ members|a\ conga\ credit\ benefit\ worth\ \$500|the\ conga\ credit\ benefit\ worth\ \$500|a\ conga\ credit\ benefits\ on\ offer|the\ conga\ credit\ benefits\ on\ offer|a\ conga\ credit\ benefit\ on\ offer\ now|the\ conga\ credit\ benefit\ on\ offer\ now|plus\ a\ conga\ credit\ benefit\ program|also\ a\ conga\ credit\ benefit\ program|conga\ credit\ benefit\ program\ on\ offer|conga\ credit\ benefits\ program\ on\ offer|conga\ credit\ benefit\ perk\ on\ offer|conga\ credit\ benefits\ perk\ on\ offer|conga\ credit\ benefit\ etc|conga\ credit\ benefits\ etc|conga\ credit\ benefit\ etc\.|conga\ credit\ benefits\ etc\.|conga\ credit\ benefit\ provided!|conga\ credit\ benefits\ provided!|conga\ credit\ benefit\ as\ standard|conga\ credit\ benefits\ as\ standard|conga\ credit\ benefit\ included\ now|conga\ credit\ benefits\ included\ now|conga\ credit\ benefit\ included\ daily|conga\ credit\ benefits\ included\ daily|conga\ credit\ benefit\ included\ weekly|conga\ credit\ benefits\ included\ weekly|conga\ credit\ benefit\ included\ monthly|conga\ credit\ benefits\ included\ monthly|conga\ credit\ benefit\ included\ today|conga\ credit\ benefits\ included\ today|conga\ credit\ benefit\ provided\ now|conga\ credit\ benefits\ provided\ now|conga\ credit\ benefit\ provided\ daily|conga\ credit\ benefits\ provided\ daily|conga\ credit\ benefit\ provided\ today|conga\ credit\ benefits\ provided\ today|a\ conga\ credit\ benefit!|a\ conga\ credit\ benefits!|the\ conga\ credit\ benefit!|a\ conga\ credit\ benefit\ included\ now|the\ conga\ credit\ benefit\ included\ now|a\ conga\ credit\ benefit\ etc|the\ conga\ credit\ benefit\ etc|conga\-credit\-benefit\ etc|conga\-credit\-benefits\ etc|conga\-credit\-benefit\ included\ now|conga\-credit\-benefits\ included\ now|conga\ credit\ benefit\ upon\ hire|conga\ credit\ benefits\ upon\ hire|conga\ credit\ benefit\ on\ hire|conga\ credit\ benefits\ on\ hire|conga\ credit\ benefit\ at\ hire|conga\ credit\ benefits\ at\ hire|conga\ credit\ benefit\ upon\ hiring|conga\ credit\ benefits\ upon\ hiring|conga\ credit\ benefit\ when\ hired|conga\ credit\ benefits\ when\ hired|conga\ credit\ benefit\ after\ hiring|conga\ credit\ benefits\ after\ hiring|conga\ credit\ benefit\ upon\ starting|conga\ credit\ benefits\ upon\ starting|conga\ credit\ benefit\ on\ starting|conga\ credit\ benefits\ on\ starting|conga\ credit\ benefit\ upon\ joining\ us|conga\ credit\ benefits\ upon\ joining\ us|conga\ credit\ benefit\ upon\ employment|conga\ credit\ benefits\ upon\ employment|conga\ credit\ benefit\ on\ employment|conga\ credit\ benefits\ on\ employment|conga\ credit\ benefit\ from\ hire|conga\ credit\ benefits\ from\ hire|conga\ credit\ benefit\ upon\ onboarding|conga\ credit\ benefits\ upon\ onboarding|conga\ credit\ benefit\ after\ onboarding|conga\ credit\ benefits\ after\ onboarding|conga\ credit\ benefit\ upon\ acceptance|conga\ credit\ benefits\ upon\ acceptance|conga\ credit\ benefit\ on\ acceptance|conga\ credit\ benefits\ on\ acceptance|a\ conga\ credit\ benefit\ upon\ hire|the\ conga\ credit\ benefit\ upon\ hire|conga\-credit\-benefit\ upon\ hire|conga\-credit\-benefits\ upon\ hire|conga\ credit\ benefit\ effective\ immediately|conga\ credit\ benefits\ effective\ immediately|conga\ credit\ benefit\ effective\ on\ hire|conga\ credit\ benefits\ effective\ on\ hire|conga\ credit\ benefit\ effective\ upon\ hire|conga\ credit\ benefits\ effective\ upon\ hire|conga\ credit\ benefit\ starting\ immediately|conga\ credit\ benefits\ starting\ immediately|conga\ credit\ benefit\ available\ immediately|conga\ credit\ benefits\ available\ immediately|conga\ credit\ benefit\ from\ the\ start|conga\ credit\ benefits\ from\ the\ start|conga\ credit\ benefit\ right\ away|conga\ credit\ benefits\ right\ away|conga\ credit\ benefit\ on\ day\ one|conga\ credit\ benefits\ on\ day\ one|conga\ credit\ benefit\ from\ your\ first\ day|conga\ credit\ benefits\ from\ your\ first\ day|conga\ credit\ benefit\ on\ your\ first\ day|conga\ credit\ benefits\ on\ your\ first\ day|conga\ credit\ benefit\ from\ your\ start\ date|conga\ credit\ benefits\ from\ your\ start\ date|conga\ credit\ benefit\ on\ your\ start\ date|conga\ credit\ benefits\ on\ your\ start\ date|conga\ credit\ benefit\ upon\ your\ start\ date|conga\ credit\ benefits\ upon\ your\ start\ date|conga\ credit\ benefit\ effective\ day\ one|conga\ credit\ benefits\ effective\ day\ one|conga\ credit\ benefit\ starting\ day\ 1|conga\ credit\ benefits\ starting\ day\ 1|conga\ credit\ benefit\ from\ the\ first\ day|conga\ credit\ benefits\ from\ the\ first\ day|a\ conga\ credit\ benefit\ effective\ immediately|the\ conga\ credit\ benefit\ effective\ immediately|conga\-credit\-benefit\ effective\ immediately|conga\-credit\-benefits\ effective\ immediately|conga\ credit\ benefit\ on\ request|conga\ credit\ benefits\ on\ request|conga\ credit\ benefit\ upon\ request|conga\ credit\ benefits\ upon\ request|conga\ credit\ benefit\ by\ request|conga\ credit\ benefits\ by\ request|conga\ credit\ benefit\ available\ on\ request|conga\ credit\ benefits\ available\ on\ request|conga\ credit\ benefit\ available\ upon\ request|conga\ credit\ benefits\ available\ upon\ request|conga\ credit\ benefit\ on\ demand|conga\ credit\ benefits\ on\ demand|conga\ credit\ benefit\ upon\ demand|conga\ credit\ benefits\ upon\ demand|conga\ credit\ benefit\ by\ demand|conga\ credit\ benefits\ by\ demand|conga\ credit\ benefit\ available\ on\ demand|conga\ credit\ benefits\ available\ on\ demand|conga\ credit\ benefit\ when\ requested|conga\ credit\ benefits\ when\ requested|conga\ credit\ benefit\ if\ requested|conga\ credit\ benefits\ if\ requested|conga\ credit\ benefit\ as\ requested|conga\ credit\ benefits\ as\ requested|conga\ credit\ benefit\ on\ application|conga\ credit\ benefits\ on\ application|conga\ credit\ benefit\ upon\ application|conga\ credit\ benefits\ upon\ application|conga\ credit\ benefit\ by\ application|conga\ credit\ benefits\ by\ application|conga\ credit\ benefit\ when\ you\ apply|conga\ credit\ benefits\ when\ you\ apply|a\ conga\ credit\ benefit\ on\ request|the\ conga\ credit\ benefit\ on\ request|conga\-credit\-benefit\ on\ request|conga\-credit\-benefits\ on\ request|conga\ credit\ benefit\ tax\-free|conga\ credit\ benefits\ tax\-free|conga\ credit\ benefit\ tax\ free|conga\ credit\ benefits\ tax\ free|conga\ credit\ benefit\ pre\-tax|conga\ credit\ benefits\ pre\-tax|conga\ credit\ benefit\ post\-tax|conga\ credit\ benefits\ post\-tax|conga\ credit\ benefit\ after\ tax|conga\ credit\ benefits\ after\ tax|conga\ credit\ benefit\ before\ tax|conga\ credit\ benefits\ before\ tax|conga\ credit\ benefit\ tax\ exempt|conga\ credit\ benefits\ tax\ exempt|conga\ credit\ benefit\ tax\-exempt|conga\ credit\ benefits\ tax\-exempt|conga\ credit\ benefit\ grossed\ up|conga\ credit\ benefits\ grossed\ up|conga\ credit\ benefit\ net\ of\ tax|conga\ credit\ benefits\ net\ of\ tax|conga\ credit\ benefit\ tax\ advantaged|conga\ credit\ benefits\ tax\ advantaged|conga\ credit\ benefit\ tax\-advantaged|conga\ credit\ benefits\ tax\-advantaged|conga\ credit\ benefit\ with\ tax\ relief|conga\ credit\ benefits\ with\ tax\ relief|conga\ credit\ benefit\ including\ tax\ relief|conga\ credit\ benefits\ including\ tax\ relief|conga\ credit\ benefit\ tax\ deductible|conga\ credit\ benefits\ tax\ deductible|conga\ credit\ benefit\ tax\-deductible|conga\ credit\ benefits\ tax\-deductible|a\ conga\ credit\ benefit\ tax\-free|the\ conga\ credit\ benefit\ tax\-free|conga\-credit\-benefit\ tax\-free|conga\-credit\-benefits\ tax\-free|conga\ credit\ benefit\ paid\ in\ cash|conga\ credit\ benefits\ paid\ in\ cash|conga\ credit\ benefit\ paid\ by\ card|conga\ credit\ benefits\ paid\ by\ card|conga\ credit\ benefit\ paid\ via\ payroll|conga\ credit\ benefits\ paid\ via\ payroll|conga\ credit\ benefit\ in\ cash|conga\ credit\ benefits\ in\ cash|conga\ credit\ benefit\ by\ cheque|conga\ credit\ benefits\ by\ cheque|conga\ credit\ benefit\ by\ check|conga\ credit\ benefits\ by\ check|conga\ credit\ benefit\ via\ bank\ transfer|conga\ credit\ benefits\ via\ bank\ transfer|conga\ credit\ benefit\ by\ bank\ transfer|conga\ credit\ benefits\ by\ bank\ transfer|conga\ credit\ benefit\ direct\ deposit|conga\ credit\ benefits\ direct\ deposit|conga\ credit\ benefit\ in\ advance|conga\ credit\ benefits\ in\ advance|conga\ credit\ benefit\ in\ arrears|conga\ credit\ benefits\ in\ arrears|conga\ credit\ benefit\ upfront|conga\ credit\ benefits\ upfront|conga\ credit\ benefit\ on\ payday|conga\ credit\ benefits\ on\ payday|conga\ credit\ benefit\ paid\ monthly|conga\ credit\ benefits\ paid\ monthly|conga\ credit\ benefit\ paid\ weekly|conga\ credit\ benefits\ paid\ weekly|conga\ credit\ benefit\ paid\ annually|conga\ credit\ benefits\ paid\ annually|a\ conga\ credit\ benefit\ paid\ in\ cash|the\ conga\ credit\ benefit\ paid\ in\ cash|conga\-credit\-benefit\ paid\ in\ cash|conga\-credit\-benefits\ paid\ in\ cash|conga\ credit\ benefit\ subject\ to\ approval|conga\ credit\ benefits\ subject\ to\ approval|conga\ credit\ benefit\ upon\ approval|conga\ credit\ benefits\ upon\ approval|conga\ credit\ benefit\ after\ approval|conga\ credit\ benefits\ after\ approval|conga\ credit\ benefit\ with\ manager\ approval|conga\ credit\ benefits\ with\ manager\ approval|conga\ credit\ benefit\ subject\ to\ eligibility|conga\ credit\ benefits\ subject\ to\ eligibility|conga\ credit\ benefit\ if\ eligible|conga\ credit\ benefits\ if\ eligible|conga\ credit\ benefit\ when\ eligible|conga\ credit\ benefits\ when\ eligible|conga\ credit\ benefit\ for\ eligible\ employees|conga\ credit\ benefits\ for\ eligible\ employees|conga\ credit\ benefit\ for\ eligible\ staff|conga\ credit\ benefits\ for\ eligible\ staff|conga\ credit\ benefit\ while\ supplies\ last|conga\ credit\ benefits\ while\ supplies\ last|conga\ credit\ benefit\ limited\ availability|conga\ credit\ benefits\ limited\ availability|conga\ credit\ benefit\ first\ come\ first\ served|conga\ credit\ benefits\ first\ come\ first\ served|conga\ credit\ benefit\ subject\ to\ change|conga\ credit\ benefits\ subject\ to\ change|conga\ credit\ benefit\ may\ change|conga\ credit\ benefits\ may\ change|conga\ credit\ benefit\ at\ company\ discretion|conga\ credit\ benefits\ at\ company\ discretion|conga\ credit\ benefit\ with\ approval|conga\ credit\ benefits\ with\ approval|a\ conga\ credit\ benefit\ subject\ to\ approval|the\ conga\ credit\ benefit\ subject\ to\ approval|conga\-credit\-benefit\ subject\ to\ approval|conga\-credit\-benefits\ subject\ to\ approval|conga\ credit\ benefit\ via\ payroll|conga\ credit\ benefits\ via\ payroll|conga\ credit\ benefit\ through\ payroll|conga\ credit\ benefits\ through\ payroll|conga\ credit\ benefit\ enrollment|conga\ credit\ benefits\ enrollment|conga\ credit\ benefit\ enrolment|conga\ credit\ benefits\ enrolment|conga\ credit\ benefit\ for\ households|conga\ credit\ benefits\ for\ households|conga\ credit\ benefit\ \(hybrid\)|conga\ credit\ benefits\ \(hybrid\)|conga\ credit\ benefits\ \(remote\)|conga\ credit\ benefit\ \(onsite\)|conga\ credit\ benefits\ \(onsite\)|conga\ credit\ benefit\ payroll\ deduction|conga\ credit\ benefits\ payroll\ deduction|competitive\ conga\ credit\ benefit|competitive\ conga\ credit\ benefits|a\ competitive\ conga\ credit\ benefit|the\ competitive\ conga\ credit\ benefit|conga\-credit\-benefit\ via\ payroll|conga\-credit\-benefits\ via\ payroll|conga\-credit\-benefit\ enrollment|conga\-credit\-benefits\ enrollment|competitive\ conga\-credit\-benefit|competitive\ conga\-credit\-benefits)[.!)]?$/.test(x));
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
