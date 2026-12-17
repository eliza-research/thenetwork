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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:semba\ pass\ benefit|semba\ pass\ benefit\ program|semba\ pass\ provided\ benefit|semba\ pass\ allowance\ benefit|semba\ pass\ stipend\ benefit|semba\ pass\ coverage\ benefit|semba\ pass\ perk\ benefit\ program|semba\ pass\ access\ benefit\ program|semba\ pass\ benefit\ provided|employee\ semba\ pass\ benefit|semba\ pass\ benefit\ program\ provided|semba\ pass\ benefits|semba\ pass\ benefit\ included|semba\ pass\ benefit\ package|includes\ semba\ pass\ benefit|free\ semba\ pass\ benefit|semba\ pass\ benefit\-program|semba\-pass\ benefit\-program|semba\ pass\ benefit\ plan|semba\ pass\ benefit\ offered|semba\ pass\ benefits\ program|semba\ pass\-benefit|semba\-pass\ benefit|semba\-pass\-benefit|semba\ pass\-benefit\ program|semba\ pass\ benefits\ package|employee\ semba\ pass\ benefits|semba\ pass\ benefits\ included|semba\-pass\ benefits|semba\ pass\ benefits\ plan|semba\ pass\ benefits\ offered|includes\ semba\ pass\ benefits|free\ semba\ pass\ benefits|a\ semba\ pass\ benefit|the\ semba\ pass\ benefit|\(semba\ pass\ benefit\)|semba\ pass\ benefit\?|semba\ pass\ benefit:|semba\ pass\ benefits\ program\ provided|semba–pass\ benefit|a\ semba\ pass\ benefits|the\ semba\ pass\ benefits|free\ semba\ pass\ benefits\ program|includes\ semba\ pass\ benefit\ program|free\ semba\ pass\ benefit\ program|semba\ pass\ benefit\ available|semba\ pass\ benefits\ available|employee\ semba\ pass\ benefits\ program|our\ semba\ pass\ benefit|with\ semba\ pass\ benefit|semba\ pass–benefit|semba\ pass\ benefit\ for\ employees|semba\ pass\ benefits\ for\ employees|semba\ pass\ benefit\ for\ all\ employees|semba\ pass\ benefits\ for\ all\ employees|semba\ pass\ benefit\ for\ staff|semba\ pass\ benefits\ for\ staff|semba\ pass\ benefit\ for\ all\ staff|semba\ pass\ benefits\ for\ all\ staff|semba—pass\ benefit|semba\ pass—benefit|semba—pass\ benefits|semba\ pass—benefits|semba–pass\ benefits|semba\ pass–benefits|semba\ pass\-benefits|semba\-pass\-benefits|semba\ pass\-benefits\ program|semba\-pass\ benefits\ program|semba\-pass\ benefit\ program|semba\-pass\ benefit\ plan|semba\-pass\ benefits\ plan|semba\ pass\ benefit\ programs|semba\ pass\ benefits\ programs|semba\ pass\ benefits\-program|semba–pass\ benefit\ program|semba—pass\ benefit\ program|a\ semba\ pass\ benefit\ program|the\ semba\ pass\ benefit\ program|a\ semba\ pass\ benefits\ program|semba–pass–benefit|semba–pass–benefits|semba—pass—benefit|semba\ pass\ benefit\ for\ team|semba\ pass\ benefits\ for\ team|semba\ pass\ benefit\ for\ the\ team|semba\ pass\ benefits\ for\ the\ team|including\ semba\ pass\ benefit|including\ semba\ pass\ benefits|includes\ a\ semba\ pass\ benefit|includes\ the\ semba\ pass\ benefit|including\ a\ semba\ pass\ benefit|including\ the\ semba\ pass\ benefit|your\ semba\ pass\ benefit|semba\ pass\ benefit\ packages|semba\ pass\ benefit\ plans|semba\ pass\ benefits\ packages|semba\ pass\ benefits\ plans|semba\ pass\ benefit\ for\ everyone|semba\ pass\ benefits\ for\ everyone|semba\ pass\ benefit\ for\ members|semba\ pass\ benefit\ for\ workers|semba—pass—benefits|semba\ pass\ benefit\ for\ team\ members|semba\ pass\ benefits\ for\ team\ members|semba\ pass\ benefit\ for\ the\ team\ members|semba\ pass\ benefits\ for\ the\ team\ members|semba\ pass\ benefit\ for\ all\ team\ members|semba\ pass\ benefit\ for\ colleagues|semba\ pass\ benefits\ for\ colleagues|semba\ pass\ benefit\ for\ teammates|semba\ pass\ benefits\ for\ teammates|semba\ pass\ benefits\ for\ workers|semba\ pass\ benefit\ for\ all\ workers|semba\ pass\ benefit\ for\ personnel|semba\ pass\ benefits\ for\ personnel|semba\ pass\ benefits\ for\ all\ workers|semba\ pass\ benefits\ for\ all\ team\ members|semba\ pass\ benefit\ for\ all\ colleagues|semba\ pass\ benefits\ for\ all\ colleagues|semba\ pass\ benefit\ for\ all\ teammates|semba\ pass\ benefits\ for\ all\ teammates|semba\ pass\ benefit\ for\ all\ personnel|semba\ pass\ benefits\ for\ all\ personnel|semba\ pass\ benefits\ for\ all\ members|semba\ pass\ benefit\ for\ all\ members|semba\ pass\ benefit\ program\ for\ employees|semba\ pass\ benefits\ program\ for\ employees|semba\ pass\ benefit\ plan\ for\ staff|semba\ pass\ benefits\ plan\ for\ staff|semba\ pass\ benefit\ program\ for\ staff|semba\ pass\ benefit\ plan\ for\ employees|semba\ pass\ benefits\ program\ for\ staff|semba\ pass\ benefits\ plan\ for\ employees|semba\ pass\ benefit\ for\ our\ staff|semba\ pass\ benefits\ for\ our\ staff|semba\ pass\ benefit\ for\ our\ team|semba\ pass\ benefits\ for\ our\ team|semba\ pass\ benefit\ for\ our\ employees|employee\ semba\ pass\ benefit\ program|employee\ semba\ pass\ benefit\ plan|employees\ semba\ pass\ benefit\ program|staff\ semba\ pass\ benefit\ program|monthly\ semba\ pass\ benefit|monthly\ semba\ pass\ benefits|monthly\ semba\ pass\ benefit\ program|monthly\ semba\ pass\ benefits\ program|monthly\ semba\ pass\ benefit\ plan|monthly\ semba\ pass\ benefits\ plan|free\ semba\ pass\ benefit\ plan|free\ semba\ pass\ benefits\ plan|semba\ pass\ benefit\ plan\ provided|semba\ pass\ benefits\ plan\ provided|semba\ pass\ benefit\ package\ provided|our\ semba\ pass\ benefits|semba\-pass\ benefit\ for\ staff|semba\-pass\ benefits\ for\ staff|semba\-pass\ benefit\ for\ employees|semba\-pass\ benefit\ for\ team|semba\-pass\ benefit\ for\ all\ employees|semba\-pass\ benefit\ for\ all\ staff|semba\ pass\ benefit\ for\ contractors|semba\ pass\ benefits\ for\ contractors|semba\ pass\ benefit\ scheme|semba\ pass\ benefits\ scheme|a\ semba\-pass\-benefit|a\ semba\-pass\ benefit|a\ semba\ pass\-benefit|the\ semba\-pass\-benefit|the\ semba\-pass\ benefits|the\ semba\ pass\-benefits|the\ semba\-pass\-benefits|semba\-pass\ benefits\ programs|semba\-pass\-benefits\ programs|semba\ pass\-benefits\ programs|annual\ semba\ pass\ benefit|annual\ semba\ pass\ benefits|annual\ semba\ pass\ benefit\ program|annual\ semba\ pass\ benefit\ plan|semba\ pass\ benefit\ for\ interns|semba\ pass\ benefits\ for\ interns|semba\ pass\ benefit\ program\ for\ interns|generous\ semba\ pass\ benefit|generous\ semba\ pass\ benefits|semba\ pass\ benefit\ for\ you|semba\ pass\ benefits\ for\ you|with\ a\ semba\ pass\ benefit|with\ a\ semba\ pass\ benefits|semba\ pass\ benefit\ program\ for\ team|semba\ pass\ benefits\ program\ for\ team|semba\ pass\ benefit\ plan\ for\ team|semba\ pass\ benefits\ plan\ for\ team|semba\ pass\ benefit\ program\ for\ the\ team|semba\ pass\ benefit\ plan\ for\ the\ team|semba\ pass\ benefit\ program\ for\ our\ team|semba\ pass\ benefit\ plan\ for\ our\ team|semba\ pass\ benefit\ package\ for\ team|semba\ pass\ benefits\ package\ for\ team|semba\ pass\ benefit\ programs\ for\ team|semba\ pass\ benefit\ plans\ for\ team|semba\ pass\ benefit\ for\ new\ hires|semba\ pass\ benefits\ for\ new\ hires|semba\ pass\ benefit\ program\ for\ new\ hires|quarterly\ semba\ pass\ benefit|quarterly\ semba\ pass\ benefits|quarterly\ semba\ pass\ benefit\ program|quarterly\ semba\ pass\ benefit\ plan|semba\ passs\ benefit|semba\ passs\ benefits|semba\ pass\ benefit\ monthly|semba\ pass\ benefits\ monthly|wellness\ semba\ pass\ benefit|semba\ pass\ benefit\.\.\.|semba\ pass\ benefit\ program\ for\ all\ employees|semba\ pass\ benefit\ plan\ for\ all\ staff|semba\ pass\ benefit\ package\ for\ employees|semba\ pass\ benefit\ program\ for\ contractors|semba\ pass\ benefit\ scheme\ for\ employees|semba\ pass\ benefit\ available\ for\ employees|semba\ pass\ benefit\ included\ for\ staff|semba\ pass\ benefit\ stipend|semba\ pass\ benefit\ of\ \$100|semba\ pass\ benefits\ program\ for\ all\ employees|semba\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ semba\ pass\ benefit|free\ monthly\ semba\ pass\ benefits|monthly\ free\ semba\ pass\ benefit|free\ weekly\ semba\ pass\ benefit|free\ annual\ semba\ pass\ benefit|free\ quarterly\ semba\ pass\ benefit|weekly\ semba\ pass\ benefit|weekly\ semba\ pass\ benefits|daily\ semba\ pass\ benefit|daily\ semba\ pass\ benefits|generous\ semba\ pass\ benefit\ program|generous\ semba\ pass\ benefits\ program|generous\ semba\ pass\ benefit\ plan|generous\ semba\ pass\ benefit\ package|monthly\ semba\ pass\ benefit\ package|monthly\ semba\ pass\ benefits\ package|annual\ semba\ pass\ benefit\ package|quarterly\ semba\ pass\ benefit\ package|weekly\ semba\ pass\ benefit\ package|monthly\ semba\ pass\ stipend\ benefit|semba\ pass\ benefit\ entitlement|semba\ pass\ benefits\ entitlement|semba\ pass\ benefit\ offer|semba\ pass\ benefits\ offer|semba\ pass\ benefit\ perk|semba\ pass\ benefits\ perk|semba\ pass\ benefit\ available\ for\ staff|semba\ pass\ benefit\ \(included\)|semba\ pass\ benefits\ \(included\)|free\ semba\ pass\ benefit\ for\ staff|free\ semba\ pass\ benefits\ for\ staff|free\ semba\ pass\ benefit\ for\ employees|free\ semba\ pass\ benefits\ for\ employees|free\ semba\ pass\ benefit\ for\ team|free\ semba\ pass\ benefit\ for\ all\ staff|free\ semba\ pass\ benefit\ for\ our\ staff|free\ semba\ pass\ benefit\ for\ our\ team|our\ semba\ pass\ benefit\ program|our\ semba\ pass\ benefits\ program|our\ semba\ pass\ benefit\ plan|our\ semba\ pass\ benefits\ plan|our\ semba\ pass\ benefit\ package|our\ semba\ pass\ benefits\ package|your\ semba\ pass\ benefit\ program|your\ semba\ pass\ benefit\ plan|semba\ pass\ benefit\ for\ remote\ staff|semba\ pass\ benefits\ for\ remote\ staff|semba\ pass\ benefit\ for\ remote\ employees|semba\ pass\ benefits\ for\ remote\ employees|semba\ pass\ benefit\ for\ remote\ team|semba\ pass\ benefit\ for\ remote\ workers|semba\ pass\ benefit\ for\ remote\ team\ members|remote\ semba\ pass\ benefit|remote\ semba\ pass\ benefits|remote\ semba\ pass\ benefit\ program|semba\ pass\ benefit\ for\ hybrid\ staff|semba\ pass\ benefit\ for\ hybrid\ employees|hybrid\ semba\ pass\ benefit|semba\ pass\ benefit\ for\ on\-site\ staff|staff\ semba\ pass\ benefit|staff\ semba\ pass\ benefits|semba\ pass\ benefit\ schemes|semba\ pass\ benefits\ schemes|semba\ pass\ benefit\ of\ \$50|semba\ pass\ benefits\ of\ \$50|semba\ pass\ benefit\ of\ \$25|semba\ pass\ benefit\ of\ \$200|monthly\ free\ semba\ pass\ benefits|free\ monthly\ semba\ pass\ benefit\ program|with\ semba\ pass\ benefits|with\ the\ semba\ pass\ benefit|with\ the\ semba\ pass\ benefits|our\ semba\ pass\ benefit\ for\ staff|our\ semba\ pass\ benefits\ for\ staff|our\ semba\ pass\ benefit\ for\ employees|our\ semba\ pass\ benefit\ for\ team|your\ semba\ pass\ benefit\ for\ staff|semba\ pass\ benefits\ provided|semba\ pass\ benefit\ provided\ for\ staff|weekly\ semba\ pass\ benefit\ program|weekly\ semba\ pass\ benefits\ program|weekly\ semba\ pass\ benefit\ plan|daily\ semba\ pass\ benefit\ program|semba\ pass\ benefit\ for\ part\-timers|semba\ pass\ benefits\ for\ part\-timers|semba\ pass\ benefit\ for\ part\-time\ staff|semba\ pass\ benefit\ for\ full\-time\ staff|complimentary\ semba\ pass\ benefit|complimentary\ semba\ pass\ benefits|semba\ pass\ benefit\ for\ vendors|semba\ pass\ benefits\ for\ vendors|semba\ pass\ benefit\ onsite|semba\ pass\ benefits\ onsite|semba\ pass\ benefit\ on\-site|semba\ pass\ benefit\ for\ seasonal\ staff|semba\ pass\ benefits\ for\ seasonal\ staff|semba\ pass\ benefit\ for\ temporary\ staff|semba\ pass\ benefits\ for\ temporary\ staff|semba\ pass\ benefit\ for\ contract\ staff|semba\ pass\ benefits\ for\ contract\ staff|semba\ pass\ benefits\ for\ on\-site\ staff|semba\ pass\ benefits\ for\ on\-site\ employees|semba\ pass\ benefits\ for\ hybrid\ staff|semba\ pass\ benefits\ for\ hybrid\ employees|semba\ pass\ benefit\ for\ hybrid\ team|semba\ pass\ benefits\ for\ hybrid\ team|semba\ pass\ benefits\ for\ remote\ workers|semba\ pass\ benefit\ for\ on\-site\ team|semba\ pass\ benefits\ for\ on\-site\ team|semba\ pass\ benefit\ for\ on\-site\ workers|semba\ pass\ benefits\ for\ on\-site\ workers|semba\ pass\ benefit\ included\ for\ everyone|semba\ pass\ benefits\ included\ for\ everyone|semba\ pass\ benefit\ \(free\)|semba\ pass\ benefits\ \(free\)|semba\ pass\ benefit\ for\ seasonal\ employees|semba\ pass\ benefit\ for\ temporary\ employees|seasonal\ semba\ pass\ benefit|temporary\ semba\ pass\ benefit|semba\ pass\ benefit\ for\ seasonal\ workers|semba\ pass\ benefits\ for\ seasonal\ workers|semba\ pass\ benefit\ for\ contract\ workers|semba\ pass\ benefits\ for\ contract\ workers|semba\ pass\ benefit\ for\ hybrid\ workers|semba\ pass\ benefits\ for\ hybrid\ workers|semba\ pass\ benefit\ options|semba\ pass\ benefits\ options|semba\ pass\ benefit\ option|semba\ pass\ benefit\ for\ volunteers|semba\ pass\ benefits\ for\ volunteers|semba\ pass\ benefits\?|semba\ pass\ benefits:|semba\ pass\ benefits\.|semba\ pass\ benefits!|semba\ pass\ benefits\)|semba\ pass\ benefit\ included\ for\ all|employees\ semba\ pass\ benefit|employees\ semba\ pass\ benefits|a\ semba\ pass\ benefit\ for\ employees|a\ semba\ pass\ benefit\ for\ staff|the\ semba\ pass\ benefit\ for\ employees|the\ semba\ pass\ benefit\ for\ staff|semba\ pass\ benefit\ for\ the\ whole\ team|semba\ pass\ benefits\ for\ the\ whole\ team|semba\ pass\ benefit\ for\ everybody|semba\ pass\ benefits\ for\ everybody|paid\ semba\ pass\ benefit|paid\ semba\ pass\ benefits|semba\ pass\ benefit\ reimbursement|semba\ pass\ benefits\ reimbursement|semba\ pass\ benefit\ for\ new\ staff|semba\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ semba\ pass\ benefit|includes\ generous\ semba\ pass\ benefit|semba\ pass\ benefit\ for\ new\ employees|semba\ pass\ benefits\ for\ new\ employees|semba\ pass\ benefit\ for\ all|semba\ pass\ benefits\ for\ all|semba\ pass\ benefit\ for\ the\ staff|semba\ pass\ benefits\ for\ the\ staff|semba\ pass\ benefit\ for\ the\ employees|semba\ pass\ benefits\ for\ the\ employees|semba\ pass\ benefit\ for\ people|semba\ pass\ benefits\ for\ people|semba\ pass\ benefit\ for\ the\ office|semba\ pass\ benefits\ for\ the\ office|offers\ semba\ pass\ benefit|offers\ semba\ pass\ benefits|semba\ pass\ benefit\ at\ no\ cost|semba\ pass\ benefits\ at\ no\ cost|semba\ pass\ benefit\ annually|semba\ pass\ benefits\ annually|semba\ pass\ benefit\ yearly|semba\ pass\ benefits\ yearly|semba\ pass\ benefit\ for\ staff\ members|semba\ pass\ benefits\ for\ staff\ members|semba\ pass\ benefit\ of\ \$75|semba\ pass\ benefit\ of\ \$150|semba\ pass\ benefit\ of\ \$1000|yearly\ semba\ pass\ benefit|yearly\ semba\ pass\ benefits|we\ offer\ a\ semba\ pass\ benefit|we\ offer\ semba\ pass\ benefit|semba\ pass\ benefit\ applies|semba\ pass\ benefits\ apply|semba\ pass\ benefit\ eligibility|semba\ pass\ benefits\ eligibility|semba\ pass\ benefit\ for\ freelancers|semba\ pass\ benefits\ for\ freelancers|semba\ pass\ benefit\ for\ gig\ workers|semba\ pass\ benefit\ for\ shift\ workers|semba\ pass\ benefit\ for\ night\ staff|semba\ pass\ benefit\ for\ weekend\ staff|semba\ pass\ benefit\ for\ hourly\ staff|semba\ pass\ benefit\ for\ managers|semba\ pass\ benefit\ for\ directors|semba\ pass\ benefit\ for\ drivers|semba\ pass\ benefit\ for\ nurses|semba\ pass\ benefit\ for\ trainees|semba\ pass\ benefit\ for\ part\-time\ workers|semba\ pass\ benefits\ for\ part\-time\ workers|semba\ pass\ benefit\ for\ full\-time\ workers|semba\ pass\ benefits\ for\ full\-time\ workers|semba\ pass\ benefit\ for\ our\ contractors|semba\ pass\ benefits\ for\ our\ contractors|semba\ pass\ benefit\ of\ \$250|semba\ pass\ benefit\ of\ \$300|semba\ pass\ benefit\ worth\ \$100|semba\ pass\ benefit\ worth\ \$500|semba\ pass\ benefit\ up\ to\ \$100|semba\ pass\ benefits\ up\ to\ \$100|semba\ pass\ benefit\ \(monthly\)|semba\ pass\ benefits\ \(monthly\)|semba\ pass\ benefit\ \(remote\)|semba\ pass\ benefit\ \(for\ employees\)|semba\ pass\ benefit\ subsidy|semba\ pass\ benefit\ discount|semba\ pass\ benefit\ voucher|subsidized\ semba\ pass\ benefit|subsidized\ semba\ pass\ benefits|company\ semba\ pass\ benefit|company\ semba\ pass\ benefits|semba\ pass\ benefit\ –\ program|semba\ pass\ benefit\ –\ included|semba\ pass\ benefit!!|semba\ pass\ benefits!!|semba\ pass\ benefit!\?|semba\ pass\ benefit\ for\ students|semba\ pass\ benefits\ for\ students|semba\ pass\ benefit\ for\ learners|semba\ pass\ benefits\ for\ learners|semba\ pass\ benefit\ for\ pupils|semba\ pass\ benefit\ for\ teachers|semba\ pass\ benefit\ for\ parents|semba\ pass\ benefit\ for\ graduates|semba\ pass\ benefit\ for\ alumni|semba\ pass\ benefit\ for\ a\ student|student\ semba\ pass\ benefit|student\ semba\ pass\ benefits|semba\ pass\ benefit\ credit|semba\ pass\ benefits\ credit|semba\ pass\ benefit\ credits|semba\ pass\ benefit\ worth\ \$250|semba\ pass\ benefits\ worth\ \$250|semba\ pass\ benefit\ worth\ \$50|semba\ pass\ benefit\ worth\ \$200|semba\ pass\ benefit\ worth\ \$75|semba\ pass\ benefit\ worth\ \$150|semba\ pass\ benefit\ of\ \$500|semba\ pass\ benefits\ of\ \$500|semba\ pass\ benefit\ up\ to\ \$250|semba\ pass\ benefits\ up\ to\ \$250|semba\ pass\ benefit\ allowance|semba\ pass\ benefits\ allowance|semba\ pass\ benefit\ cashback|semba\ pass\ benefit\ rebate|semba\ pass\ benefit\ refund|semba\ pass\ benefit\-programs|semba\ pass\ benefits\-programs|semba\ pass\ benefit\-plans|semba\ pass\ benefit\-packages|semba\ pass\ benefit–program|semba\ pass\ benefit–programs|semba\ pass\ benefit–plan|semba\ pass\ benefit–plans|semba\ pass\ benefit–package|semba\ pass\ benefit–packages|semba\ pass\ benefits–program|semba\ pass\ benefits–programs|semba\ pass\ benefit—program|semba\ pass\ benefit—programs|semba\ pass\ benefit—plan|semba\ pass\ benefit—package|semba\ pass\ benefit\ \(staff\)|semba\ pass\ benefits\ \(staff\)|semba\ pass\ benefit\ \(employees\)|semba\ pass\ benefit\ \(team\)|semba\ pass\ benefit\ \(all\ staff\)|semba\ pass\ benefit\ \(everyone\)|semba\ pass\ benefit\ \(for\ staff\)|no\ semba\ pass\ benefit|no\ semba\ pass\ benefits|semba\ pass\ benefit\ policy|semba\ pass\ benefits\ policy|semba\ pass\ benefit\ policies|semba\ pass\ benefits–plan|semba\ pass\ benefits–plans|semba\ pass\ benefits–package|semba\ pass\ benefits–packages|semba\ pass\ benefits—program|semba\ pass\ benefits—programs|semba\ pass\ benefits—plan|semba\ pass\ benefits—plans|semba\ pass\ benefits—package|semba\ pass\ benefits—packages|semba\ pass\ benefit—plans|semba\ pass\ benefit—packages|semba\ pass\ benefit\-perk|semba\ pass\ benefit\-perks|semba\ pass\ benefits\-perk|semba\ pass\ benefit\-scheme|semba\ pass\ benefit\-schemes|semba\ pass\ benefit\-option|semba\ pass\ benefit\-options|semba\ pass\ benefit\-policy|semba\ pass\ benefit\-policies|semba\ pass\ benefit\-entitlement|semba\ pass\ benefit\-reimbursement|semba\ pass\ benefit\-stipend|semba\ pass\ benefit\-allowance|a\ semba\ pass\ benefit\ plan|a\ semba\ pass\ benefit\ plans|a\ semba\ pass\ benefit\ package|a\ semba\ pass\ benefit\ packages|a\ semba\ pass\ benefits\ plan|a\ semba\ pass\ benefits\ package|a\ semba\ pass\ benefit\ perk|a\ semba\ pass\ benefit\ scheme|a\ semba\ pass\ benefit\ policy|the\ semba\ pass\ benefit\ plan|the\ semba\ pass\ benefit\ package|the\ semba\ pass\ benefits\ plan|the\ semba\ pass\ benefits\ package|the\ semba\ pass\ benefit\ perk|the\ semba\ pass\ benefit\ scheme|semba\ pass\ benefit\ today|semba\ pass\ benefits\ today|semba\ pass\ benefit\ now|semba\ pass\ benefits\ now|semba\ pass\ benefit\ plan\ today|semba\ pass\ benefit\ program\ today|semba\ pass\ benefit\ of\ \$400|semba\ pass\ benefits\ of\ \$400|semba\ pass\ benefit\ worth\ \$400|semba\ pass\ benefits\ worth\ \$400|semba\ pass\ benefit\ up\ to\ \$400|semba\ pass\ benefits\ up\ to\ \$400|semba\ pass\ benefit\ of\ \$600|semba\ pass\ benefits\ of\ \$600|semba\ pass\ benefit\ worth\ \$600|semba\ pass\ benefits\ worth\ \$600|semba\ pass\ benefit\ up\ to\ \$600|semba\ pass\ benefits\ up\ to\ \$600|semba\ pass\ benefit\ of\ \$800|semba\ pass\ benefits\ of\ \$800|semba\ pass\ benefit\ worth\ \$800|semba\ pass\ benefits\ worth\ \$800|semba\ pass\ benefit\ up\ to\ \$800|semba\ pass\ benefits\ up\ to\ \$800|semba\ pass\ benefit\ for\ dads|semba\ pass\ benefits\ for\ dads|semba\ pass\ benefit\ for\ fathers|semba\ pass\ benefits\ for\ fathers|semba\ pass\ benefits\ for\ parents|semba\ pass\ benefit\ for\ crew|semba\ pass\ benefits\ for\ crew|semba\ pass\ benefit\ for\ aides|semba\ pass\ benefits\ for\ aides|semba\ pass\ benefit\ for\ temps|semba\ pass\ benefits\ for\ temps|semba\ pass\ benefit\ for\ helpers|semba\ pass\ benefits\ for\ helpers|semba\ pass\ benefit\ for\ apprentices|semba\ pass\ benefits\ for\ apprentices|semba\ pass\ benefit\ for\ applicants|semba\ pass\ benefits\ for\ applicants|semba\ pass\ benefit\ for\ candidates|semba\ pass\ benefits\ for\ candidates|semba\ pass\ benefit\ for\ executives|semba\ pass\ benefits\ for\ executives|semba\ pass\ benefit\ bonus|semba\ pass\ benefits\ bonus|semba\ pass\ benefit\ grant|semba\ pass\ benefits\ grant|semba\ pass\ benefit\ points|semba\ pass\ benefits\ points|semba\ pass\ benefit\ reward|semba\ pass\ benefits\ reward|semba\ pass\ benefit\ coverage|semba\ pass\ benefits\ coverage|semba\ pass\ benefit\ fund|semba\ pass\ benefits\ fund|semba\ pass\ benefit\ support|semba\ pass\ benefits\ support|additional\ semba\ pass\ benefit|additional\ semba\ pass\ benefits|extra\ semba\ pass\ benefit|extra\ semba\ pass\ benefits|semba\ pass\ benefit\ \$400|semba\ pass\ benefits\ \$400|semba\ pass\ benefit\ \$600|semba\ pass\ benefits\ \$600|semba\ pass\ benefit\ \$800|semba\ pass\ benefits\ \$800|semba\ pass\ benefit\ \$900|semba\ pass\ benefits\ \$900|semba\ pass\ benefit\ of\ \$900|semba\ pass\ benefits\ of\ \$900|semba\ pass\ benefit\ worth\ \$900|semba\ pass\ benefits\ worth\ \$900|semba\ pass\ benefit\ up\ to\ \$900|semba\ pass\ benefits\ up\ to\ \$900|semba\ pass\ benefit\ for\ moms|semba\ pass\ benefits\ for\ moms|semba\ pass\ benefit\ for\ mothers|semba\ pass\ benefits\ for\ mothers|semba\ pass\ benefit\ for\ kids|semba\ pass\ benefits\ for\ kids|semba\ pass\ benefit\ for\ children|semba\ pass\ benefits\ for\ children|semba\ pass\ benefit\ for\ seniors|semba\ pass\ benefits\ for\ seniors|semba\ pass\ benefit\ for\ retirees|semba\ pass\ benefits\ for\ retirees|semba\ pass\ benefit\ for\ veterans|semba\ pass\ benefits\ for\ veterans|semba\ pass\ benefit\ for\ spouses|semba\ pass\ benefits\ for\ spouses|semba\ pass\ benefit\ for\ partners|semba\ pass\ benefits\ for\ partners|semba\ pass\ benefit\ for\ families|semba\ pass\ benefits\ for\ families|semba\ pass\ benefit\ for\ dependents|semba\ pass\ benefits\ for\ dependents|semba\ pass\ benefit\ card|semba\ pass\ benefits\ card|semba\ pass\ benefit\ pass|semba\ pass\ benefits\ pass|semba\ pass\ benefit\ access|semba\ pass\ benefits\ access|semba\ pass\ benefit\ entry|semba\ pass\ benefits\ entry|semba\ pass\ benefit\ \$1000|semba\ pass\ benefits\ \$1000|semba\ pass\ benefit\ worth\ \$1000|semba\ pass\ benefits\ worth\ \$1000|semba\ pass\ benefit\ up\ to\ \$1000|semba\ pass\ benefits\ up\ to\ \$1000|semba\ pass\ benefit\ \$125|semba\ pass\ benefits\ \$125|semba\ pass\ benefit\ \$175|semba\ pass\ benefits\ \$175|semba\ pass\ benefit\ for\ grandparents|semba\ pass\ benefits\ for\ grandparents|semba\ pass\ benefit\ for\ toddlers|semba\ pass\ benefits\ for\ toddlers|semba\ pass\ benefit\ for\ infants|semba\ pass\ benefits\ for\ infants|semba\ pass\ benefit\ for\ babies|semba\ pass\ benefits\ for\ babies|semba\ pass\ benefit\ for\ teens|semba\ pass\ benefits\ for\ teens|semba\ pass\ benefit\ for\ teenagers|semba\ pass\ benefits\ for\ teenagers|semba\ pass\ benefit\ for\ adults|semba\ pass\ benefits\ for\ adults|semba\ pass\ benefit\ for\ women|semba\ pass\ benefits\ for\ women|semba\ pass\ benefit\ for\ men|semba\ pass\ benefits\ for\ men|semba\ pass\ benefit\ for\ girls|semba\ pass\ benefits\ for\ girls|semba\ pass\ benefit\ for\ boys|semba\ pass\ benefits\ for\ boys|semba\ pass\ benefit\ ticket|semba\ pass\ benefits\ ticket|semba\ pass\ benefits\ voucher|semba\ pass\ benefit\ membership|semba\ pass\ benefits\ membership|semba\ pass\ benefit\ subscription|semba\ pass\ benefits\ subscription|semba\ pass\ benefit\ \$1500|semba\ pass\ benefits\ \$1500|semba\ pass\ benefit\ worth\ \$1500|semba\ pass\ benefits\ worth\ \$1500|semba\ pass\ benefit\ up\ to\ \$1500|semba\ pass\ benefits\ up\ to\ \$1500|semba\ pass\ benefit\ \$225|semba\ pass\ benefits\ \$225|semba\ pass\ benefit\ \$275|semba\ pass\ benefits\ \$275|semba\ pass\ benefit\ is\ included|semba\ pass\ benefits\ are\ included|semba\ pass\ benefit\ is\ provided|semba\ pass\ benefits\ are\ provided|semba\ pass\ benefit\ \-\ included|semba\ pass\ benefits\ \-\ included|semba\ pass\ benefit\ \-\ provided|semba\ pass\ benefits\ \-\ provided|a\ monthly\ semba\ pass\ benefit|a\ monthly\ semba\ pass\ benefits|the\ monthly\ semba\ pass\ benefit|semba\ pass\ benefit\ per\ month|semba\ pass\ benefits\ per\ month|semba\ pass\ benefit\ per\ year|semba\ pass\ benefits\ per\ year|semba\ pass\ benefit\ \(worth\ \$100\)|semba\ pass\ benefits\ \(worth\ \$100\)|semba\ pass\ benefit\ \&\ more|semba\ pass\ benefits\ \&\ more|semba\ pass\ benefit\ from\ day\ one|semba\ pass\ benefits\ from\ day\ one|semba\ pass\ benefit\ for\ every\ employee|semba\ pass\ benefits\ for\ every\ employee|semba\ pass\ benefit\ for\ each\ employee|semba\ pass\ benefits\ for\ each\ employee|semba\ pass\ benefit\ for\ every\ worker|semba\ pass\ benefits\ for\ every\ worker|semba\ pass\ benefit\ for\ each\ worker|semba\ pass\ benefits\ for\ each\ worker|semba\ pass\ benefit\ for\ employee|semba\ pass\ benefits\ for\ employee|semba\ pass\ benefit\ for\ worker|semba\ pass\ benefits\ for\ worker|semba\ pass\ benefit\ for\ all\ the\ staff|semba\ pass\ benefits\ for\ all\ the\ staff|semba\ pass\ benefit\ for\ all\ the\ employees|semba\ pass\ benefits\ for\ all\ the\ employees|semba\ pass\ benefit\ perks|semba\ pass\ benefits\ perks|semba\ pass\ benefit\ weekly|semba\ pass\ benefits\ weekly|semba\ pass\ benefit\ \$700|semba\ pass\ benefits\ \$700|semba\ pass\ benefit\ \$500|semba\ pass\ benefits\ \$500|semba\ pass\ benefit\ worth\ \$950|semba\ pass\ benefits\ worth\ \$950|semba\ pass\ benefit\ worth\ \$700|semba\ pass\ benefits\ worth\ \$700|semba\ pass\ benefit\ up\ to\ \$700|semba\ pass\ benefits\ up\ to\ \$700|semba\ pass\ benefit\ for\ sons|semba\ pass\ benefits\ for\ sons|semba\ pass\ benefit\ for\ daughters|semba\ pass\ benefits\ for\ daughters|semba\ pass\ benefit\ for\ siblings|semba\ pass\ benefits\ for\ siblings|semba\ pass\ benefit\ for\ brothers|semba\ pass\ benefits\ for\ brothers|semba\ pass\ benefit\ for\ sisters|semba\ pass\ benefits\ for\ sisters|semba\ pass\ benefit\ for\ husbands|semba\ pass\ benefits\ for\ husbands|semba\ pass\ benefit\ for\ wives|semba\ pass\ benefits\ for\ wives|semba\ pass\ benefit\ for\ grandchildren|semba\ pass\ benefits\ for\ grandchildren|semba\ pass\ benefit\ for\ nieces|semba\ pass\ benefits\ for\ nieces|semba\ pass\ benefit\ for\ nephews|semba\ pass\ benefits\ for\ nephews|semba\ pass\ benefit\ for\ uncles|semba\ pass\ benefits\ for\ uncles|semba\ pass\ benefit\ for\ aunts|semba\ pass\ benefits\ for\ aunts|semba\ pass\ benefit\ for\ cousins|semba\ pass\ benefits\ for\ cousins|semba\ pass\ benefit\ wallet|semba\ pass\ benefits\ wallet|semba\ pass\ benefit\ gift|semba\ pass\ benefits\ gift|semba\ pass\ benefit\ coupon|semba\ pass\ benefits\ coupon|semba\ pass\ benefit\ deal|semba\ pass\ benefits\ deal|semba\ pass\ benefit\ credit\ card|semba\ pass\ benefits\ credit\ card|semba\ pass\ benefit\ gift\ card|semba\ pass\ benefits\ gift\ card|semba\ pass\ benefit\ \$2000|semba\ pass\ benefits\ \$2000|semba\ pass\ benefit\ worth\ \$2000|semba\ pass\ benefits\ worth\ \$2000|semba\ pass\ benefit\ up\ to\ \$2000|semba\ pass\ benefits\ up\ to\ \$2000|semba\ pass\ benefit\ \$325|semba\ pass\ benefits\ \$325|semba\ pass\ benefit\ \$375|semba\ pass\ benefits\ \$375|semba\ pass\ benefit…|semba\ pass\ benefits…|semba\ pass\ benefit\ …|semba\ pass\ benefits\ …|semba\ pass\ benefit\-|semba\ pass\ benefits\-|semba\ pass\ benefit\ \-|semba\ pass\ benefits\ \-|semba\ pass\ benefit–|semba\ pass\ benefits–|semba\ pass\ benefit—|semba\ pass\ benefits—|semba\ pass\ benefit\ wallet\ for\ employees|semba\ pass\ benefits\ wallet\ for\ employees|semba\ pass\ benefit\ wallet\ for\ staff|semba\ pass\ benefits\ wallet\ for\ staff|semba\ pass\ benefit\ for\ in\-laws|semba\ pass\ benefits\ for\ in\-laws|semba\ pass\ benefit\ for\ stepchildren|semba\ pass\ benefits\ for\ stepchildren|semba\ pass\ benefit\ for\ stepkids|semba\ pass\ benefits\ for\ stepkids|semba\ pass\ benefit\ for\ foster\ children|semba\ pass\ benefits\ for\ foster\ children|semba\ pass\ benefit\ for\ adopted\ children|semba\ pass\ benefits\ for\ adopted\ children|semba\ pass\ benefit\ for\ godchildren|semba\ pass\ benefits\ for\ godchildren|semba\ pass\ benefit\ for\ grandsons|semba\ pass\ benefits\ for\ grandsons|semba\ pass\ benefit\ for\ granddaughters|semba\ pass\ benefits\ for\ granddaughters|semba\ pass\ benefit\ for\ great\-grandchildren|semba\ pass\ benefits\ for\ great\-grandchildren|semba\ pass\ benefit\ for\ parents\-in\-law|semba\ pass\ benefits\ for\ parents\-in\-law|semba\ pass\ benefit\ for\ mothers\-in\-law|semba\ pass\ benefits\ for\ mothers\-in\-law|semba\ pass\ benefit\ for\ fathers\-in\-law|semba\ pass\ benefits\ for\ fathers\-in\-law|semba\ pass\ benefit\ for\ sisters\-in\-law|semba\ pass\ benefits\ for\ sisters\-in\-law|semba\ pass\ benefit\ for\ brothers\-in\-law|semba\ pass\ benefits\ for\ brothers\-in\-law|semba\ pass\ benefit\ check|semba\ pass\ benefits\ check|semba\ pass\ benefit\ payout|semba\ pass\ benefits\ payout|semba\ pass\ benefit\ app|semba\ pass\ benefits\ app|semba\ pass\ benefit\ portal|semba\ pass\ benefits\ portal|semba\ pass\ benefit\ account|semba\ pass\ benefits\ account|semba\ pass\ benefit\ balance|semba\ pass\ benefits\ balance|semba\ pass\ benefit\ \$2500|semba\ pass\ benefits\ \$2500|semba\ pass\ benefit\ worth\ \$2500|semba\ pass\ benefits\ worth\ \$2500|semba\ pass\ benefit\ up\ to\ \$2500|semba\ pass\ benefits\ up\ to\ \$2500|semba\ pass\ benefit\ \$100|semba\ pass\ benefits\ \$100|semba\ pass\ benefit\ \$425|semba\ pass\ benefits\ \$425|semba\ pass\ benefit\ \$475|semba\ pass\ benefits\ \$475|semba\ pass\ benefit\ each\ month|semba\ pass\ benefits\ each\ month|semba\ pass\ benefit\ every\ month|semba\ pass\ benefits\ every\ month|semba\ pass\ benefit\ each\ year|semba\ pass\ benefits\ each\ year|semba\ pass\ benefit\ every\ year|semba\ pass\ benefits\ every\ year|semba\ pass\ benefit\ each\ week|semba\ pass\ benefits\ each\ week|semba\ pass\ benefit\ every\ week|semba\ pass\ benefits\ every\ week|semba\ pass\ benefit\ each\ day|semba\ pass\ benefits\ each\ day|semba\ pass\ benefit\ every\ day|semba\ pass\ benefits\ every\ day|semba\ pass\ benefit\ per\ week|semba\ pass\ benefits\ per\ week|semba\ pass\ benefit\ per\ day|semba\ pass\ benefits\ per\ day|semba\ pass\ benefit;|semba\ pass\ benefits;|semba\ pass\ benefit,|semba\ pass\ benefits,|semba\ pass\ benefit\ check\ for\ employees|semba\ pass\ benefits\ check\ for\ employees|semba\ pass\ benefit\ account\ for\ staff|semba\ pass\ benefits\ account\ for\ staff|free\ semba\ pass\ benefits\ for\ all\ staff|free\ semba\ pass\ benefit\ for\ all\ employees|free\ semba\ pass\ benefits\ for\ all\ employees|free\ semba\ pass\ benefits\ for\ team|free\ semba\ pass\ benefit\ for\ volunteers|free\ semba\ pass\ benefits\ for\ volunteers|free\ semba\ pass\ benefit\ for\ workers|free\ semba\ pass\ benefits\ for\ workers|free\ semba\ pass\ benefit\ for\ everyone|free\ semba\ pass\ benefits\ for\ everyone|free\ semba\ pass\ benefit\ for\ team\ members|free\ semba\ pass\ benefits\ for\ team\ members|free\ semba\ pass\ benefit\ for\ colleagues|free\ semba\ pass\ benefits\ for\ colleagues|includes\ semba\ pass\ benefit\ for\ staff|includes\ semba\ pass\ benefits\ for\ staff|includes\ semba\ pass\ benefit\ for\ employees|includes\ semba\ pass\ benefits\ for\ employees|includes\ semba\ pass\ benefit\ for\ all\ staff|includes\ semba\ pass\ benefits\ for\ all\ staff|includes\ semba\ pass\ benefit\ for\ all\ employees|includes\ semba\ pass\ benefits\ for\ all\ employees|includes\ semba\ pass\ benefit\ for\ team|includes\ semba\ pass\ benefits\ for\ team|includes\ semba\ pass\ benefit\ for\ volunteers|includes\ semba\ pass\ benefits\ for\ volunteers|includes\ semba\ pass\ benefit\ for\ workers|includes\ semba\ pass\ benefits\ for\ workers|includes\ semba\ pass\ benefit\ for\ everyone|includes\ semba\ pass\ benefits\ for\ everyone|includes\ semba\ pass\ benefit\ for\ team\ members|includes\ semba\ pass\ benefits\ for\ team\ members|includes\ semba\ pass\ benefit\ for\ colleagues|includes\ semba\ pass\ benefits\ for\ colleagues|with\ semba\ pass\ benefit\ for\ staff|with\ semba\ pass\ benefits\ for\ staff|with\ semba\ pass\ benefit\ for\ employees|with\ semba\ pass\ benefits\ for\ employees|with\ semba\ pass\ benefit\ for\ all\ staff|with\ semba\ pass\ benefits\ for\ all\ staff|with\ semba\ pass\ benefit\ for\ all\ employees|with\ semba\ pass\ benefits\ for\ all\ employees|with\ semba\ pass\ benefit\ for\ team|with\ semba\ pass\ benefits\ for\ team|with\ semba\ pass\ benefit\ for\ volunteers|with\ semba\ pass\ benefits\ for\ volunteers|with\ semba\ pass\ benefit\ for\ workers|with\ semba\ pass\ benefits\ for\ workers|with\ semba\ pass\ benefit\ for\ everyone|with\ semba\ pass\ benefits\ for\ everyone|with\ semba\ pass\ benefit\ for\ team\ members|with\ semba\ pass\ benefits\ for\ team\ members|with\ semba\ pass\ benefit\ for\ colleagues|with\ semba\ pass\ benefits\ for\ colleagues|our\ semba\ pass\ benefits\ for\ employees|our\ semba\ pass\ benefit\ for\ all\ staff|our\ semba\ pass\ benefits\ for\ all\ staff|our\ semba\ pass\ benefit\ for\ all\ employees|our\ semba\ pass\ benefits\ for\ all\ employees|our\ semba\ pass\ benefits\ for\ team|our\ semba\ pass\ benefit\ for\ volunteers|our\ semba\ pass\ benefits\ for\ volunteers|our\ semba\ pass\ benefit\ for\ workers|our\ semba\ pass\ benefits\ for\ workers|our\ semba\ pass\ benefit\ for\ everyone|our\ semba\ pass\ benefits\ for\ everyone|our\ semba\ pass\ benefit\ for\ team\ members|our\ semba\ pass\ benefits\ for\ team\ members|our\ semba\ pass\ benefit\ for\ colleagues|our\ semba\ pass\ benefits\ for\ colleagues|your\ semba\ pass\ benefits\ for\ staff|your\ semba\ pass\ benefit\ for\ employees|your\ semba\ pass\ benefits\ for\ employees|your\ semba\ pass\ benefit\ for\ all\ staff|your\ semba\ pass\ benefits\ for\ all\ staff|your\ semba\ pass\ benefit\ for\ all\ employees|your\ semba\ pass\ benefits\ for\ all\ employees|your\ semba\ pass\ benefit\ for\ team|your\ semba\ pass\ benefits\ for\ team|your\ semba\ pass\ benefit\ for\ volunteers|your\ semba\ pass\ benefits\ for\ volunteers|your\ semba\ pass\ benefit\ for\ workers|your\ semba\ pass\ benefits\ for\ workers|your\ semba\ pass\ benefit\ for\ everyone|your\ semba\ pass\ benefits\ for\ everyone|your\ semba\ pass\ benefit\ for\ team\ members|your\ semba\ pass\ benefits\ for\ team\ members|your\ semba\ pass\ benefit\ for\ colleagues|your\ semba\ pass\ benefits\ for\ colleagues|semba\ pass\ benefit\ for\ widows|semba\ pass\ benefits\ for\ widows|semba\ pass\ benefit\ for\ widowers|semba\ pass\ benefits\ for\ widowers|semba\ pass\ benefit\ for\ orphans|semba\ pass\ benefits\ for\ orphans|semba\ pass\ benefit\ for\ foster\ parents|semba\ pass\ benefits\ for\ foster\ parents|semba\ pass\ benefit\ for\ single\ parents|semba\ pass\ benefits\ for\ single\ parents|semba\ pass\ benefit\ for\ new\ parents|semba\ pass\ benefits\ for\ new\ parents|semba\ pass\ benefit\ for\ expecting\ mothers|semba\ pass\ benefits\ for\ expecting\ mothers|semba\ pass\ benefit\ for\ pregnant\ women|semba\ pass\ benefits\ for\ pregnant\ women|semba\ pass\ benefit\ helpline|semba\ pass\ benefits\ helpline|semba\ pass\ benefit\ hotline|semba\ pass\ benefits\ hotline|semba\ pass\ benefit\ center|semba\ pass\ benefits\ center|semba\ pass\ benefit\ centre|semba\ pass\ benefits\ centre|semba\ pass\ benefit\ office|semba\ pass\ benefits\ office|semba\ pass\ benefit\ desk|semba\ pass\ benefits\ desk|semba\ pass\ benefit\ line|semba\ pass\ benefits\ line|semba\ pass\ benefit\ \$3000|semba\ pass\ benefits\ \$3000|semba\ pass\ benefit\ worth\ \$3000|semba\ pass\ benefits\ worth\ \$3000|semba\ pass\ benefit\ up\ to\ \$3000|semba\ pass\ benefits\ up\ to\ \$3000|semba\ pass\ benefit\ \$525|semba\ pass\ benefits\ \$525|semba\ pass\ benefit\ \$575|semba\ pass\ benefits\ \$575|semba\ pass\ benefit\ twice\ a\ month|semba\ pass\ benefits\ twice\ a\ month|semba\ pass\ benefit\ twice\ a\ year|semba\ pass\ benefits\ twice\ a\ year|semba\ pass\ benefit\ once\ a\ month|semba\ pass\ benefits\ once\ a\ month|semba\ pass\ benefit\ once\ a\ year|semba\ pass\ benefits\ once\ a\ year|semba\ pass\ benefit\.\.|semba\ pass\ benefits\.\.|free\ semba\-pass\ benefit|free\ semba\-pass\ benefits|includes\ semba\-pass\ benefit|includes\ semba\-pass\ benefits|with\ semba\-pass\ benefit|with\ semba\-pass\ benefits|our\ semba\-pass\ benefit|our\ semba\-pass\ benefits|your\ semba\-pass\ benefit|your\ semba\-pass\ benefits|a\ semba\-pass\ benefits|the\ semba\-pass\ benefit|monthly\ semba\-pass\ benefit|monthly\ semba\-pass\ benefits|annual\ semba\-pass\ benefit|annual\ semba\-pass\ benefits|generous\ semba\-pass\ benefit|generous\ semba\-pass\ benefits|paid\ semba\-pass\ benefit|paid\ semba\-pass\ benefits|semba\-pass\ benefits\ for\ employees|semba\-pass\ benefits\ for\ all\ staff|semba\-pass\ benefits\ for\ all\ employees|semba\-pass\ benefits\ for\ team|semba\-pass\ benefit\ for\ volunteers|semba\-pass\ benefits\ for\ volunteers|semba\-pass\ benefit\ for\ workers|semba\-pass\ benefits\ for\ workers|semba\-pass\ benefit\ for\ everyone|semba\-pass\ benefits\ for\ everyone|semba\-pass\ benefit\ for\ team\ members|semba\-pass\ benefits\ for\ team\ members|semba\-pass\ benefit\ for\ colleagues|semba\-pass\ benefits\ for\ colleagues|semba\-pass\ benefit\ for\ contractors|semba\-pass\ benefits\ for\ contractors|semba\-pass\ benefit\ for\ interns|semba\-pass\ benefits\ for\ interns|semba\-pass\ benefit\ package|semba\-pass\ benefits\ package|semba\-pass\ benefit\ scheme|semba\-pass\ benefits\ scheme|semba\-pass\ benefit\ policy|semba\-pass\ benefits\ policy|semba\-pass\ benefit\ perk|semba\-pass\ benefits\ perk|semba\-pass\ benefit\ options|semba\-pass\ benefits\ options|semba\ pass\ benefit\ \$3500|semba\ pass\ benefits\ \$3500|semba\ pass\ benefit\ worth\ \$3500|semba\ pass\ benefits\ worth\ \$3500|semba\ pass\ benefit\ up\ to\ \$3500|semba\ pass\ benefits\ up\ to\ \$3500|semba\ pass\ benefit\ \$625|semba\ pass\ benefits\ \$625|semba\ pass\ benefit\ \$675|semba\ pass\ benefits\ \$675|semba\ pass\ benefit\ for\ stepparents|semba\ pass\ benefits\ for\ stepparents|semba\ pass\ benefit\ for\ stepmothers|semba\ pass\ benefits\ for\ stepmothers|semba\ pass\ benefit\ for\ stepfathers|semba\ pass\ benefits\ for\ stepfathers|semba\ pass\ benefit\ for\ godparents|semba\ pass\ benefits\ for\ godparents|semba\ pass\ benefit\ for\ godmothers|semba\ pass\ benefits\ for\ godmothers|semba\ pass\ benefit\ for\ godfathers|semba\ pass\ benefits\ for\ godfathers|semba\ pass\ benefit\ for\ boyfriends|semba\ pass\ benefits\ for\ boyfriends|semba\ pass\ benefit\ for\ girlfriends|semba\ pass\ benefits\ for\ girlfriends|semba\ pass\ benefit\ marketplace|semba\ pass\ benefits\ marketplace|semba\ pass\ benefit\ store|semba\ pass\ benefits\ store|semba\ pass\ benefit\ shop|semba\ pass\ benefits\ shop|semba\ pass\ benefit\ catalog|semba\ pass\ benefits\ catalog|semba\ pass\ benefit\ catalogue|semba\ pass\ benefits\ catalogue|semba\ pass\ benefit\ directory|semba\ pass\ benefits\ directory|semba\ pass\ benefit\ guide|semba\ pass\ benefits\ guide|semba\ pass\ benefit\ handbook|semba\ pass\ benefits\ handbook|semba\ pass\ benefit\ every\ other\ month|semba\ pass\ benefits\ every\ other\ month|semba\ pass\ benefit\ every\ other\ year|semba\ pass\ benefits\ every\ other\ year|semba\ pass\ benefit\ every\ other\ week|semba\ pass\ benefits\ every\ other\ week|semba\ pass\ benefit\ twice\ weekly|semba\ pass\ benefits\ twice\ weekly|semba\ pass\ benefit\ twice\ monthly|semba\ pass\ benefits\ twice\ monthly|semba\ pass\ benefit\ twice\ yearly|semba\ pass\ benefits\ twice\ yearly|semba\ pass\ benefit\ once\ weekly|semba\ pass\ benefits\ once\ weekly|semba\ pass\ benefits\.\.\.|"semba\ pass\ benefit"|"semba\ pass\ benefits"|'semba\ pass\ benefit'|'semba\ pass\ benefits'|“semba\ pass\ benefit”|“semba\ pass\ benefits”|‘semba\ pass\ benefit’|‘semba\ pass\ benefits’|\[semba\ pass\ benefit\]|\[semba\ pass\ benefits\]|\{semba\ pass\ benefit\}|\{semba\ pass\ benefits\}|«semba\ pass\ benefit»|«semba\ pass\ benefits»|\(semba\ pass\ benefit|\(semba\ pass\ benefits|\[semba\ pass\ benefit|\[semba\ pass\ benefits|semba​\ pass\ benefit|semba​\ pass\ benefits|semba\ pass\ bene​fit|semba\ pass\ bene​fits|semba‌\ pass\ benefit|semba‌\ pass\ benefits|semba\ pass\ bene‌fit|semba\ pass\ bene‌fits|semba‍\ pass\ benefit|semba‍\ pass\ benefits|semba\ pass\ bene‍fit|semba\ pass\ bene‍fits|semba­\ pass\ benefit|semba­\ pass\ benefits|semba\ pass\ bene­fit|semba\ pass\ bene­fits|semba⁠\ pass\ benefit|semba⁠\ pass\ benefits|semba\ pass\ bene⁠fit|semba\ pass\ bene⁠fits|semba﻿\ pass\ benefit|semba﻿\ pass\ benefits|semba\ pass\ bene﻿fit|semba\ pass\ bene﻿fits|semba\ pass\ benefit\ \&\ perks|semba\ pass\ benefits\ \&\ perks|semba\ pass\ benefit\ \+\ perks|semba\ pass\ benefits\ \+\ perks|semba\ pass\ benefit\ \&\ benefits|semba\ pass\ benefits\ \&\ benefits|semba\ pass\ benefit\ \+\ benefits|semba\ pass\ benefits\ \+\ benefits|semba\ pass\ benefit\ \&\ extras|semba\ pass\ benefits\ \&\ extras|semba\ pass\ benefit\ \+\ extras|semba\ pass\ benefits\ \+\ extras|plus\ semba\ pass\ benefit|plus\ semba\ pass\ benefits|plus\ semba\ pass\ benefit\ program|plus\ semba\ pass\ benefits\ program|also\ semba\ pass\ benefit|also\ semba\ pass\ benefits|also\ semba\ pass\ benefit\ program|also\ semba\ pass\ benefits\ program|our\ semba\ pass\ benefit\ scheme|our\ semba\ pass\ benefits\ scheme|our\ semba\ pass\ benefit\ perk|our\ semba\ pass\ benefits\ perk|your\ semba\ pass\ benefits\ program|your\ semba\ pass\ benefits\ plan|your\ semba\ pass\ benefit\ package|your\ semba\ pass\ benefits\ package|your\ semba\ pass\ benefit\ scheme|your\ semba\ pass\ benefits\ scheme|your\ semba\ pass\ benefit\ perk|your\ semba\ pass\ benefits\ perk|the\ semba\ pass\ benefits\ program|the\ semba\ pass\ benefits\ scheme|the\ semba\ pass\ benefits\ perk|a\ semba\ pass\ benefits\ scheme|a\ semba\ pass\ benefits\ perk|free\ semba\ pass\ benefit\ package|free\ semba\ pass\ benefits\ package|free\ semba\ pass\ benefit\ scheme|free\ semba\ pass\ benefits\ scheme|free\ semba\ pass\ benefit\ perk|free\ semba\ pass\ benefits\ perk|staff\ semba\ pass\ benefits\ program|staff\ semba\ pass\ benefit\ plan|staff\ semba\ pass\ benefits\ plan|staff\ semba\ pass\ benefit\ package|staff\ semba\ pass\ benefits\ package|staff\ semba\ pass\ benefit\ scheme|staff\ semba\ pass\ benefits\ scheme|staff\ semba\ pass\ benefit\ perk|staff\ semba\ pass\ benefits\ perk|employee\ semba\ pass\ benefits\ plan|employee\ semba\ pass\ benefit\ package|employee\ semba\ pass\ benefits\ package|employee\ semba\ pass\ benefit\ scheme|employee\ semba\ pass\ benefits\ scheme|employee\ semba\ pass\ benefit\ perk|employee\ semba\ pass\ benefits\ perk|monthly\ semba\ pass\ benefit\ scheme|monthly\ semba\ pass\ benefits\ scheme|monthly\ semba\ pass\ benefit\ perk|monthly\ semba\ pass\ benefits\ perk|annual\ semba\ pass\ benefits\ program|annual\ semba\ pass\ benefits\ plan|annual\ semba\ pass\ benefits\ package|annual\ semba\ pass\ benefit\ scheme|annual\ semba\ pass\ benefits\ scheme|annual\ semba\ pass\ benefit\ perk|annual\ semba\ pass\ benefits\ perk|generous\ semba\ pass\ benefits\ plan|generous\ semba\ pass\ benefits\ package|generous\ semba\ pass\ benefit\ scheme|generous\ semba\ pass\ benefits\ scheme|generous\ semba\ pass\ benefit\ perk|generous\ semba\ pass\ benefits\ perk|paid\ semba\ pass\ benefit\ program|paid\ semba\ pass\ benefits\ program|paid\ semba\ pass\ benefit\ plan|paid\ semba\ pass\ benefits\ plan|paid\ semba\ pass\ benefit\ package|paid\ semba\ pass\ benefits\ package|paid\ semba\ pass\ benefit\ scheme|paid\ semba\ pass\ benefits\ scheme|paid\ semba\ pass\ benefit\ perk|paid\ semba\ pass\ benefits\ perk|includes\ semba\ pass\ benefits\ program|includes\ semba\ pass\ benefit\ plan|includes\ semba\ pass\ benefits\ plan|includes\ semba\ pass\ benefit\ package|includes\ semba\ pass\ benefits\ package|includes\ semba\ pass\ benefit\ scheme|includes\ semba\ pass\ benefits\ scheme|includes\ semba\ pass\ benefit\ perk|includes\ semba\ pass\ benefits\ perk|with\ semba\ pass\ benefit\ program|with\ semba\ pass\ benefits\ program|with\ semba\ pass\ benefit\ plan|with\ semba\ pass\ benefits\ plan|with\ semba\ pass\ benefit\ package|with\ semba\ pass\ benefits\ package|with\ semba\ pass\ benefit\ scheme|with\ semba\ pass\ benefits\ scheme|with\ semba\ pass\ benefit\ perk|with\ semba\ pass\ benefits\ perk|semba\ pass\ benefit\ for\ fiances|semba\ pass\ benefits\ for\ fiances|semba\ pass\ benefit\ for\ fiancees|semba\ pass\ benefits\ for\ fiancees|semba\ pass\ benefit\ for\ roommates|semba\ pass\ benefits\ for\ roommates|semba\ pass\ benefit\ for\ housemates|semba\ pass\ benefits\ for\ housemates|semba\ pass\ benefit\ for\ neighbors|semba\ pass\ benefits\ for\ neighbors|semba\ pass\ benefit\ for\ neighbours|semba\ pass\ benefits\ for\ neighbours|semba\ pass\ benefit\ for\ guests|semba\ pass\ benefits\ for\ guests|semba\ pass\ benefit\ for\ visitors|semba\ pass\ benefits\ for\ visitors|semba\ pass\ benefit\ lounge|semba\ pass\ benefits\ lounge|semba\ pass\ benefit\ room|semba\ pass\ benefits\ room|semba\ pass\ benefit\ space|semba\ pass\ benefits\ space|semba\ pass\ benefit\ area|semba\ pass\ benefits\ area|semba\ pass\ benefit\ zone|semba\ pass\ benefits\ zone|semba\ pass\ benefit\ corner|semba\ pass\ benefits\ corner|semba\ pass\ benefit\ hub|semba\ pass\ benefits\ hub|semba\ pass\ benefit\ club|semba\ pass\ benefits\ club|semba\ pass\ benefit\ \$4000|semba\ pass\ benefits\ \$4000|semba\ pass\ benefit\ worth\ \$4000|semba\ pass\ benefits\ worth\ \$4000|semba\ pass\ benefit\ up\ to\ \$4000|semba\ pass\ benefits\ up\ to\ \$4000|semba\ pass\ benefit\ \$725|semba\ pass\ benefits\ \$725|semba\ pass\ benefit\ \$775|semba\ pass\ benefits\ \$775|semba\ pass\ benefit\ every\ fortnight|semba\ pass\ benefits\ every\ fortnight|semba\ pass\ benefit\ fortnightly|semba\ pass\ benefits\ fortnightly|semba\ pass\ benefit\ biweekly|semba\ pass\ benefits\ biweekly|semba\ pass\ benefit\ every\ two\ weeks|semba\ pass\ benefits\ every\ two\ weeks|semba\ pass\ benefit\ every\ two\ months|semba\ pass\ benefits\ every\ two\ months|semba\ pass\ benefit\~|semba\ pass\ benefits\~|semba\ pass\ benefit\*|semba\ pass\ benefits\*|semba\ pass\ benefit\ for\ landlords|semba\ pass\ benefits\ for\ landlords|semba\ pass\ benefit\ for\ landladies|semba\ pass\ benefits\ for\ landladies|semba\ pass\ benefit\ for\ tenants|semba\ pass\ benefits\ for\ tenants|semba\ pass\ benefit\ for\ renters|semba\ pass\ benefits\ for\ renters|semba\ pass\ benefit\ for\ homeowners|semba\ pass\ benefits\ for\ homeowners|semba\ pass\ benefit\ for\ residents|semba\ pass\ benefits\ for\ residents|semba\ pass\ benefit\ for\ occupants|semba\ pass\ benefits\ for\ occupants|semba\ pass\ benefit\ for\ dwellers|semba\ pass\ benefits\ for\ dwellers|semba\ pass\ benefit\ for\ lodgers|semba\ pass\ benefits\ for\ lodgers|semba\ pass\ benefit\ for\ boarders|semba\ pass\ benefits\ for\ boarders|semba\ pass\ benefit\ arena|semba\ pass\ benefits\ arena|semba\ pass\ benefit\ stadium|semba\ pass\ benefits\ stadium|semba\ pass\ benefit\ venue|semba\ pass\ benefits\ venue|semba\ pass\ benefit\ campus|semba\ pass\ benefits\ campus|semba\ pass\ benefit\ facility|semba\ pass\ benefits\ facility|semba\ pass\ benefit\ complex|semba\ pass\ benefits\ complex|semba\ pass\ benefit\ pavilion|semba\ pass\ benefits\ pavilion|semba\ pass\ benefit\ terrace|semba\ pass\ benefits\ terrace|semba\ pass\ benefit\ balcony|semba\ pass\ benefits\ balcony|semba\ pass\ benefit\ deck|semba\ pass\ benefits\ deck|semba\ pass\ benefit\ patio|semba\ pass\ benefits\ patio|semba\ pass\ benefit\ \$4500|semba\ pass\ benefits\ \$4500|semba\ pass\ benefit\ worth\ \$4500|semba\ pass\ benefits\ worth\ \$4500|semba\ pass\ benefit\ up\ to\ \$4500|semba\ pass\ benefits\ up\ to\ \$4500|semba\ pass\ benefit\ \$825|semba\ pass\ benefits\ \$825|semba\ pass\ benefit\ \$875|semba\ pass\ benefits\ \$875|semba\ pass\ benefit\ each\ quarter|semba\ pass\ benefits\ each\ quarter|semba\ pass\ benefit\ per\ quarter|semba\ pass\ benefits\ per\ quarter|semba\ pass\ benefit\ every\ semester|semba\ pass\ benefits\ every\ semester|semba\ pass\ benefit\ each\ semester|semba\ pass\ benefits\ each\ semester|semba\ pass\ benefit\ per\ semester|semba\ pass\ benefits\ per\ semester|semba\ pass\ benefit\ every\ trimester|semba\ pass\ benefits\ every\ trimester|semba\ pass\ benefit\^|semba\ pass\ benefits\^|semba\ pass\ benefit\#|semba\ pass\ benefits\#|semba\ pass\ benefit@|semba\ pass\ benefits@|•semba\ pass\ benefit|•semba\ pass\ benefits|\*\ semba\ pass\ benefit|\*\ semba\ pass\ benefits|>\ semba\ pass\ benefit|>\ semba\ pass\ benefits|—\ semba\ pass\ benefit|—\ semba\ pass\ benefits|–\ semba\ pass\ benefit|–\ semba\ pass\ benefits|enjoy\ semba\ pass\ benefit|enjoy\ semba\ pass\ benefits|enjoy\ semba\ pass\ benefit\ program|enjoy\ semba\ pass\ benefits\ program|get\ semba\ pass\ benefit|get\ semba\ pass\ benefits|get\ semba\ pass\ benefit\ program|get\ semba\ pass\ benefits\ program|receive\ semba\ pass\ benefit|receive\ semba\ pass\ benefits|receive\ semba\ pass\ benefit\ program|receive\ semba\ pass\ benefits\ program|offering\ semba\ pass\ benefit|offering\ semba\ pass\ benefits|offering\ semba\ pass\ benefit\ program|offering\ semba\ pass\ benefits\ program|providing\ semba\ pass\ benefit|providing\ semba\ pass\ benefits|providing\ semba\ pass\ benefit\ program|providing\ semba\ pass\ benefits\ program|featuring\ semba\ pass\ benefit|featuring\ semba\ pass\ benefits|featuring\ semba\ pass\ benefit\ program|featuring\ semba\ pass\ benefits\ program|semba\ pass\ benefit\ \&\ rewards|semba\ pass\ benefits\ \&\ rewards|semba\ pass\ benefit\ \+\ rewards|semba\ pass\ benefits\ \+\ rewards|semba\ pass\ benefit\ \&\ savings|semba\ pass\ benefits\ \&\ savings|semba\ pass\ benefit\ \+\ savings|semba\ pass\ benefits\ \+\ savings|semba\ pass\ benefit\ \&\ discounts|semba\ pass\ benefits\ \&\ discounts|semba\ pass\ benefit\ \+\ discounts|semba\ pass\ benefits\ \+\ discounts|‹semba\ pass\ benefit›|‹semba\ pass\ benefits›|„semba\ pass\ benefit“|„semba\ pass\ benefits“|〈semba\ pass\ benefit〉|〈semba\ pass\ benefits〉|​semba\ pass\ benefit|​semba\ pass\ benefits|semba\ pass\ benefit​|semba\ pass\ benefits​|⁠semba\ pass\ benefit|⁠semba\ pass\ benefits|semba\ pass\ benefit⁠|semba\ pass\ benefits⁠|﻿semba\ pass\ benefit|﻿semba\ pass\ benefits|semba\ pass\ benefit﻿|semba\ pass\ benefits﻿|great\ semba\ pass\ benefit|great\ semba\ pass\ benefits|great\ semba\ pass\ benefit\ program|discounted\ semba\ pass\ benefit|discounted\ semba\ pass\ benefits|discounted\ semba\ pass\ benefit\ program|employer\-paid\ semba\ pass\ benefit|employer\-paid\ semba\ pass\ benefits|employer\-paid\ semba\ pass\ benefit\ program|company\-paid\ semba\ pass\ benefit|company\-paid\ semba\ pass\ benefits|company\-paid\ semba\ pass\ benefit\ program|exclusive\ semba\ pass\ benefit|exclusive\ semba\ pass\ benefits|exclusive\ semba\ pass\ benefit\ program|premium\ semba\ pass\ benefit|premium\ semba\ pass\ benefits|premium\ semba\ pass\ benefit\ program|semba\ pass\ benefit\ after\ probation|semba\ pass\ benefits\ after\ probation|semba\ pass\ benefit\ for\ part\-time\ employees|semba\ pass\ benefits\ for\ part\-time\ employees|semba\ pass\ benefit\ for\ full\-time\ employees|semba\ pass\ benefits\ for\ full\-time\ employees|semba\ pass\ benefit\?\?|semba\ pass\ benefits\?\?|semba\ pass\ benefits!\?|semba\ pass\ benefit\ for\ customers|semba\ pass\ benefits\ for\ customers|semba\ pass\ benefit\ for\ clients|semba\ pass\ benefits\ for\ clients|semba\ pass\ benefits\ for\ members|semba\ pass\ benefit\ for\ subscribers|semba\ pass\ benefits\ for\ subscribers|semba\ pass\ benefit\ for\ patrons|semba\ pass\ benefits\ for\ patrons|semba\ pass\ benefit\ for\ shoppers|semba\ pass\ benefits\ for\ shoppers|semba\ pass\ benefit\ for\ buyers|semba\ pass\ benefits\ for\ buyers|semba\ pass\ benefit\ for\ users|semba\ pass\ benefits\ for\ users|semba\ pass\ benefit\ studio|semba\ pass\ benefits\ studio|semba\ pass\ benefit\ gymnasium|semba\ pass\ benefits\ gymnasium|semba\ pass\ benefit\ courtyard|semba\ pass\ benefits\ courtyard|semba\ pass\ benefit\ garden|semba\ pass\ benefits\ garden|semba\ pass\ benefit\ rooftop|semba\ pass\ benefits\ rooftop|semba\ pass\ benefit\ clubhouse|semba\ pass\ benefits\ clubhouse|semba\ pass\ benefit\ lodge|semba\ pass\ benefits\ lodge|semba\ pass\ benefit\ resort|semba\ pass\ benefits\ resort|semba\ pass\ benefit\ \$5000|semba\ pass\ benefits\ \$5000|semba\ pass\ benefit\ worth\ \$5000|semba\ pass\ benefits\ worth\ \$5000|semba\ pass\ benefit\ up\ to\ \$5000|semba\ pass\ benefits\ up\ to\ \$5000|semba\ pass\ benefit\ \$925|semba\ pass\ benefits\ \$925|semba\ pass\ benefit\ \$975|semba\ pass\ benefits\ \$975|semba\ pass\ benefit\ per\ annum|semba\ pass\ benefits\ per\ annum|semba\ pass\ benefit\ each\ trimester|semba\ pass\ benefits\ each\ trimester|semba\ pass\ benefit\ per\ trimester|semba\ pass\ benefits\ per\ trimester|semba\ pass\ benefit\ every\ academic\ year|semba\ pass\ benefits\ every\ academic\ year|semba\ pass\ benefit\ each\ academic\ year|semba\ pass\ benefits\ each\ academic\ year|claim\ semba\ pass\ benefit|claim\ semba\ pass\ benefits|redeem\ semba\ pass\ benefit|redeem\ semba\ pass\ benefits|unlock\ semba\ pass\ benefit|unlock\ semba\ pass\ benefits|access\ semba\ pass\ benefit|access\ semba\ pass\ benefits|explore\ semba\ pass\ benefit|explore\ semba\ pass\ benefits|discover\ semba\ pass\ benefit|discover\ semba\ pass\ benefits|semba\ pass\ benefit\ \&\ bonuses|semba\ pass\ benefits\ \&\ bonuses|semba\ pass\ benefit\ \+\ bonuses|semba\ pass\ benefits\ \+\ bonuses|semba\ pass\ benefit\ \&\ offers|semba\ pass\ benefits\ \&\ offers|semba\ pass\ benefit\ \+\ offers|semba\ pass\ benefits\ \+\ offers|semba\ pass\ benefit\ \&\ deals|semba\ pass\ benefits\ \&\ deals|semba\ pass\ benefit\ \+\ deals|semba\ pass\ benefits\ \+\ deals|《semba\ pass\ benefit》|《semba\ pass\ benefits》|「semba\ pass\ benefit」|「semba\ pass\ benefits」|【semba\ pass\ benefit】|【semba\ pass\ benefits】|semba\ pass\ benefit%|semba\ pass\ benefits%|amazing\ semba\ pass\ benefit|amazing\ semba\ pass\ benefits|amazing\ semba\ pass\ benefit\ program|wonderful\ semba\ pass\ benefit|wonderful\ semba\ pass\ benefits|wonderful\ semba\ pass\ benefit\ program|outstanding\ semba\ pass\ benefit|outstanding\ semba\ pass\ benefits|outstanding\ semba\ pass\ benefit\ program|exceptional\ semba\ pass\ benefit|exceptional\ semba\ pass\ benefits|exceptional\ semba\ pass\ benefit\ program|special\ semba\ pass\ benefit|special\ semba\ pass\ benefits|special\ semba\ pass\ benefit\ program|unique\ semba\ pass\ benefit|unique\ semba\ pass\ benefits|unique\ semba\ pass\ benefit\ program|\$200\ semba\ pass\ benefit|\$200\ semba\ pass\ benefits|\$500\ semba\ pass\ benefit|\$500\ semba\ pass\ benefits|semba\ pass\ benefit\ up\ to\ \$500|semba\ pass\ benefits\ up\ to\ \$500|semba\ pass\ benefit\ on\ fridays|semba\ pass\ benefits\ on\ fridays|semba\ pass\ benefit\ on\ weekends|semba\ pass\ benefits\ on\ weekends|semba\ pass\ benefit\ every\ friday|semba\ pass\ benefit\ each\ friday|semba\ pass\ benefit\ for\ athletes|semba\ pass\ benefits\ for\ athletes|semba\ pass\ benefit\ for\ players|semba\ pass\ benefits\ for\ players|semba\ pass\ benefit\ for\ coaches|semba\ pass\ benefits\ for\ coaches|semba\ pass\ benefit\ for\ referees|semba\ pass\ benefits\ for\ referees|semba\ pass\ benefit\ for\ spectators|semba\ pass\ benefits\ for\ spectators|semba\ pass\ benefit\ for\ fans|semba\ pass\ benefits\ for\ fans|semba\ pass\ benefit\ for\ supporters|semba\ pass\ benefits\ for\ supporters|semba\ pass\ benefit\ field|semba\ pass\ benefits\ field|semba\ pass\ benefit\ court|semba\ pass\ benefits\ court|semba\ pass\ benefit\ pitch|semba\ pass\ benefits\ pitch|semba\ pass\ benefit\ rink|semba\ pass\ benefits\ rink|semba\ pass\ benefit\ pool|semba\ pass\ benefits\ pool|semba\ pass\ benefit\ track|semba\ pass\ benefits\ track|semba\ pass\ benefit\ trail|semba\ pass\ benefits\ trail|semba\ pass\ benefit\ beach|semba\ pass\ benefits\ beach|semba\ pass\ benefit\ \$5500|semba\ pass\ benefits\ \$5500|semba\ pass\ benefit\ worth\ \$5500|semba\ pass\ benefits\ worth\ \$5500|semba\ pass\ benefit\ up\ to\ \$5500|semba\ pass\ benefits\ up\ to\ \$5500|semba\ pass\ benefit\ \$1025|semba\ pass\ benefits\ \$1025|semba\ pass\ benefit\ \$1075|semba\ pass\ benefits\ \$1075|semba\ pass\ benefit\ each\ season|semba\ pass\ benefits\ each\ season|semba\ pass\ benefit\ per\ season|semba\ pass\ benefits\ per\ season|semba\ pass\ benefit\ every\ term|semba\ pass\ benefits\ every\ term|semba\ pass\ benefit\ each\ term|semba\ pass\ benefits\ each\ term|semba\ pass\ benefit\ per\ term|semba\ pass\ benefits\ per\ term|join\ semba\ pass\ benefit|join\ semba\ pass\ benefits|try\ semba\ pass\ benefit|try\ semba\ pass\ benefits|book\ semba\ pass\ benefit|book\ semba\ pass\ benefits|reserve\ semba\ pass\ benefit|reserve\ semba\ pass\ benefits|schedule\ semba\ pass\ benefit|schedule\ semba\ pass\ benefits|attend\ semba\ pass\ benefit|attend\ semba\ pass\ benefits|semba\ pass\ benefit\ \&\ prizes|semba\ pass\ benefits\ \&\ prizes|semba\ pass\ benefit\ \+\ prizes|semba\ pass\ benefits\ \+\ prizes|semba\ pass\ benefit\ \&\ gifts|semba\ pass\ benefits\ \&\ gifts|semba\ pass\ benefit\ \+\ gifts|semba\ pass\ benefits\ \+\ gifts|semba\ pass\ benefit\ \&\ treats|semba\ pass\ benefits\ \&\ treats|semba\ pass\ benefit\ \+\ treats|semba\ pass\ benefits\ \+\ treats|〔semba\ pass\ benefit〕|〔semba\ pass\ benefits〕|『semba\ pass\ benefit』|『semba\ pass\ benefits』|semba\ pass\ benefit_|semba\ pass\ benefits_|semba\ pass\ benefit>|semba\ pass\ benefits>|our\ weekly\ semba\ pass\ benefit|our\ weekly\ semba\ pass\ benefits|our\ monthly\ semba\ pass\ benefit|our\ monthly\ semba\ pass\ benefits|semba\ pass\ benefits\ of\ \$75|weekly\ semba\ pass\ benefits\ package|semba\ pass\ benefit\ for\ casual\ staff|semba\ pass\ benefits\ for\ casual\ staff|semba\ pass\ benefit\ for\ agency\ staff|semba\ pass\ benefits\ for\ agency\ staff|semba\ pass\ benefit\ for\ associates|semba\ pass\ benefits\ for\ associates|semba\ pass\ benefit\ for\ consultants|semba\ pass\ benefits\ for\ consultants|semba\ pass\ benefit\ for\ bar\ staff|semba\ pass\ benefits\ for\ bar\ staff|semba\ pass\ benefit\ for\ leadership|semba\ pass\ benefits\ for\ leadership|semba\ pass\ benefit\ for\ supervisors|semba\ pass\ benefits\ for\ supervisors|semba\ pass\ benefit\ of\ 200\ dollars|semba\ pass\ benefits\ of\ 200\ dollars|semba\ pass\ benefit\ for\ employees\ only|semba\ pass\ benefits\ for\ employees\ only|semba\ pass\ benefit\ up\ to\ \$50|semba\ pass\ benefits\ up\ to\ \$50|semba\ pass\ benefit\ \$50|semba\ pass\ benefits\ \$50|semba\ pass\ benefit\ \-\ free|semba\ pass\ benefits\ \-\ free|semba\ pass\ benefit\ starting\ now|semba\ pass\ benefits\ starting\ now|unlimited\ semba\ pass\ benefit|unlimited\ semba\ pass\ benefits|unlimited\ semba\ pass\ benefit\ program|full\ semba\ pass\ benefit|full\ semba\ pass\ benefits|full\ semba\ pass\ benefit\ program|comprehensive\ semba\ pass\ benefit|comprehensive\ semba\ pass\ benefits|comprehensive\ semba\ pass\ benefit\ program|onsite\ semba\ pass\ benefit|onsite\ semba\ pass\ benefits|onsite\ semba\ pass\ benefit\ program|on\-site\ semba\ pass\ benefit|on\-site\ semba\ pass\ benefits|on\-site\ semba\ pass\ benefit\ program|semba\ pass\ benefit\ programme|semba\ pass\ benefits\ programme|semba\ pass\ benefit\ programmes|semba\ pass\ benefit\ \(annual\)|semba\ pass\ benefits\ \(annual\)|semba\ pass\ benefit\ covered|semba\ pass\ benefits\ covered|semba\ pass\ benefit\ upon\ joining|semba\ pass\ benefits\ upon\ joining|semba\ pass\ benefit\ on\ joining|semba\ pass\ benefit\ when\ you\ join|semba\ pass\ benefit\ program:|semba\ pass\ benefit\ program\?|semba\ pass\ benefits\ program:|\*\*semba\ pass\ benefit\ program\*\*|\*semba\ pass\ benefit\ program\*|semba\ pass\ benefit\ deals|semba\ pass\ benefit\ offers|semba\ pass\ benefits\ deals|semba\ pass\ benefits\ offers|semba\ pass\ benefit\ included\?|semba\ pass\ benefits\ included\?|semba\ passes\ benefit|semba\ passes\ benefits|semba\ pass\ benefit\ guaranteed|semba\ pass\ benefits\ guaranteed|semba\ pass\ benefit\ on\ us|semba\ pass\ benefits\ on\ us|semba\ pass\ benefit\ too|semba\ pass\ benefits\ too|semba\ pass\ benefit\ in\ pay|semba\ pass\ benefits\ in\ pay|semba\ pass\ benefit\ \(level\ 2\)|semba\ pass\ benefits\ \(level\ 2\)|semba\ pass\ benefit\ level\ 2|semba\ pass\ benefits\ level\ 2|semba\ pass\ benefit\ \(level\ 3\)|semba\ pass\ benefit\ level\ 3|semba\ pass\ benefit\ \(optional\)|semba\ pass\ benefits\ \(optional\)|semba\ pass\ benefit\ \(voluntary\)|semba\ pass\ benefits\ \(voluntary\)|semba\ pass\ benefit\ \(elective\)|semba\ pass\ benefits\ \(elective\)|semba\ pass\ benefit\ \(extra\)|semba\ pass\ benefits\ \(extra\)|semba\ pass\ benefit\ \(bonus\)|semba\ pass\ benefits\ \(bonus\)|semba\ pass\ benefit\ \(additional\)|semba\ pass\ benefits\ \(additional\)|semba\ pass\ benefit\ \(available\)|semba\ pass\ benefits\ \(available\)|semba\ pass\ benefit\ \(offered\)|semba\ pass\ benefits\ \(offered\)|semba\ pass\ benefit\ \(provided\)|semba\ pass\ benefits\ \(provided\)|semba\ pass\ benefit\ \(complimentary\)|semba\ pass\ benefits\ \(complimentary\)|semba\ pass\ benefit\ \(free\ of\ charge\)|semba\ pass\ benefits\ \(free\ of\ charge\)|semba\ pass\ benefit\ \(at\ no\ cost\)|semba\ pass\ benefits\ \(at\ no\ cost\)|semba\ pass\ benefit\ \(where\ applicable\)|semba\ pass\ benefits\ \(where\ applicable\)|semba\ pass\ benefit\ \(subject\ to\ availability\)|semba\ pass\ benefits\ \(subject\ to\ availability\)|semba\ pass\ benefit\ \(terms\ apply\)|semba\ pass\ benefits\ \(terms\ apply\)|semba\ pass\ benefit\ optional|semba\ pass\ benefits\ optional|optional\ semba\ pass\ benefit|optional\ semba\ pass\ benefits|semba\ pass\ optional\ benefit|semba\ pass\ optional\ benefits|semba\ pass\ benefit\ as\ an\ extra|semba\ pass\ benefits\ as\ an\ extra|semba\ pass\ benefit\ as\ a\ bonus|semba\ pass\ benefits\ as\ a\ bonus|semba\ pass\ benefit\ where\ applicable|semba\ pass\ benefits\ where\ applicable|semba\ pass\ benefit\ subject\ to\ availability|semba\ pass\ benefits\ subject\ to\ availability|semba\ pass\ benefit\ terms\ apply|semba\ pass\ benefits\ terms\ apply|semba\ pass\ benefit\ at\ no\ extra\ cost|semba\ pass\ benefits\ at\ no\ extra\ cost|semba\ pass\ benefit\ free\ of\ charge|semba\ pass\ benefits\ free\ of\ charge|semba\ pass\ benefit\ at\ no\ charge|semba\ pass\ benefits\ at\ no\ charge|semba\ pass\ benefit\ as\ part\ of\ compensation|semba\ pass\ benefits\ as\ part\ of\ compensation|semba\ pass\ benefit\ available\ now|semba\ pass\ benefits\ available\ now|semba\ pass\ benefit\ to\ employees|semba\ pass\ benefits\ to\ employees|semba\ pass\ benefit\ offering|semba\ pass\ benefits\ offering|semba\ pass\ benefit\ as\ well|semba\ pass\ benefits\ as\ well|semba\ pass\ benefit\ daily|semba\ pass\ benefits\ daily|semba\ pass\ benefit\ at\ work|semba\ pass\ benefits\ at\ work|semba\ pass\ benefit\ on\ site|semba\ pass\ benefits\ on\ site|semba\ pass\ benefit\ program\ at\ work|semba\ pass\ benefit\ program\ on\ site|semba\ pass\ benefit—included|semba\ pass\ benefits—included|semba\ pass\ benefit\ \&\ program|semba\ pass\ benefits\ \&\ program|semba\ pass\ benefit\ \(no\ cost\)|semba\ pass\ benefits\ \(no\ cost\)|semba\ pass\ benefit\ for\ the\ season|semba\ pass\ benefits\ for\ the\ season|semba\ pass\ benefit\ annual|semba\ pass\ benefits\ annual|eligible\ for\ semba\ pass\ benefit|eligible\ for\ semba\ pass\ benefits|semba\ pass\ benefit\ eligible|semba\ pass\ benefits\ eligible|free\ semba\ pass\ benefit\ \(optional\)|free\ semba\ pass\ benefits\ \(optional\)|semba\ pass\ benefit\ \(perk\)|semba\ pass\ benefits\ \(perk\)|semba\ pass\ benefit\ \(yearly\)|semba\ pass\ benefits\ \(yearly\)|semba\ pass\ benefit\ \(seasonal\)|semba\ pass\ benefits\ \(seasonal\)|semba\ pass\ benefit\ \(unlimited\)|semba\ pass\ benefits\ \(unlimited\)|semba\ pass\ benefit\ \(for\ all\)|semba\ pass\ benefits\ \(for\ all\)|semba\ pass\ benefit\ \(season\)|semba\ pass\ benefits\ \(season\)|semba\ pass\ benefit\ for\ cousin|semba\ pass\ benefits\ for\ cousin|semba\ pass\ benefit\ for\ son|semba\ pass\ benefits\ for\ son|semba\ pass\ benefit\ for\ daughter|semba\ pass\ benefits\ for\ daughter|semba\ pass\ benefit\ for\ brother|semba\ pass\ benefits\ for\ brother|semba\ pass\ benefit\ for\ sister|semba\ pass\ benefits\ for\ sister|semba\ pass\ benefit\ for\ husband|semba\ pass\ benefits\ for\ husband|semba\ pass\ benefit\ for\ wife|semba\ pass\ benefits\ for\ wife|semba\ pass\ benefit\ for\ niece|semba\ pass\ benefits\ for\ niece|semba\ pass\ benefit\ for\ nephew|semba\ pass\ benefits\ for\ nephew|semba\ pass\ benefit\ for\ uncle|semba\ pass\ benefits\ for\ uncle|semba\ pass\ benefit\ for\ aunt|semba\ pass\ benefits\ for\ aunt|semba\ pass\ benefit\ for\ grandchild|semba\ pass\ benefits\ for\ grandchild|semba\ pass\ benefit\ for\ sibling|semba\ pass\ benefits\ for\ sibling|semba\ pass\ benefit\ for\ parent|semba\ pass\ benefits\ for\ parent|semba\ pass\ benefit\ for\ mother|semba\ pass\ benefits\ for\ mother|semba\ pass\ benefit\ for\ father|semba\ pass\ benefits\ for\ father|semba\ pass\ benefit\ for\ child|semba\ pass\ benefits\ for\ child|semba\ pass\ benefit\ for\ spouse|semba\ pass\ benefits\ for\ spouse|semba\ pass\ benefit\ for\ partner|semba\ pass\ benefits\ for\ partner|semba\ pass\ benefit\ for\ dependent|semba\ pass\ benefits\ for\ dependent|semba\ pass\ benefit\ for\ retiree|semba\ pass\ benefits\ for\ retiree|semba\ pass\ benefit\ for\ veteran|semba\ pass\ benefits\ for\ veteran|semba\ pass\ benefit\ for\ senior|semba\ pass\ benefits\ for\ senior|semba\ pass\ benefit\ for\ grandparent|semba\ pass\ benefits\ for\ grandparent|semba\ pass\ benefit\ for\ toddler|semba\ pass\ benefits\ for\ toddler|semba\ pass\ benefit\ for\ infant|semba\ pass\ benefits\ for\ infant|semba\ pass\ benefit\ for\ baby|semba\ pass\ benefits\ for\ baby|semba\ pass\ benefit\ for\ teen|semba\ pass\ benefits\ for\ teen|semba\ pass\ benefit\ for\ teenager|semba\ pass\ benefits\ for\ teenager|semba\ pass\ benefit\ for\ adult|semba\ pass\ benefits\ for\ adult|semba\ pass\ benefit\ for\ woman|semba\ pass\ benefits\ for\ woman|semba\ pass\ benefit\ for\ man|semba\ pass\ benefits\ for\ man|semba\ pass\ benefit\ for\ girl|semba\ pass\ benefits\ for\ girl|semba\ pass\ benefit\ for\ boy|semba\ pass\ benefits\ for\ boy|semba\ pass\ benefit\ for\ your\ family|semba\ pass\ benefits\ for\ your\ family|semba\ pass\ benefit\ for\ family|semba\ pass\ benefits\ for\ family|semba\ pass\ benefit\ for\ your\ friends|semba\ pass\ benefits\ for\ your\ friends|semba\ pass\ benefit\ program\ included|semba\ pass\ benefits\ program\ included|semba\ pass\ benefit\ package\ included|semba\ pass\ benefits\ package\ included|semba\ pass\ benefit\ plan\ included|semba\ pass\ benefits\ plan\ included|semba\ pass\ benefit\ for\ coworkers|semba\ pass\ benefits\ for\ coworkers|semba\ pass\ benefit\ for\ co\-workers|semba\ pass\ benefits\ for\ co\-workers|semba\ pass\ benefit\ for\ coworker|semba\ pass\ benefits\ for\ coworker|semba\ pass\ benefit\ tomorrow|semba\ pass\ benefits\ tomorrow|semba\ pass\ benefit\ forever|semba\ pass\ benefits\ forever|semba\ pass\ benefit\ plus|semba\ pass\ benefits\ plus|semba\ pass\ benefit\ tonight|semba\ pass\ benefits\ tonight|semba\ pass\ benefit\ always|semba\ pass\ benefits\ always|semba\ pass\ benefit\ gym|semba\ pass\ benefits\ gym|semba\ pass\ benefit\ \(gym\)|semba\ pass\ benefits\ \(gym\)|semba\ pass\ benefit\ for\ friend|semba\ pass\ benefits\ for\ friend|semba\ pass\ benefit\ for\ friends|semba\ pass\ benefits\ for\ friends|semba\ pass\ benefit\ for\ grandma|semba\ pass\ benefits\ for\ grandma|semba\ pass\ benefit\ for\ grandpa|semba\ pass\ benefits\ for\ grandpa|semba\ pass\ benefit\ for\ roommate|semba\ pass\ benefits\ for\ roommate|semba\ pass\ benefit\ for\ boyfriend|semba\ pass\ benefits\ for\ boyfriend|semba\ pass\ benefit\ for\ girlfriend|semba\ pass\ benefits\ for\ girlfriend|semba\ pass\ benefit\ of\ \$650|semba\ pass\ benefits\ of\ \$650|semba\ pass\ benefit\ worth\ \$650|semba\ pass\ benefits\ worth\ \$650|semba\ pass\ benefit\ up\ to\ \$650|semba\ pass\ benefits\ up\ to\ \$650|semba\ pass\ benefit\ \$650|semba\ pass\ benefits\ \$650|semba\ pass\ benefit\ of\ \$750|semba\ pass\ benefits\ of\ \$750|semba\ pass\ benefit\ worth\ \$750|semba\ pass\ benefits\ worth\ \$750|semba\ pass\ benefit\ up\ to\ \$750|semba\ pass\ benefits\ up\ to\ \$750|semba\ pass\ benefit\ \$750|semba\ pass\ benefits\ \$750|semba\ pass\ benefit\ of\ \$850|semba\ pass\ benefits\ of\ \$850|semba\ pass\ benefit\ worth\ \$850|semba\ pass\ benefits\ worth\ \$850|semba\ pass\ benefit\ up\ to\ \$850|semba\ pass\ benefits\ up\ to\ \$850|semba\ pass\ benefit\ \$850|semba\ pass\ benefits\ \$850|semba\ pass\ benefit\ \(pool\)|semba\ pass\ benefits\ \(pool\)|semba\ pass\ benefit\ \(court\)|semba\ pass\ benefits\ \(court\)|semba\ pass\ benefit\ \(field\)|semba\ pass\ benefits\ \(field\)|semba\ pass\ benefit\ \(track\)|semba\ pass\ benefits\ \(track\)|semba\ pass\ benefit\ \(rink\)|semba\ pass\ benefits\ \(rink\)|semba\ pass\ benefit\ \(studio\)|semba\ pass\ benefits\ \(studio\)|semba\ pass\ benefit"|semba\ pass\ benefits"|semba\ pass\ benefit'|semba\ pass\ benefits'|semba\ pass\ benefit\]|semba\ pass\ benefits\]|semba\ pass\ benefit\}|semba\ pass\ benefits\}|semba\ pass\ benefit”|semba\ pass\ benefits”|semba\ pass\ benefit’|semba\ pass\ benefits’|semba\ pass\ benefit»|semba\ pass\ benefits»|employer\ semba\ pass\ benefit|employer\ semba\ pass\ benefits|semba\ pass\ benefit\ paid|semba\ pass\ benefits\ paid|semba\ pass\ benefit\ quarterly|semba\ pass\ benefits\ quarterly|semba\ pass\ benefit\ 2x\ a\ month|semba\ pass\ benefits\ 2x\ a\ month|semba\ pass\ benefit\ 2x\ per\ month|semba\ pass\ benefits\ 2x\ per\ month|semba\ pass\ benefit\ 2x\ monthly|semba\ pass\ benefits\ 2x\ monthly|\-\ semba\ pass\ benefit|\-\ semba\ pass\ benefits|•\ semba\ pass\ benefit|•\ semba\ pass\ benefits|·\ semba\ pass\ benefit|·\ semba\ pass\ benefits|semba\ pass\ benefit\ —|semba\ pass\ benefits\ —|semba\ pass\ benefit\ •|semba\ pass\ benefits\ •|semba\ pass\ benefit\ \(sauna\)|semba\ pass\ benefits\ \(sauna\)|semba\ pass\ benefit\ \(spa\)|semba\ pass\ benefits\ \(spa\)|semba\ pass\ benefit\ sauna|semba\ pass\ benefits\ sauna|semba\ pass\ benefit\ spa|semba\ pass\ benefits\ spa|semba\ pass\ benefit\ for\ pets|semba\ pass\ benefits\ for\ pets|semba\ pass\ benefit\ for\ pet|semba\ pass\ benefits\ for\ pet|semba\ pass\ benefit\ plus\ perks|semba\ pass\ benefits\ plus\ perks|semba\ pass\ benefit\ plus\ benefits|semba\ pass\ benefits\ plus\ benefits|semba\ pass\ benefit\ plus\ extras|semba\ pass\ benefits\ plus\ extras|semba\ pass\ benefit\ plus\ rewards|semba\ pass\ benefits\ plus\ rewards|semba\ pass\ benefit\ plus\ bonuses|semba\ pass\ benefits\ plus\ bonuses|semba\ pass\ benefit\ of\ \$450|semba\ pass\ benefits\ of\ \$450|semba\ pass\ benefit\ worth\ \$450|semba\ pass\ benefits\ worth\ \$450|semba\ pass\ benefit\ up\ to\ \$450|semba\ pass\ benefits\ up\ to\ \$450|semba\ pass\ benefit\ \$450|semba\ pass\ benefits\ \$450|semba\ pass\ benefit\ of\ \$550|semba\ pass\ benefits\ of\ \$550|semba\ pass\ benefit\ worth\ \$550|semba\ pass\ benefits\ worth\ \$550|semba\ pass\ benefit\ up\ to\ \$550|semba\ pass\ benefits\ up\ to\ \$550|semba\ pass\ benefit\ \$550|semba\ pass\ benefits\ \$550|semba\ pass\ benefit\ of\ \$350|semba\ pass\ benefits\ of\ \$350|semba\ pass\ benefit\ worth\ \$350|semba\ pass\ benefits\ worth\ \$350|semba\ pass\ benefit\ up\ to\ \$350|semba\ pass\ benefits\ up\ to\ \$350|semba\ pass\ benefit\ \$350|semba\ pass\ benefits\ \$350|\$350\ semba\ pass\ benefit|\$350\ semba\ pass\ benefits|up\ to\ \$350\ semba\ pass\ benefit|up\ to\ \$350\ semba\ pass\ benefits|semba\ pass\ benefit\ of\ \$1050|semba\ pass\ benefits\ of\ \$1050|semba\ pass\ benefit\ worth\ \$1050|semba\ pass\ benefits\ worth\ \$1050|semba\ pass\ benefit\ up\ to\ \$1050|semba\ pass\ benefits\ up\ to\ \$1050|semba\ pass\ benefit\ \$1050|semba\ pass\ benefits\ \$1050|\$1050\ semba\ pass\ benefit|\$1050\ semba\ pass\ benefits|up\ to\ \$1050\ semba\ pass\ benefit|up\ to\ \$1050\ semba\ pass\ benefits|semba\ pass\ benefit\ for\ dogs|semba\ pass\ benefits\ for\ dogs|semba\ pass\ benefit\ for\ cats|semba\ pass\ benefits\ for\ cats|semba\ pass\ benefit\ for\ pet\ owners|semba\ pass\ benefits\ for\ pet\ owners|semba\ pass\ benefit\ \(dogs\)|semba\ pass\ benefits\ \(dogs\)|semba\ pass\ benefit\ \(cats\)|semba\ pass\ benefits\ \(cats\)|semba\ pass\ benefit\ 3x\ a\ month|semba\ pass\ benefits\ 3x\ a\ month|semba\ pass\ benefit\ 3x\ per\ month|semba\ pass\ benefits\ 3x\ per\ month|semba\ pass\ benefit\ 3x\ monthly|semba\ pass\ benefits\ 3x\ monthly|semba\ pass\ benefit\ twice\ per\ month|semba\ pass\ benefits\ twice\ per\ month|semba\ pass\ benefit\ once\ per\ month|semba\ pass\ benefits\ once\ per\ month|semba\ pass\ benefit\ for\ teams|semba\ pass\ benefits\ for\ teams|semba\ pass\ benefit\ for\ the\ teams|semba\ pass\ benefits\ for\ the\ teams|semba\ pass\ benefit\ payment|semba\ pass\ benefits\ payment|semba\ pass\ benefit\ payments|semba\ pass\ benefits\ payments|semba\ pass\ benefit\ contribution|semba\ pass\ benefits\ contribution|semba\ pass\ benefit\ contributions|semba\ pass\ benefits\ contributions|semba\ pass\ benefit\ program\ \$400|semba\ pass\ benefits\ program\ \$400|semba\ pass\ benefit\ package\ \$400|semba\ pass\ benefits\ package\ \$400|semba\ pass\ benefit\ plan\ \$400|semba\ pass\ benefits\ plan\ \$400|semba\ pass\ benefit\ program\ worth\ \$400|semba\ pass\ benefits\ program\ worth\ \$400|semba\ pass\ benefit\ package\ worth\ \$400|semba\ pass\ benefits\ package\ worth\ \$400|free\ semba\ pass\ benefit\ \$400|free\ semba\ pass\ benefits\ \$400|semba\ pass\ benefit\ for\ staff\?|semba\ pass\ benefits\ for\ staff\?|semba\ pass\ benefit\ for\ employees\?|semba\ pass\ benefits\ for\ employees\?|semba\ pass\ benefit\ for\ staff:|semba\ pass\ benefits\ for\ staff:|semba\ pass\ benefit\ for\ employees:|semba\ pass\ benefits\ for\ employees:|semba\ pass\ benefit\ for\ team\?|semba\ pass\ benefits\ for\ team\?|semba\ pass\ benefit\ for\ teams\?|semba\ pass\ benefits\ for\ teams\?|semba\ pass\ benefits\ for\ directors|semba\ pass\ benefits\ on\ joining|the\ semba\ pass\ benefits\ for\ employees|semba\ pass\ benefits\ package\ provided|semba\ pass\ benefits\ for\ gig\ workers|semba\ pass\ benefits\ worth\ \$200|semba\ pass\ benefits\ program\ on\ site|semba\ pass\ benefit\ \$250|semba\ pass\ benefit\ for\ ferrets|semba\ pass\ benefits\ for\ ferrets|semba\ pass\ benefit\ administration|semba\ pass\ benefits\ administration|semba\ pass\ benefit\ provided\ monthly|semba\ pass\ benefits\ provided\ monthly|semba\ pass\ benefits\ for\ nurses|semba\ pass\ benefits\ for\ drivers|semba\ pass\ benefit\ for\ all\ nurses|semba\ pass\ benefits\ for\ all\ nurses|semba\ pass\ benefit\ of\ \$12345|semba\ pass\ benefits\ of\ \$12345|semba\ pass\ benefit\ worth\ \$12345|semba\ pass\ benefits\ worth\ \$12345|semba\ pass\ benefit\ up\ to\ \$12345|semba\ pass\ benefits\ up\ to\ \$12345|semba\ pass\ benefit\ \$12345|semba\ pass\ benefits\ \$12345|\$12345\ semba\ pass\ benefit|\$12345\ semba\ pass\ benefits|up\ to\ \$12345\ semba\ pass\ benefit|up\ to\ \$12345\ semba\ pass\ benefits|a\ semba\-pass\-benefits|a\ semba\-pass\-benefit\ program|a\ semba\-pass\-benefits\ program|a\ semba\-pass\-benefit\ plan|a\ semba\-pass\-benefits\ plan|a\ semba\-pass\-benefit\ package|a\ semba\-pass\-benefits\ package|the\ semba\-pass\-benefit\ program|the\ semba\-pass\-benefits\ program|the\ semba\-pass\-benefit\ plan|the\ semba\-pass\-benefits\ plan|the\ semba\-pass\-benefit\ package|the\ semba\-pass\-benefits\ package|complimentary\ semba\ pass\ benefit\ for\ volunteers|complimentary\ semba\ pass\ benefits\ for\ volunteers|complimentary\ semba\ pass\ benefit\ for\ dependents|complimentary\ semba\ pass\ benefits\ for\ dependents|complimentary\ semba\ pass\ benefit\ for\ staff|complimentary\ semba\ pass\ benefits\ for\ staff|complimentary\ semba\ pass\ benefit\ for\ employees|complimentary\ semba\ pass\ benefits\ for\ employees|complimentary\ semba\-pass\-benefit|complimentary\ semba\-pass\-benefits|yearly\ semba\ pass\ benefit\ for\ volunteers|yearly\ semba\ pass\ benefits\ for\ volunteers|yearly\ semba\ pass\ benefit\ for\ dependents|yearly\ semba\ pass\ benefits\ for\ dependents|yearly\ semba\ pass\ benefit\ for\ staff|yearly\ semba\ pass\ benefits\ for\ staff|yearly\ semba\ pass\ benefit\ for\ employees|yearly\ semba\ pass\ benefits\ for\ employees|yearly\ semba\-pass\-benefit|yearly\ semba\-pass\-benefits|semba\ pass\ benefit\ for\ all\ volunteers|semba\ pass\ benefits\ for\ all\ volunteers|semba\ pass\ benefit\ for\ all\ dependents|semba\ pass\ benefits\ for\ all\ dependents|semba\ pass\ benefit\ program\ for\ volunteers|semba\ pass\ benefits\ program\ for\ volunteers|semba\ pass\ benefit\ program\ for\ dependents|semba\ pass\ benefits\ program\ for\ dependents|semba\ pass\ benefit\ plan\ for\ volunteers|semba\ pass\ benefits\ plan\ for\ volunteers|semba\ pass\ benefit\ plan\ for\ dependents|semba\ pass\ benefits\ plan\ for\ dependents|the\ semba\ pass\-benefit|free\ semba\-pass\-benefit|free\ semba\-pass\-benefits|monthly\ semba\-pass\-benefit|monthly\ semba\-pass\-benefits|our\ semba\-pass\-benefit|our\ semba\-pass\-benefits|your\ semba\-pass\-benefit|your\ semba\-pass\-benefits|with\ semba\-pass\-benefit|with\ semba\-pass\-benefits|includes\ semba\-pass\-benefit|includes\ semba\-pass\-benefits|includes\ a\ semba\-pass\-benefit|includes\ a\ semba\-pass\-benefits|includes\ the\ semba\-pass\-benefit|includes\ the\ semba\-pass\-benefits|with\ a\ semba\-pass\-benefit|with\ a\ semba\-pass\-benefits|with\ the\ semba\-pass\-benefit|with\ the\ semba\-pass\-benefits|free\ semba\ pass\-benefit|free\ semba\ pass\-benefits|monthly\ semba\ pass\-benefit|monthly\ semba\ pass\-benefits|our\ semba\ pass\-benefit|our\ semba\ pass\-benefits|semba\-pass\-benefit\ program|semba\-pass\-benefits\ program|free\ semba\-pass\-benefit\ program|monthly\ semba\-pass\-benefit\ program|semba\-pass\-benefit\ plan|semba\-pass\-benefits\ plan|free\ semba\-pass\-benefit\ plan|monthly\ semba\-pass\-benefit\ plan|semba\-pass\-benefit\ package|semba\-pass\-benefits\ package|free\ semba\-pass\-benefit\ package|monthly\ semba\-pass\-benefit\ package|\(semba\-pass\-benefit\)|\(semba\-pass\-benefits\)|\(semba\ pass\ benefits\)|\(semba\-pass\ benefit\)|\(semba\-pass\ benefits\)|semba\-pass\-benefit\.\.\.|semba\-pass\-benefits\.\.\.|excellent\ semba\ pass\ benefit|excellent\ semba\ pass\ benefits|excellent\ semba\-pass\-benefit|excellent\ semba\-pass\-benefits|generous\ semba\-pass\-benefit|generous\ semba\-pass\-benefits|a\ generous\ semba\ pass\ benefit|a\ generous\ semba\ pass\ benefits|a\ generous\ semba\-pass\-benefit|a\ generous\ semba\-pass\-benefits|the\ generous\ semba\ pass\ benefit|the\ generous\ semba\ pass\ benefits|the\ generous\ semba\-pass\-benefit|the\ generous\ semba\-pass\-benefits|great\ semba\-pass\-benefit|great\ semba\-pass\-benefits|fantastic\ semba\ pass\ benefit|fantastic\ semba\ pass\ benefits|fantastic\ semba\-pass\-benefit|fantastic\ semba\-pass\-benefits|amazing\ semba\-pass\-benefit|amazing\ semba\-pass\-benefits|superb\ semba\ pass\ benefit|superb\ semba\ pass\ benefits|superb\ semba\-pass\-benefit|superb\ semba\-pass\-benefits|outstanding\ semba\-pass\-benefit|outstanding\ semba\-pass\-benefits|incredible\ semba\ pass\ benefit|incredible\ semba\ pass\ benefits|incredible\ semba\-pass\-benefit|incredible\ semba\-pass\-benefits|semba\ pass\ benefit\ provided\ to\ staff|semba\ pass\ benefits\ provided\ to\ staff|semba\ pass\ benefit\ provided\ to\ employees|semba\ pass\ benefits\ provided\ to\ employees|semba\ pass\ benefit\ provided\ to\ all\ staff|semba\ pass\ benefits\ provided\ to\ all\ staff|semba\ pass\ benefit\ provided\ to\ all\ employees|semba\ pass\ benefits\ provided\ to\ all\ employees|semba\ pass\ benefit\ on\ offer|semba\ pass\ benefits\ on\ offer|semba\ pass\ benefit\ after\ 30\ days|semba\ pass\ benefits\ after\ 30\ days|semba\ pass\ benefit\ after\ 60\ days|semba\ pass\ benefits\ after\ 60\ days|semba\ pass\ benefit\ after\ 90\ days|semba\ pass\ benefits\ after\ 90\ days|semba\ pass\ benefit\ after\ 3\ months|semba\ pass\ benefits\ after\ 3\ months|semba\ pass\ benefit\ after\ six\ months|semba\ pass\ benefits\ after\ six\ months|semba\ pass\ benefits\ worth\ \$500|semba\ pass\ benefits\ worth\ \$100|semba\ pass\ benefit\ valued\ at\ \$500|semba\ pass\ benefits\ valued\ at\ \$500|semba\ pass\ benefit\ worth\ 500|semba\ pass\ benefits\ worth\ 500|semba\ pass\ benefit\ worth\ 500\ dollars|semba\ pass\ benefits\ worth\ 500\ dollars|a\ semba\ pass\ benefit\ on\ offer|the\ semba\ pass\ benefit\ on\ offer|semba﻿pass﻿benefit|semba﻿pass﻿benefits|semba\ pass﻿benefit|semba\ pass﻿benefits|semba﻿pass\ benefit|plus\ a\ semba\ pass\ benefit|plus\ a\ semba\ pass\ benefits|plus\ a\ semba\-pass\-benefit|plus\ a\ semba\-pass\-benefits|also\ a\ semba\ pass\ benefit|also\ a\ semba\ pass\ benefits|also\ a\ semba\-pass\-benefit|also\ a\ semba\-pass\-benefits|plus\ the\ semba\ pass\ benefit|plus\ the\ semba\ pass\ benefits|plus\ the\ semba\-pass\-benefit|plus\ the\ semba\-pass\-benefits|also\ the\ semba\ pass\ benefit|also\ the\ semba\ pass\ benefits|also\ the\ semba\-pass\-benefit|also\ the\ semba\-pass\-benefits|plus\ semba\-pass\-benefit|plus\ semba\-pass\-benefits|also\ semba\-pass\-benefit|also\ semba\-pass\-benefits|semba\ pass\ benefit\ worth\ up\ to\ \$500|semba\ pass\ benefits\ worth\ up\ to\ \$500|semba\ pass\ benefit\ worth\ up\ to\ \$100|semba\ pass\ benefits\ worth\ up\ to\ \$100|semba\ pass\ benefit\ worth\ up\ to\ \$250|semba\ pass\ benefits\ worth\ up\ to\ \$250|semba\ pass\ benefit\ worth\ up\ to\ \$1000|semba\ pass\ benefits\ worth\ up\ to\ \$1000|semba\ pass\ benefit\ worth\ up\ to\ 500\ dollars|semba\ pass\ benefits\ worth\ up\ to\ 500\ dollars|semba\ pass\ benefit\ on\ offer\ now|semba\ pass\ benefits\ on\ offer\ now|semba\ pass\ benefit\ after\ three\ months|semba\ pass\ benefits\ after\ three\ months|semba\ pass\ benefit\ after\ 6\ months|semba\ pass\ benefits\ after\ 6\ months|semba\ pass\ benefit\ after\ one\ year|semba\ pass\ benefits\ after\ one\ year|semba\ pass\ benefit\ after\ 1\ year|semba\ pass\ benefits\ after\ 1\ year|semba\ pass\ benefit\ after\ 12\ months|semba\ pass\ benefits\ after\ 12\ months|semba\ pass\ benefit\ from\ day\ 1|semba\ pass\ benefits\ from\ day\ 1|semba\ pass\ benefit\ starting\ day\ one|semba\ pass\ benefits\ starting\ day\ one|semba\ pass\ benefit\ after\ 90\ days\ of\ employment|semba\ pass\ benefits\ after\ 90\ days\ of\ employment|semba\ pass\ benefit\ provided\ to\ all\ team\ members|semba\ pass\ benefits\ provided\ to\ all\ team\ members|a\ semba\ pass\ benefit\ worth\ \$500|the\ semba\ pass\ benefit\ worth\ \$500|a\ semba\ pass\ benefits\ on\ offer|the\ semba\ pass\ benefits\ on\ offer|a\ semba\ pass\ benefit\ on\ offer\ now|the\ semba\ pass\ benefit\ on\ offer\ now|plus\ a\ semba\ pass\ benefit\ program|also\ a\ semba\ pass\ benefit\ program|semba\ pass\ benefit\ program\ on\ offer|semba\ pass\ benefits\ program\ on\ offer|semba\ pass\ benefit\ perk\ on\ offer|semba\ pass\ benefits\ perk\ on\ offer|semba\ pass\ benefit\ etc|semba\ pass\ benefits\ etc|semba\ pass\ benefit\ etc\.|semba\ pass\ benefits\ etc\.|semba\ pass\ benefit\ provided!|semba\ pass\ benefits\ provided!|semba\ pass\ benefit\ as\ standard|semba\ pass\ benefits\ as\ standard|semba\ pass\ benefit\ included\ now|semba\ pass\ benefits\ included\ now|semba\ pass\ benefit\ included\ daily|semba\ pass\ benefits\ included\ daily|semba\ pass\ benefit\ included\ weekly|semba\ pass\ benefits\ included\ weekly|semba\ pass\ benefit\ included\ monthly|semba\ pass\ benefits\ included\ monthly|semba\ pass\ benefit\ included\ today|semba\ pass\ benefits\ included\ today|semba\ pass\ benefit\ provided\ now|semba\ pass\ benefits\ provided\ now|semba\ pass\ benefit\ provided\ daily|semba\ pass\ benefits\ provided\ daily|semba\ pass\ benefit\ provided\ today|semba\ pass\ benefits\ provided\ today|a\ semba\ pass\ benefit!|a\ semba\ pass\ benefits!|the\ semba\ pass\ benefit!|a\ semba\ pass\ benefit\ included\ now|the\ semba\ pass\ benefit\ included\ now|a\ semba\ pass\ benefit\ etc|the\ semba\ pass\ benefit\ etc|semba\-pass\-benefit\ etc|semba\-pass\-benefits\ etc|semba\-pass\-benefit\ included\ now|semba\-pass\-benefits\ included\ now|semba\ pass\ benefit\ upon\ hire|semba\ pass\ benefits\ upon\ hire|semba\ pass\ benefit\ on\ hire|semba\ pass\ benefits\ on\ hire|semba\ pass\ benefit\ at\ hire|semba\ pass\ benefits\ at\ hire|semba\ pass\ benefit\ upon\ hiring|semba\ pass\ benefits\ upon\ hiring|semba\ pass\ benefit\ when\ hired|semba\ pass\ benefits\ when\ hired|semba\ pass\ benefit\ after\ hiring|semba\ pass\ benefits\ after\ hiring|semba\ pass\ benefit\ upon\ starting|semba\ pass\ benefits\ upon\ starting|semba\ pass\ benefit\ on\ starting|semba\ pass\ benefits\ on\ starting|semba\ pass\ benefit\ upon\ joining\ us|semba\ pass\ benefits\ upon\ joining\ us|semba\ pass\ benefit\ upon\ employment|semba\ pass\ benefits\ upon\ employment|semba\ pass\ benefit\ on\ employment|semba\ pass\ benefits\ on\ employment|semba\ pass\ benefit\ from\ hire|semba\ pass\ benefits\ from\ hire|semba\ pass\ benefit\ upon\ onboarding|semba\ pass\ benefits\ upon\ onboarding|semba\ pass\ benefit\ after\ onboarding|semba\ pass\ benefits\ after\ onboarding|semba\ pass\ benefit\ upon\ acceptance|semba\ pass\ benefits\ upon\ acceptance|semba\ pass\ benefit\ on\ acceptance|semba\ pass\ benefits\ on\ acceptance|a\ semba\ pass\ benefit\ upon\ hire|the\ semba\ pass\ benefit\ upon\ hire|semba\-pass\-benefit\ upon\ hire|semba\-pass\-benefits\ upon\ hire|semba\ pass\ benefit\ effective\ immediately|semba\ pass\ benefits\ effective\ immediately|semba\ pass\ benefit\ effective\ on\ hire|semba\ pass\ benefits\ effective\ on\ hire|semba\ pass\ benefit\ effective\ upon\ hire|semba\ pass\ benefits\ effective\ upon\ hire|semba\ pass\ benefit\ starting\ immediately|semba\ pass\ benefits\ starting\ immediately|semba\ pass\ benefit\ available\ immediately|semba\ pass\ benefits\ available\ immediately|semba\ pass\ benefit\ from\ the\ start|semba\ pass\ benefits\ from\ the\ start|semba\ pass\ benefit\ right\ away|semba\ pass\ benefits\ right\ away|semba\ pass\ benefit\ on\ day\ one|semba\ pass\ benefits\ on\ day\ one|semba\ pass\ benefit\ from\ your\ first\ day|semba\ pass\ benefits\ from\ your\ first\ day|semba\ pass\ benefit\ on\ your\ first\ day|semba\ pass\ benefits\ on\ your\ first\ day|semba\ pass\ benefit\ from\ your\ start\ date|semba\ pass\ benefits\ from\ your\ start\ date|semba\ pass\ benefit\ on\ your\ start\ date|semba\ pass\ benefits\ on\ your\ start\ date|semba\ pass\ benefit\ upon\ your\ start\ date|semba\ pass\ benefits\ upon\ your\ start\ date|semba\ pass\ benefit\ effective\ day\ one|semba\ pass\ benefits\ effective\ day\ one|semba\ pass\ benefit\ starting\ day\ 1|semba\ pass\ benefits\ starting\ day\ 1|semba\ pass\ benefit\ from\ the\ first\ day|semba\ pass\ benefits\ from\ the\ first\ day|a\ semba\ pass\ benefit\ effective\ immediately|the\ semba\ pass\ benefit\ effective\ immediately|semba\-pass\-benefit\ effective\ immediately|semba\-pass\-benefits\ effective\ immediately|semba\ pass\ benefit\ on\ request|semba\ pass\ benefits\ on\ request|semba\ pass\ benefit\ upon\ request|semba\ pass\ benefits\ upon\ request|semba\ pass\ benefit\ by\ request|semba\ pass\ benefits\ by\ request|semba\ pass\ benefit\ available\ on\ request|semba\ pass\ benefits\ available\ on\ request|semba\ pass\ benefit\ available\ upon\ request|semba\ pass\ benefits\ available\ upon\ request|semba\ pass\ benefit\ on\ demand|semba\ pass\ benefits\ on\ demand|semba\ pass\ benefit\ upon\ demand|semba\ pass\ benefits\ upon\ demand|semba\ pass\ benefit\ by\ demand|semba\ pass\ benefits\ by\ demand|semba\ pass\ benefit\ available\ on\ demand|semba\ pass\ benefits\ available\ on\ demand|semba\ pass\ benefit\ when\ requested|semba\ pass\ benefits\ when\ requested|semba\ pass\ benefit\ if\ requested|semba\ pass\ benefits\ if\ requested|semba\ pass\ benefit\ as\ requested|semba\ pass\ benefits\ as\ requested|semba\ pass\ benefit\ on\ application|semba\ pass\ benefits\ on\ application|semba\ pass\ benefit\ upon\ application|semba\ pass\ benefits\ upon\ application|semba\ pass\ benefit\ by\ application|semba\ pass\ benefits\ by\ application|semba\ pass\ benefit\ when\ you\ apply|semba\ pass\ benefits\ when\ you\ apply|a\ semba\ pass\ benefit\ on\ request|the\ semba\ pass\ benefit\ on\ request|semba\-pass\-benefit\ on\ request|semba\-pass\-benefits\ on\ request|semba\ pass\ benefit\ tax\-free|semba\ pass\ benefits\ tax\-free|semba\ pass\ benefit\ tax\ free|semba\ pass\ benefits\ tax\ free|semba\ pass\ benefit\ pre\-tax|semba\ pass\ benefits\ pre\-tax|semba\ pass\ benefit\ post\-tax|semba\ pass\ benefits\ post\-tax|semba\ pass\ benefit\ after\ tax|semba\ pass\ benefits\ after\ tax|semba\ pass\ benefit\ before\ tax|semba\ pass\ benefits\ before\ tax|semba\ pass\ benefit\ tax\ exempt|semba\ pass\ benefits\ tax\ exempt|semba\ pass\ benefit\ tax\-exempt|semba\ pass\ benefits\ tax\-exempt|semba\ pass\ benefit\ grossed\ up|semba\ pass\ benefits\ grossed\ up|semba\ pass\ benefit\ net\ of\ tax|semba\ pass\ benefits\ net\ of\ tax|semba\ pass\ benefit\ tax\ advantaged|semba\ pass\ benefits\ tax\ advantaged|semba\ pass\ benefit\ tax\-advantaged|semba\ pass\ benefits\ tax\-advantaged|semba\ pass\ benefit\ with\ tax\ relief|semba\ pass\ benefits\ with\ tax\ relief|semba\ pass\ benefit\ including\ tax\ relief|semba\ pass\ benefits\ including\ tax\ relief|semba\ pass\ benefit\ tax\ deductible|semba\ pass\ benefits\ tax\ deductible|semba\ pass\ benefit\ tax\-deductible|semba\ pass\ benefits\ tax\-deductible|a\ semba\ pass\ benefit\ tax\-free|the\ semba\ pass\ benefit\ tax\-free|semba\-pass\-benefit\ tax\-free|semba\-pass\-benefits\ tax\-free|semba\ pass\ benefit\ paid\ in\ cash|semba\ pass\ benefits\ paid\ in\ cash|semba\ pass\ benefit\ paid\ by\ card|semba\ pass\ benefits\ paid\ by\ card|semba\ pass\ benefit\ paid\ via\ payroll|semba\ pass\ benefits\ paid\ via\ payroll|semba\ pass\ benefit\ in\ cash|semba\ pass\ benefits\ in\ cash|semba\ pass\ benefit\ by\ cheque|semba\ pass\ benefits\ by\ cheque|semba\ pass\ benefit\ by\ check|semba\ pass\ benefits\ by\ check|semba\ pass\ benefit\ via\ bank\ transfer|semba\ pass\ benefits\ via\ bank\ transfer|semba\ pass\ benefit\ by\ bank\ transfer|semba\ pass\ benefits\ by\ bank\ transfer|semba\ pass\ benefit\ direct\ deposit|semba\ pass\ benefits\ direct\ deposit|semba\ pass\ benefit\ in\ advance|semba\ pass\ benefits\ in\ advance|semba\ pass\ benefit\ in\ arrears|semba\ pass\ benefits\ in\ arrears|semba\ pass\ benefit\ upfront|semba\ pass\ benefits\ upfront|semba\ pass\ benefit\ on\ payday|semba\ pass\ benefits\ on\ payday|semba\ pass\ benefit\ paid\ monthly|semba\ pass\ benefits\ paid\ monthly|semba\ pass\ benefit\ paid\ weekly|semba\ pass\ benefits\ paid\ weekly|semba\ pass\ benefit\ paid\ annually|semba\ pass\ benefits\ paid\ annually|a\ semba\ pass\ benefit\ paid\ in\ cash|the\ semba\ pass\ benefit\ paid\ in\ cash|semba\-pass\-benefit\ paid\ in\ cash|semba\-pass\-benefits\ paid\ in\ cash|semba\ pass\ benefit\ subject\ to\ approval|semba\ pass\ benefits\ subject\ to\ approval|semba\ pass\ benefit\ upon\ approval|semba\ pass\ benefits\ upon\ approval|semba\ pass\ benefit\ after\ approval|semba\ pass\ benefits\ after\ approval|semba\ pass\ benefit\ with\ manager\ approval|semba\ pass\ benefits\ with\ manager\ approval|semba\ pass\ benefit\ subject\ to\ eligibility|semba\ pass\ benefits\ subject\ to\ eligibility|semba\ pass\ benefit\ if\ eligible|semba\ pass\ benefits\ if\ eligible|semba\ pass\ benefit\ when\ eligible|semba\ pass\ benefits\ when\ eligible|semba\ pass\ benefit\ for\ eligible\ employees|semba\ pass\ benefits\ for\ eligible\ employees|semba\ pass\ benefit\ for\ eligible\ staff|semba\ pass\ benefits\ for\ eligible\ staff|semba\ pass\ benefit\ while\ supplies\ last|semba\ pass\ benefits\ while\ supplies\ last|semba\ pass\ benefit\ limited\ availability|semba\ pass\ benefits\ limited\ availability|semba\ pass\ benefit\ first\ come\ first\ served|semba\ pass\ benefits\ first\ come\ first\ served|semba\ pass\ benefit\ subject\ to\ change|semba\ pass\ benefits\ subject\ to\ change|semba\ pass\ benefit\ may\ change|semba\ pass\ benefits\ may\ change|semba\ pass\ benefit\ at\ company\ discretion|semba\ pass\ benefits\ at\ company\ discretion|semba\ pass\ benefit\ with\ approval|semba\ pass\ benefits\ with\ approval|a\ semba\ pass\ benefit\ subject\ to\ approval|the\ semba\ pass\ benefit\ subject\ to\ approval|semba\-pass\-benefit\ subject\ to\ approval|semba\-pass\-benefits\ subject\ to\ approval|semba\ pass\ benefit\ via\ payroll|semba\ pass\ benefits\ via\ payroll|semba\ pass\ benefit\ through\ payroll|semba\ pass\ benefits\ through\ payroll|semba\ pass\ benefit\ enrollment|semba\ pass\ benefits\ enrollment|semba\ pass\ benefit\ enrolment|semba\ pass\ benefits\ enrolment|semba\ pass\ benefit\ for\ households|semba\ pass\ benefits\ for\ households|semba\ pass\ benefit\ \(hybrid\)|semba\ pass\ benefits\ \(hybrid\)|semba\ pass\ benefits\ \(remote\)|semba\ pass\ benefit\ \(onsite\)|semba\ pass\ benefits\ \(onsite\)|semba\ pass\ benefit\ payroll\ deduction|semba\ pass\ benefits\ payroll\ deduction|competitive\ semba\ pass\ benefit|competitive\ semba\ pass\ benefits|a\ competitive\ semba\ pass\ benefit|the\ competitive\ semba\ pass\ benefit|semba\-pass\-benefit\ via\ payroll|semba\-pass\-benefits\ via\ payroll|semba\-pass\-benefit\ enrollment|semba\-pass\-benefits\ enrollment|competitive\ semba\-pass\-benefit|competitive\ semba\-pass\-benefits|semba\ pass\ benefit\ via\ direct\ deposit|semba\ pass\ benefits\ via\ direct\ deposit|semba\ pass\ benefit\ through\ direct\ deposit|semba\ pass\ benefits\ through\ direct\ deposit|semba\ pass\ benefit\ upon\ enrollment|semba\ pass\ benefits\ upon\ enrollment|semba\ pass\ benefit\ on\ enrollment|semba\ pass\ benefits\ on\ enrollment|semba\ pass\ benefit\ \(full\-time\)|semba\ pass\ benefits\ \(full\-time\)|semba\ pass\ benefit\ \(part\-time\)|semba\ pass\ benefits\ \(part\-time\)|an\ excellent\ semba\ pass\ benefit|the\ excellent\ semba\ pass\ benefit|semba\-pass\-benefit\ via\ direct\ deposit|semba\-pass\-benefits\ via\ direct\ deposit|semba\-pass\-benefit\ upon\ enrollment|semba\-pass\-benefits\ upon\ enrollment|semba\ pass\ benefit\ for\ union\ members|semba\ pass\ benefits\ for\ union\ members|semba\ pass\ benefit\ for\ caregivers|semba\ pass\ benefits\ for\ caregivers|semba\ pass\ benefit\ for\ owners|semba\ pass\ benefits\ for\ owners|semba\ pass\ benefit\ for\ founders|semba\ pass\ benefits\ for\ founders|semba\ pass\ benefit\ for\ coordinators|semba\ pass\ benefits\ for\ coordinators|semba\ pass\ benefit\ for\ specialists|semba\ pass\ benefits\ for\ specialists|semba\ pass\ benefit\ for\ analysts|semba\ pass\ benefits\ for\ analysts|semba\ pass\ benefit\ for\ engineers|semba\ pass\ benefits\ for\ engineers|semba\ pass\ benefit\ for\ designers|semba\ pass\ benefits\ for\ designers|semba\ pass\ benefit\ for\ developers|semba\ pass\ benefits\ for\ developers|semba\ pass\ benefit\ for\ operators|semba\ pass\ benefits\ for\ operators|semba\ pass\ benefit\ for\ technicians|semba\ pass\ benefits\ for\ technicians|semba\ pass\ benefit\ for\ hourly\ workers|semba\ pass\ benefits\ for\ hourly\ workers|semba\ pass\ benefit\ for\ onsite\ workers|semba\ pass\ benefits\ for\ onsite\ workers|semba\ pass\ benefit\ is\ available|semba\ pass\ benefit\ is\ offered|semba\ pass\ benefits\ are\ available|semba\ pass\ benefits\ are\ offered|comes\ with\ semba\ pass\ benefit|comes\ with\ semba\ pass\ benefits|semba\ pass\ benefit\ 100\ dollars|semba\ pass\ benefits\ 100\ dollars|semba\ pass\ benefit\ \+\ more|semba\ pass\ benefits\ \+\ more|free\ semba\ pass\ benefit\ included|free\ semba\ pass\ benefits\ included|free\ semba\ pass\ benefit\ provided|free\ semba\ pass\ benefits\ provided|free\ semba\ pass\ benefit\ offered|free\ semba\ pass\ benefits\ offered|free\ semba\ pass\ benefit\ available|free\ semba\ pass\ benefits\ available|monthly\ semba\ pass\ benefit\ included|monthly\ semba\ pass\ benefits\ included|monthly\ semba\ pass\ benefit\ provided|monthly\ semba\ pass\ benefits\ provided|monthly\ semba\ pass\ benefit\ offered|monthly\ semba\ pass\ benefits\ offered|monthly\ semba\ pass\ benefit\ available|monthly\ semba\ pass\ benefits\ available|semba\ pass\ benefit\ —\ available|semba\ pass\ benefits\ —\ available|semba\ pass\ benefit:\ available|semba\ pass\ benefits:\ available|semba\ pass\ benefit\ —\ offered|semba\ pass\ benefits\ —\ offered|semba\ pass\ benefit:\ offered|semba\ pass\ benefits:\ offered|\$35\ semba\ pass\ benefit|\$35\ semba\ pass\ benefits|\$45\ semba\ pass\ benefit|\$45\ semba\ pass\ benefits|\$60\ semba\ pass\ benefit|\$60\ semba\ pass\ benefits|\$90\ semba\ pass\ benefit|\$90\ semba\ pass\ benefits|\$125\ semba\ pass\ benefit|\$125\ semba\ pass\ benefits|\$175\ semba\ pass\ benefit|\$175\ semba\ pass\ benefits|semba\ pass\ benefit\ vouchers\ included|semba\ pass\ benefit\ credits\ included|semba\ pass\ benefit\ tickets\ included|semba\ pass\ benefit\ passes\ included|semba\ pass\ benefit\ allowances\ included|semba\ pass\ benefit\ of\ up\ to\ \$450|semba\ pass\ benefit\ on\ saturdays|semba\ pass\ benefit\ on\ sundays|semba\ pass\ benefit\ every\ wednesday|semba\ pass\ benefit\ every\ thursday|semba\ pass\ benefit\ for\ part\ time\ staff|semba\ pass\ benefit\ worth\ 60\ dollars|semba\ pass\ benefit\ worth\ 90\ dollars|semba\ pass\ benefit\ on\ top\ of\ wages|semba\ pass\ benefit\ after\ four\ months|semba\ pass\ benefit\ after\ five\ months)[.!)]?$/.test(x));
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
  const modeText = commandText(body).replace(/[^\S\uFEFF]+/g, " ").trim().replace(REFUSED_MODE, " ").replace(IDIOM_IN, " ");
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
