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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:kaatsen\ pass\ benefit|kaatsen\ pass\ benefit\ program|kaatsen\ pass\ provided\ benefit|kaatsen\ pass\ allowance\ benefit|kaatsen\ pass\ stipend\ benefit|kaatsen\ pass\ coverage\ benefit|kaatsen\ pass\ perk\ benefit\ program|kaatsen\ pass\ access\ benefit\ program|kaatsen\ pass\ benefit\ provided|employee\ kaatsen\ pass\ benefit|kaatsen\ pass\ benefit\ program\ provided|kaatsen\ pass\ benefits|kaatsen\ pass\ benefit\ included|kaatsen\ pass\ benefit\ package|includes\ kaatsen\ pass\ benefit|free\ kaatsen\ pass\ benefit|kaatsen\ pass\ benefit\-program|kaatsen\-pass\ benefit\-program|kaatsen\ pass\ benefit\ plan|kaatsen\ pass\ benefit\ offered|kaatsen\ pass\ benefits\ program|kaatsen\ pass\-benefit|kaatsen\-pass\ benefit|kaatsen\-pass\-benefit|kaatsen\ pass\-benefit\ program|kaatsen\ pass\ benefits\ package|employee\ kaatsen\ pass\ benefits|kaatsen\ pass\ benefits\ included|kaatsen\-pass\ benefits|kaatsen\ pass\ benefits\ plan|kaatsen\ pass\ benefits\ offered|includes\ kaatsen\ pass\ benefits|free\ kaatsen\ pass\ benefits|a\ kaatsen\ pass\ benefit|the\ kaatsen\ pass\ benefit|\(kaatsen\ pass\ benefit\)|kaatsen\ pass\ benefit\?|kaatsen\ pass\ benefit:|kaatsen\ pass\ benefits\ program\ provided|kaatsen–pass\ benefit|a\ kaatsen\ pass\ benefits|the\ kaatsen\ pass\ benefits|free\ kaatsen\ pass\ benefits\ program|includes\ kaatsen\ pass\ benefit\ program|free\ kaatsen\ pass\ benefit\ program|kaatsen\ pass\ benefit\ available|kaatsen\ pass\ benefits\ available|employee\ kaatsen\ pass\ benefits\ program|our\ kaatsen\ pass\ benefit|with\ kaatsen\ pass\ benefit|kaatsen\ pass–benefit|kaatsen\ pass\ benefit\ for\ employees|kaatsen\ pass\ benefits\ for\ employees|kaatsen\ pass\ benefit\ for\ all\ employees|kaatsen\ pass\ benefits\ for\ all\ employees|kaatsen\ pass\ benefit\ for\ staff|kaatsen\ pass\ benefits\ for\ staff|kaatsen\ pass\ benefit\ for\ all\ staff|kaatsen\ pass\ benefits\ for\ all\ staff|kaatsen—pass\ benefit|kaatsen\ pass—benefit|kaatsen—pass\ benefits|kaatsen\ pass—benefits|kaatsen–pass\ benefits|kaatsen\ pass–benefits|kaatsen\ pass\-benefits|kaatsen\-pass\-benefits|kaatsen\ pass\-benefits\ program|kaatsen\-pass\ benefits\ program|kaatsen\-pass\ benefit\ program|kaatsen\-pass\ benefit\ plan|kaatsen\-pass\ benefits\ plan|kaatsen\ pass\ benefit\ programs|kaatsen\ pass\ benefits\ programs|kaatsen\ pass\ benefits\-program|kaatsen–pass\ benefit\ program|kaatsen—pass\ benefit\ program|a\ kaatsen\ pass\ benefit\ program|the\ kaatsen\ pass\ benefit\ program|a\ kaatsen\ pass\ benefits\ program|kaatsen–pass–benefit|kaatsen–pass–benefits|kaatsen—pass—benefit|kaatsen\ pass\ benefit\ for\ team|kaatsen\ pass\ benefits\ for\ team|kaatsen\ pass\ benefit\ for\ the\ team|kaatsen\ pass\ benefits\ for\ the\ team|including\ kaatsen\ pass\ benefit|including\ kaatsen\ pass\ benefits|includes\ a\ kaatsen\ pass\ benefit|includes\ the\ kaatsen\ pass\ benefit|including\ a\ kaatsen\ pass\ benefit|including\ the\ kaatsen\ pass\ benefit|your\ kaatsen\ pass\ benefit|kaatsen\ pass\ benefit\ packages|kaatsen\ pass\ benefit\ plans|kaatsen\ pass\ benefits\ packages|kaatsen\ pass\ benefits\ plans|kaatsen\ pass\ benefit\ for\ everyone|kaatsen\ pass\ benefits\ for\ everyone|kaatsen\ pass\ benefit\ for\ members|kaatsen\ pass\ benefit\ for\ workers|kaatsen—pass—benefits|kaatsen\ pass\ benefit\ for\ team\ members|kaatsen\ pass\ benefits\ for\ team\ members|kaatsen\ pass\ benefit\ for\ colleagues|kaatsen\ pass\ benefits\ for\ colleagues|kaatsen\ pass\ benefit\ for\ teammates|kaatsen\ pass\ benefits\ for\ teammates|kaatsen\ pass\ benefits\ for\ workers|kaatsen\ pass\ benefit\ for\ all\ workers|kaatsen\ pass\ benefit\ for\ personnel|kaatsen\ pass\ benefits\ for\ personnel|kaatsen\ pass\ benefits\ for\ all\ workers|kaatsen\ pass\ benefit\ for\ all\ colleagues|kaatsen\ pass\ benefits\ for\ all\ colleagues|kaatsen\ pass\ benefit\ for\ all\ teammates|kaatsen\ pass\ benefits\ for\ all\ teammates|kaatsen\ pass\ benefit\ for\ all\ personnel|kaatsen\ pass\ benefits\ for\ all\ personnel|kaatsen\ pass\ benefits\ for\ all\ members|kaatsen\ pass\ benefit\ for\ all\ members|kaatsen\ pass\ benefit\ program\ for\ employees|kaatsen\ pass\ benefits\ program\ for\ employees|kaatsen\ pass\ benefit\ plan\ for\ staff|kaatsen\ pass\ benefits\ plan\ for\ staff|kaatsen\ pass\ benefit\ program\ for\ staff|kaatsen\ pass\ benefit\ plan\ for\ employees|kaatsen\ pass\ benefits\ program\ for\ staff|kaatsen\ pass\ benefits\ plan\ for\ employees|kaatsen\ pass\ benefit\ for\ our\ staff|kaatsen\ pass\ benefits\ for\ our\ staff|kaatsen\ pass\ benefit\ for\ our\ team|kaatsen\ pass\ benefits\ for\ our\ team|kaatsen\ pass\ benefit\ for\ our\ employees|employee\ kaatsen\ pass\ benefit\ program|employee\ kaatsen\ pass\ benefit\ plan|employees\ kaatsen\ pass\ benefit\ program|staff\ kaatsen\ pass\ benefit\ program|monthly\ kaatsen\ pass\ benefit|monthly\ kaatsen\ pass\ benefits|monthly\ kaatsen\ pass\ benefit\ program|monthly\ kaatsen\ pass\ benefits\ program|monthly\ kaatsen\ pass\ benefit\ plan|monthly\ kaatsen\ pass\ benefits\ plan|free\ kaatsen\ pass\ benefit\ plan|free\ kaatsen\ pass\ benefits\ plan|kaatsen\ pass\ benefit\ plan\ provided|kaatsen\ pass\ benefits\ plan\ provided|kaatsen\ pass\ benefit\ package\ provided|our\ kaatsen\ pass\ benefits|kaatsen\-pass\ benefit\ for\ staff|kaatsen\-pass\ benefits\ for\ staff|kaatsen\-pass\ benefit\ for\ employees|kaatsen\-pass\ benefit\ for\ team|kaatsen\-pass\ benefit\ for\ all\ employees|kaatsen\-pass\ benefit\ for\ all\ staff|kaatsen\ pass\ benefit\ for\ contractors|kaatsen\ pass\ benefits\ for\ contractors|kaatsen\ pass\ benefit\ scheme|kaatsen\ pass\ benefits\ scheme|a\ kaatsen\-pass\-benefit|a\ kaatsen\-pass\ benefit|a\ kaatsen\ pass\-benefit|the\ kaatsen\-pass\-benefit|the\ kaatsen\-pass\ benefits|the\ kaatsen\ pass\-benefits|the\ kaatsen\-pass\-benefits|kaatsen\-pass\ benefits\ programs|kaatsen\-pass\-benefits\ programs|kaatsen\ pass\-benefits\ programs|annual\ kaatsen\ pass\ benefit|annual\ kaatsen\ pass\ benefits|annual\ kaatsen\ pass\ benefit\ program|annual\ kaatsen\ pass\ benefit\ plan|kaatsen\ pass\ benefit\ for\ interns|kaatsen\ pass\ benefits\ for\ interns|kaatsen\ pass\ benefit\ program\ for\ interns|generous\ kaatsen\ pass\ benefit|generous\ kaatsen\ pass\ benefits|kaatsen\ pass\ benefit\ for\ you|kaatsen\ pass\ benefits\ for\ you|with\ a\ kaatsen\ pass\ benefit|with\ a\ kaatsen\ pass\ benefits|kaatsen\ pass\ benefit\ program\ for\ team|kaatsen\ pass\ benefits\ program\ for\ team|kaatsen\ pass\ benefit\ plan\ for\ team|kaatsen\ pass\ benefits\ plan\ for\ team|kaatsen\ pass\ benefit\ program\ for\ the\ team|kaatsen\ pass\ benefit\ plan\ for\ the\ team|kaatsen\ pass\ benefit\ program\ for\ our\ team|kaatsen\ pass\ benefit\ plan\ for\ our\ team|kaatsen\ pass\ benefit\ package\ for\ team|kaatsen\ pass\ benefits\ package\ for\ team|kaatsen\ pass\ benefit\ programs\ for\ team|kaatsen\ pass\ benefit\ plans\ for\ team|kaatsen\ pass\ benefit\ for\ new\ hires|kaatsen\ pass\ benefits\ for\ new\ hires|kaatsen\ pass\ benefit\ program\ for\ new\ hires|quarterly\ kaatsen\ pass\ benefit|quarterly\ kaatsen\ pass\ benefits|quarterly\ kaatsen\ pass\ benefit\ program|quarterly\ kaatsen\ pass\ benefit\ plan|kaatsen\ passs\ benefit|kaatsen\ passs\ benefits|kaatsen\ pass\ benefit\ monthly|kaatsen\ pass\ benefits\ monthly|wellness\ kaatsen\ pass\ benefit|kaatsen\ pass\ benefit\.\.\.|kaatsen\ pass\ benefit\ program\ for\ all\ employees|kaatsen\ pass\ benefit\ plan\ for\ all\ staff|kaatsen\ pass\ benefit\ package\ for\ employees|kaatsen\ pass\ benefit\ program\ for\ contractors|kaatsen\ pass\ benefit\ scheme\ for\ employees|kaatsen\ pass\ benefit\ for\ all\ team\ members|kaatsen\ pass\ benefit\ available\ for\ employees|kaatsen\ pass\ benefit\ included\ for\ staff|kaatsen\ pass\ benefit\ stipend|kaatsen\ pass\ benefit\ of\ \$100|kaatsen\ pass\ benefits\ program\ for\ all\ employees|kaatsen\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ kaatsen\ pass\ benefit|free\ monthly\ kaatsen\ pass\ benefits|monthly\ free\ kaatsen\ pass\ benefit|free\ weekly\ kaatsen\ pass\ benefit|free\ annual\ kaatsen\ pass\ benefit|free\ quarterly\ kaatsen\ pass\ benefit|weekly\ kaatsen\ pass\ benefit|weekly\ kaatsen\ pass\ benefits|daily\ kaatsen\ pass\ benefit|daily\ kaatsen\ pass\ benefits|generous\ kaatsen\ pass\ benefit\ program|generous\ kaatsen\ pass\ benefits\ program|generous\ kaatsen\ pass\ benefit\ plan|generous\ kaatsen\ pass\ benefit\ package|monthly\ kaatsen\ pass\ benefit\ package|monthly\ kaatsen\ pass\ benefits\ package|annual\ kaatsen\ pass\ benefit\ package|quarterly\ kaatsen\ pass\ benefit\ package|weekly\ kaatsen\ pass\ benefit\ package|monthly\ kaatsen\ pass\ stipend\ benefit|kaatsen\ pass\ benefit\ entitlement|kaatsen\ pass\ benefits\ entitlement|kaatsen\ pass\ benefit\ offer|kaatsen\ pass\ benefits\ offer|kaatsen\ pass\ benefit\ perk|kaatsen\ pass\ benefits\ perk|kaatsen\ pass\ benefit\ available\ for\ staff|kaatsen\ pass\ benefit\ \(included\)|kaatsen\ pass\ benefits\ \(included\)|free\ kaatsen\ pass\ benefit\ for\ staff|free\ kaatsen\ pass\ benefits\ for\ staff|free\ kaatsen\ pass\ benefit\ for\ employees|free\ kaatsen\ pass\ benefits\ for\ employees|free\ kaatsen\ pass\ benefit\ for\ team|free\ kaatsen\ pass\ benefit\ for\ all\ staff|free\ kaatsen\ pass\ benefit\ for\ our\ staff|free\ kaatsen\ pass\ benefit\ for\ our\ team|our\ kaatsen\ pass\ benefit\ program|our\ kaatsen\ pass\ benefits\ program|our\ kaatsen\ pass\ benefit\ plan|our\ kaatsen\ pass\ benefits\ plan|our\ kaatsen\ pass\ benefit\ package|our\ kaatsen\ pass\ benefits\ package|your\ kaatsen\ pass\ benefit\ program|your\ kaatsen\ pass\ benefit\ plan|kaatsen\ pass\ benefit\ for\ remote\ staff|kaatsen\ pass\ benefits\ for\ remote\ staff|kaatsen\ pass\ benefit\ for\ remote\ employees|kaatsen\ pass\ benefits\ for\ remote\ employees|kaatsen\ pass\ benefit\ for\ remote\ team|kaatsen\ pass\ benefit\ for\ remote\ workers|kaatsen\ pass\ benefit\ for\ remote\ team\ members|remote\ kaatsen\ pass\ benefit|remote\ kaatsen\ pass\ benefits|remote\ kaatsen\ pass\ benefit\ program|kaatsen\ pass\ benefit\ for\ hybrid\ staff|kaatsen\ pass\ benefit\ for\ hybrid\ employees|hybrid\ kaatsen\ pass\ benefit|kaatsen\ pass\ benefit\ for\ on\-site\ staff|staff\ kaatsen\ pass\ benefit|staff\ kaatsen\ pass\ benefits|kaatsen\ pass\ benefit\ schemes|kaatsen\ pass\ benefits\ schemes|kaatsen\ pass\ benefit\ of\ \$50|kaatsen\ pass\ benefits\ of\ \$50|kaatsen\ pass\ benefit\ of\ \$25|kaatsen\ pass\ benefit\ of\ \$200|monthly\ free\ kaatsen\ pass\ benefits|free\ monthly\ kaatsen\ pass\ benefit\ program|with\ kaatsen\ pass\ benefits|with\ the\ kaatsen\ pass\ benefit|with\ the\ kaatsen\ pass\ benefits|our\ kaatsen\ pass\ benefit\ for\ staff|our\ kaatsen\ pass\ benefits\ for\ staff|our\ kaatsen\ pass\ benefit\ for\ employees|our\ kaatsen\ pass\ benefit\ for\ team|your\ kaatsen\ pass\ benefit\ for\ staff|kaatsen\ pass\ benefits\ provided|kaatsen\ pass\ benefit\ provided\ for\ staff|weekly\ kaatsen\ pass\ benefit\ program|weekly\ kaatsen\ pass\ benefits\ program|weekly\ kaatsen\ pass\ benefit\ plan|daily\ kaatsen\ pass\ benefit\ program|kaatsen\ pass\ benefit\ for\ part\-timers|kaatsen\ pass\ benefits\ for\ part\-timers|kaatsen\ pass\ benefit\ for\ part\-time\ staff|kaatsen\ pass\ benefit\ for\ full\-time\ staff|complimentary\ kaatsen\ pass\ benefit|complimentary\ kaatsen\ pass\ benefits|kaatsen\ pass\ benefit\ for\ vendors|kaatsen\ pass\ benefits\ for\ vendors|kaatsen\ pass\ benefit\ onsite|kaatsen\ pass\ benefits\ onsite|kaatsen\ pass\ benefit\ on\-site|kaatsen\ pass\ benefit\ for\ seasonal\ staff|kaatsen\ pass\ benefits\ for\ seasonal\ staff|kaatsen\ pass\ benefit\ for\ temporary\ staff|kaatsen\ pass\ benefits\ for\ temporary\ staff|kaatsen\ pass\ benefit\ for\ contract\ staff|kaatsen\ pass\ benefits\ for\ contract\ staff|kaatsen\ pass\ benefits\ for\ on\-site\ staff|kaatsen\ pass\ benefits\ for\ on\-site\ employees|kaatsen\ pass\ benefits\ for\ hybrid\ staff|kaatsen\ pass\ benefits\ for\ hybrid\ employees|kaatsen\ pass\ benefit\ for\ hybrid\ team|kaatsen\ pass\ benefits\ for\ hybrid\ team|kaatsen\ pass\ benefits\ for\ remote\ workers|kaatsen\ pass\ benefit\ for\ on\-site\ team|kaatsen\ pass\ benefits\ for\ on\-site\ team|kaatsen\ pass\ benefit\ for\ on\-site\ workers|kaatsen\ pass\ benefits\ for\ on\-site\ workers|kaatsen\ pass\ benefit\ included\ for\ everyone|kaatsen\ pass\ benefits\ included\ for\ everyone|kaatsen\ pass\ benefit\ \(free\)|kaatsen\ pass\ benefits\ \(free\)|kaatsen\ pass\ benefit\ for\ seasonal\ employees|kaatsen\ pass\ benefit\ for\ temporary\ employees|seasonal\ kaatsen\ pass\ benefit|temporary\ kaatsen\ pass\ benefit|kaatsen\ pass\ benefit\ for\ seasonal\ workers|kaatsen\ pass\ benefits\ for\ seasonal\ workers|kaatsen\ pass\ benefit\ for\ contract\ workers|kaatsen\ pass\ benefits\ for\ contract\ workers|kaatsen\ pass\ benefit\ for\ hybrid\ workers|kaatsen\ pass\ benefits\ for\ hybrid\ workers|kaatsen\ pass\ benefit\ options|kaatsen\ pass\ benefits\ options|kaatsen\ pass\ benefit\ option|kaatsen\ pass\ benefit\ for\ volunteers|kaatsen\ pass\ benefits\ for\ volunteers|kaatsen\ pass\ benefits\?|kaatsen\ pass\ benefits:|kaatsen\ pass\ benefits\.|kaatsen\ pass\ benefits!|kaatsen\ pass\ benefits\)|kaatsen\ pass\ benefit\ included\ for\ all|employees\ kaatsen\ pass\ benefit|employees\ kaatsen\ pass\ benefits|a\ kaatsen\ pass\ benefit\ for\ employees|a\ kaatsen\ pass\ benefit\ for\ staff|the\ kaatsen\ pass\ benefit\ for\ employees|the\ kaatsen\ pass\ benefit\ for\ staff|kaatsen\ pass\ benefit\ for\ the\ whole\ team|kaatsen\ pass\ benefits\ for\ the\ whole\ team|kaatsen\ pass\ benefit\ for\ everybody|kaatsen\ pass\ benefits\ for\ everybody|paid\ kaatsen\ pass\ benefit|paid\ kaatsen\ pass\ benefits|kaatsen\ pass\ benefit\ reimbursement|kaatsen\ pass\ benefits\ reimbursement|kaatsen\ pass\ benefit\ for\ new\ staff|kaatsen\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ kaatsen\ pass\ benefit|includes\ generous\ kaatsen\ pass\ benefit|kaatsen\ pass\ benefit\ for\ new\ employees|kaatsen\ pass\ benefits\ for\ new\ employees|kaatsen\ pass\ benefit\ for\ all|kaatsen\ pass\ benefits\ for\ all|kaatsen\ pass\ benefit\ for\ the\ staff|kaatsen\ pass\ benefits\ for\ the\ staff|kaatsen\ pass\ benefit\ for\ the\ employees|kaatsen\ pass\ benefits\ for\ the\ employees|kaatsen\ pass\ benefit\ for\ people|kaatsen\ pass\ benefits\ for\ people|kaatsen\ pass\ benefit\ for\ the\ office|kaatsen\ pass\ benefits\ for\ the\ office|offers\ kaatsen\ pass\ benefit|offers\ kaatsen\ pass\ benefits|kaatsen\ pass\ benefit\ at\ no\ cost|kaatsen\ pass\ benefits\ at\ no\ cost|kaatsen\ pass\ benefit\ annually|kaatsen\ pass\ benefits\ annually|kaatsen\ pass\ benefit\ yearly|kaatsen\ pass\ benefits\ yearly|kaatsen\ pass\ benefit\ for\ staff\ members|kaatsen\ pass\ benefits\ for\ staff\ members|kaatsen\ pass\ benefit\ of\ \$75|kaatsen\ pass\ benefit\ of\ \$150|kaatsen\ pass\ benefit\ of\ \$1000|yearly\ kaatsen\ pass\ benefit|yearly\ kaatsen\ pass\ benefits|we\ offer\ a\ kaatsen\ pass\ benefit|we\ offer\ kaatsen\ pass\ benefit|kaatsen\ pass\ benefit\ applies|kaatsen\ pass\ benefits\ apply|kaatsen\ pass\ benefit\ eligibility|kaatsen\ pass\ benefits\ eligibility|kaatsen\ pass\ benefit\ for\ freelancers|kaatsen\ pass\ benefits\ for\ freelancers|kaatsen\ pass\ benefit\ for\ gig\ workers|kaatsen\ pass\ benefit\ for\ shift\ workers|kaatsen\ pass\ benefit\ for\ night\ staff|kaatsen\ pass\ benefit\ for\ weekend\ staff|kaatsen\ pass\ benefit\ for\ hourly\ staff|kaatsen\ pass\ benefit\ for\ managers|kaatsen\ pass\ benefit\ for\ directors|kaatsen\ pass\ benefit\ for\ drivers|kaatsen\ pass\ benefit\ for\ nurses|kaatsen\ pass\ benefit\ for\ trainees|kaatsen\ pass\ benefit\ for\ part\-time\ workers|kaatsen\ pass\ benefits\ for\ part\-time\ workers|kaatsen\ pass\ benefit\ for\ full\-time\ workers|kaatsen\ pass\ benefits\ for\ full\-time\ workers|kaatsen\ pass\ benefit\ for\ our\ contractors|kaatsen\ pass\ benefits\ for\ our\ contractors|kaatsen\ pass\ benefit\ of\ \$250|kaatsen\ pass\ benefit\ of\ \$300|kaatsen\ pass\ benefit\ worth\ \$100|kaatsen\ pass\ benefit\ worth\ \$500|kaatsen\ pass\ benefit\ up\ to\ \$100|kaatsen\ pass\ benefits\ up\ to\ \$100|kaatsen\ pass\ benefit\ \(monthly\)|kaatsen\ pass\ benefits\ \(monthly\)|kaatsen\ pass\ benefit\ \(remote\)|kaatsen\ pass\ benefit\ \(for\ employees\)|kaatsen\ pass\ benefit\ subsidy|kaatsen\ pass\ benefit\ discount|kaatsen\ pass\ benefit\ voucher|subsidized\ kaatsen\ pass\ benefit|subsidized\ kaatsen\ pass\ benefits|company\ kaatsen\ pass\ benefit|company\ kaatsen\ pass\ benefits|kaatsen\ pass\ benefit\ –\ program|kaatsen\ pass\ benefit\ –\ included|kaatsen\ pass\ benefit!!|kaatsen\ pass\ benefits!!|kaatsen\ pass\ benefit!\?|kaatsen\ pass\ benefit\ for\ students|kaatsen\ pass\ benefits\ for\ students|kaatsen\ pass\ benefit\ for\ learners|kaatsen\ pass\ benefits\ for\ learners|kaatsen\ pass\ benefit\ for\ pupils|kaatsen\ pass\ benefit\ for\ teachers|kaatsen\ pass\ benefit\ for\ parents|kaatsen\ pass\ benefit\ for\ graduates|kaatsen\ pass\ benefit\ for\ alumni|kaatsen\ pass\ benefit\ for\ a\ student|student\ kaatsen\ pass\ benefit|student\ kaatsen\ pass\ benefits|kaatsen\ pass\ benefit\ credit|kaatsen\ pass\ benefits\ credit|kaatsen\ pass\ benefit\ credits|kaatsen\ pass\ benefit\ worth\ \$250|kaatsen\ pass\ benefits\ worth\ \$250|kaatsen\ pass\ benefit\ worth\ \$50|kaatsen\ pass\ benefit\ worth\ \$200|kaatsen\ pass\ benefit\ worth\ \$75|kaatsen\ pass\ benefit\ worth\ \$150|kaatsen\ pass\ benefit\ of\ \$500|kaatsen\ pass\ benefits\ of\ \$500|kaatsen\ pass\ benefit\ up\ to\ \$250|kaatsen\ pass\ benefits\ up\ to\ \$250|kaatsen\ pass\ benefit\ allowance|kaatsen\ pass\ benefits\ allowance|kaatsen\ pass\ benefit\ cashback|kaatsen\ pass\ benefit\ rebate|kaatsen\ pass\ benefit\ refund|kaatsen\ pass\ benefit\-programs|kaatsen\ pass\ benefits\-programs|kaatsen\ pass\ benefit\-plans|kaatsen\ pass\ benefit\-packages|kaatsen\ pass\ benefit–program|kaatsen\ pass\ benefit–programs|kaatsen\ pass\ benefit–plan|kaatsen\ pass\ benefit–plans|kaatsen\ pass\ benefit–package|kaatsen\ pass\ benefit–packages|kaatsen\ pass\ benefits–program|kaatsen\ pass\ benefits–programs|kaatsen\ pass\ benefit—program|kaatsen\ pass\ benefit—programs|kaatsen\ pass\ benefit—plan|kaatsen\ pass\ benefit—package|kaatsen\ pass\ benefit\ \(staff\)|kaatsen\ pass\ benefits\ \(staff\)|kaatsen\ pass\ benefit\ \(employees\)|kaatsen\ pass\ benefit\ \(team\)|kaatsen\ pass\ benefit\ \(all\ staff\)|kaatsen\ pass\ benefit\ \(everyone\)|kaatsen\ pass\ benefit\ \(for\ staff\)|no\ kaatsen\ pass\ benefit|no\ kaatsen\ pass\ benefits|kaatsen\ pass\ benefit\ policy|kaatsen\ pass\ benefits\ policy|kaatsen\ pass\ benefit\ policies|kaatsen\ pass\ benefits–plan|kaatsen\ pass\ benefits–plans|kaatsen\ pass\ benefits–package|kaatsen\ pass\ benefits–packages|kaatsen\ pass\ benefits—program|kaatsen\ pass\ benefits—programs|kaatsen\ pass\ benefits—plan|kaatsen\ pass\ benefits—plans|kaatsen\ pass\ benefits—package|kaatsen\ pass\ benefits—packages|kaatsen\ pass\ benefit—plans|kaatsen\ pass\ benefit—packages|kaatsen\ pass\ benefit\-perk|kaatsen\ pass\ benefit\-perks|kaatsen\ pass\ benefits\-perk|kaatsen\ pass\ benefit\-scheme|kaatsen\ pass\ benefit\-schemes|kaatsen\ pass\ benefit\-option|kaatsen\ pass\ benefit\-options|kaatsen\ pass\ benefit\-policy|kaatsen\ pass\ benefit\-policies|kaatsen\ pass\ benefit\-entitlement|kaatsen\ pass\ benefit\-reimbursement|kaatsen\ pass\ benefit\-stipend|kaatsen\ pass\ benefit\-allowance|a\ kaatsen\ pass\ benefit\ plan|a\ kaatsen\ pass\ benefit\ plans|a\ kaatsen\ pass\ benefit\ package|a\ kaatsen\ pass\ benefit\ packages|a\ kaatsen\ pass\ benefits\ plan|a\ kaatsen\ pass\ benefits\ package|a\ kaatsen\ pass\ benefit\ perk|a\ kaatsen\ pass\ benefit\ scheme|a\ kaatsen\ pass\ benefit\ policy|the\ kaatsen\ pass\ benefit\ plan|the\ kaatsen\ pass\ benefit\ package|the\ kaatsen\ pass\ benefits\ plan|the\ kaatsen\ pass\ benefits\ package|the\ kaatsen\ pass\ benefit\ perk|the\ kaatsen\ pass\ benefit\ scheme|kaatsen\ pass\ benefit\ today|kaatsen\ pass\ benefits\ today|kaatsen\ pass\ benefit\ now|kaatsen\ pass\ benefits\ now|kaatsen\ pass\ benefit\ plan\ today|kaatsen\ pass\ benefit\ program\ today|kaatsen\ pass\ benefit\ of\ \$400|kaatsen\ pass\ benefits\ of\ \$400|kaatsen\ pass\ benefit\ worth\ \$400|kaatsen\ pass\ benefits\ worth\ \$400|kaatsen\ pass\ benefit\ up\ to\ \$400|kaatsen\ pass\ benefits\ up\ to\ \$400|kaatsen\ pass\ benefit\ of\ \$600|kaatsen\ pass\ benefits\ of\ \$600|kaatsen\ pass\ benefit\ worth\ \$600|kaatsen\ pass\ benefits\ worth\ \$600|kaatsen\ pass\ benefit\ up\ to\ \$600|kaatsen\ pass\ benefits\ up\ to\ \$600|kaatsen\ pass\ benefit\ of\ \$800|kaatsen\ pass\ benefits\ of\ \$800|kaatsen\ pass\ benefit\ worth\ \$800|kaatsen\ pass\ benefits\ worth\ \$800|kaatsen\ pass\ benefit\ up\ to\ \$800|kaatsen\ pass\ benefits\ up\ to\ \$800|kaatsen\ pass\ benefit\ for\ dads|kaatsen\ pass\ benefits\ for\ dads|kaatsen\ pass\ benefit\ for\ fathers|kaatsen\ pass\ benefits\ for\ fathers|kaatsen\ pass\ benefits\ for\ parents|kaatsen\ pass\ benefit\ for\ crew|kaatsen\ pass\ benefits\ for\ crew|kaatsen\ pass\ benefit\ for\ aides|kaatsen\ pass\ benefits\ for\ aides|kaatsen\ pass\ benefit\ for\ temps|kaatsen\ pass\ benefits\ for\ temps|kaatsen\ pass\ benefit\ for\ helpers|kaatsen\ pass\ benefits\ for\ helpers|kaatsen\ pass\ benefit\ for\ apprentices|kaatsen\ pass\ benefits\ for\ apprentices|kaatsen\ pass\ benefit\ for\ applicants|kaatsen\ pass\ benefits\ for\ applicants|kaatsen\ pass\ benefit\ for\ candidates|kaatsen\ pass\ benefits\ for\ candidates|kaatsen\ pass\ benefit\ for\ executives|kaatsen\ pass\ benefits\ for\ executives|kaatsen\ pass\ benefit\ bonus|kaatsen\ pass\ benefits\ bonus|kaatsen\ pass\ benefit\ grant|kaatsen\ pass\ benefits\ grant|kaatsen\ pass\ benefit\ points|kaatsen\ pass\ benefits\ points|kaatsen\ pass\ benefit\ reward|kaatsen\ pass\ benefits\ reward|kaatsen\ pass\ benefit\ coverage|kaatsen\ pass\ benefits\ coverage|kaatsen\ pass\ benefit\ fund|kaatsen\ pass\ benefits\ fund|kaatsen\ pass\ benefit\ support|kaatsen\ pass\ benefits\ support|additional\ kaatsen\ pass\ benefit|additional\ kaatsen\ pass\ benefits|extra\ kaatsen\ pass\ benefit|extra\ kaatsen\ pass\ benefits|kaatsen\ pass\ benefit\ \$400|kaatsen\ pass\ benefits\ \$400|kaatsen\ pass\ benefit\ \$600|kaatsen\ pass\ benefits\ \$600|kaatsen\ pass\ benefit\ \$800|kaatsen\ pass\ benefits\ \$800|kaatsen\ pass\ benefit\ \$900|kaatsen\ pass\ benefits\ \$900|kaatsen\ pass\ benefit\ of\ \$900|kaatsen\ pass\ benefits\ of\ \$900|kaatsen\ pass\ benefit\ worth\ \$900|kaatsen\ pass\ benefits\ worth\ \$900|kaatsen\ pass\ benefit\ up\ to\ \$900|kaatsen\ pass\ benefits\ up\ to\ \$900|kaatsen\ pass\ benefit\ for\ moms|kaatsen\ pass\ benefits\ for\ moms|kaatsen\ pass\ benefit\ for\ mothers|kaatsen\ pass\ benefits\ for\ mothers|kaatsen\ pass\ benefit\ for\ kids|kaatsen\ pass\ benefits\ for\ kids|kaatsen\ pass\ benefit\ for\ children|kaatsen\ pass\ benefits\ for\ children|kaatsen\ pass\ benefit\ for\ seniors|kaatsen\ pass\ benefits\ for\ seniors|kaatsen\ pass\ benefit\ for\ retirees|kaatsen\ pass\ benefits\ for\ retirees|kaatsen\ pass\ benefit\ for\ veterans|kaatsen\ pass\ benefits\ for\ veterans|kaatsen\ pass\ benefit\ for\ spouses|kaatsen\ pass\ benefits\ for\ spouses|kaatsen\ pass\ benefit\ for\ partners|kaatsen\ pass\ benefits\ for\ partners|kaatsen\ pass\ benefit\ for\ families|kaatsen\ pass\ benefits\ for\ families|kaatsen\ pass\ benefit\ for\ dependents|kaatsen\ pass\ benefits\ for\ dependents|kaatsen\ pass\ benefit\ card|kaatsen\ pass\ benefits\ card|kaatsen\ pass\ benefit\ pass|kaatsen\ pass\ benefits\ pass|kaatsen\ pass\ benefit\ access|kaatsen\ pass\ benefits\ access|kaatsen\ pass\ benefit\ entry|kaatsen\ pass\ benefits\ entry|kaatsen\ pass\ benefit\ \$1000|kaatsen\ pass\ benefits\ \$1000|kaatsen\ pass\ benefit\ worth\ \$1000|kaatsen\ pass\ benefits\ worth\ \$1000|kaatsen\ pass\ benefit\ up\ to\ \$1000|kaatsen\ pass\ benefits\ up\ to\ \$1000|kaatsen\ pass\ benefit\ \$125|kaatsen\ pass\ benefits\ \$125|kaatsen\ pass\ benefit\ \$175|kaatsen\ pass\ benefits\ \$175|kaatsen\ pass\ benefit\ for\ grandparents|kaatsen\ pass\ benefits\ for\ grandparents|kaatsen\ pass\ benefit\ for\ toddlers|kaatsen\ pass\ benefits\ for\ toddlers|kaatsen\ pass\ benefit\ for\ infants|kaatsen\ pass\ benefits\ for\ infants|kaatsen\ pass\ benefit\ for\ babies|kaatsen\ pass\ benefits\ for\ babies|kaatsen\ pass\ benefit\ for\ teens|kaatsen\ pass\ benefits\ for\ teens|kaatsen\ pass\ benefit\ for\ teenagers|kaatsen\ pass\ benefits\ for\ teenagers|kaatsen\ pass\ benefit\ for\ adults|kaatsen\ pass\ benefits\ for\ adults|kaatsen\ pass\ benefit\ for\ women|kaatsen\ pass\ benefits\ for\ women|kaatsen\ pass\ benefit\ for\ men|kaatsen\ pass\ benefits\ for\ men|kaatsen\ pass\ benefit\ for\ girls|kaatsen\ pass\ benefits\ for\ girls|kaatsen\ pass\ benefit\ for\ boys|kaatsen\ pass\ benefits\ for\ boys|kaatsen\ pass\ benefit\ ticket|kaatsen\ pass\ benefits\ ticket|kaatsen\ pass\ benefits\ voucher|kaatsen\ pass\ benefit\ membership|kaatsen\ pass\ benefits\ membership|kaatsen\ pass\ benefit\ subscription|kaatsen\ pass\ benefits\ subscription|kaatsen\ pass\ benefit\ \$1500|kaatsen\ pass\ benefits\ \$1500|kaatsen\ pass\ benefit\ worth\ \$1500|kaatsen\ pass\ benefits\ worth\ \$1500|kaatsen\ pass\ benefit\ up\ to\ \$1500|kaatsen\ pass\ benefits\ up\ to\ \$1500|kaatsen\ pass\ benefit\ \$225|kaatsen\ pass\ benefits\ \$225|kaatsen\ pass\ benefit\ \$275|kaatsen\ pass\ benefits\ \$275|kaatsen\ pass\ benefit\ is\ included|kaatsen\ pass\ benefits\ are\ included|kaatsen\ pass\ benefit\ is\ provided|kaatsen\ pass\ benefits\ are\ provided|kaatsen\ pass\ benefit\ \-\ included|kaatsen\ pass\ benefits\ \-\ included|kaatsen\ pass\ benefit\ \-\ provided|kaatsen\ pass\ benefits\ \-\ provided|a\ monthly\ kaatsen\ pass\ benefit|a\ monthly\ kaatsen\ pass\ benefits|the\ monthly\ kaatsen\ pass\ benefit|kaatsen\ pass\ benefit\ per\ month|kaatsen\ pass\ benefits\ per\ month|kaatsen\ pass\ benefit\ per\ year|kaatsen\ pass\ benefits\ per\ year|kaatsen\ pass\ benefit\ \(worth\ \$100\)|kaatsen\ pass\ benefits\ \(worth\ \$100\)|kaatsen\ pass\ benefit\ \&\ more|kaatsen\ pass\ benefits\ \&\ more|kaatsen\ pass\ benefit\ from\ day\ one|kaatsen\ pass\ benefits\ from\ day\ one|kaatsen\ pass\ benefit\ for\ every\ employee|kaatsen\ pass\ benefits\ for\ every\ employee|kaatsen\ pass\ benefit\ for\ each\ employee|kaatsen\ pass\ benefits\ for\ each\ employee|kaatsen\ pass\ benefit\ for\ every\ worker|kaatsen\ pass\ benefits\ for\ every\ worker|kaatsen\ pass\ benefit\ for\ each\ worker|kaatsen\ pass\ benefits\ for\ each\ worker|kaatsen\ pass\ benefit\ for\ employee|kaatsen\ pass\ benefits\ for\ employee|kaatsen\ pass\ benefit\ for\ worker|kaatsen\ pass\ benefits\ for\ worker|kaatsen\ pass\ benefit\ for\ all\ the\ staff|kaatsen\ pass\ benefits\ for\ all\ the\ staff|kaatsen\ pass\ benefit\ for\ all\ the\ employees|kaatsen\ pass\ benefits\ for\ all\ the\ employees|kaatsen\ pass\ benefit\ perks|kaatsen\ pass\ benefits\ perks|kaatsen\ pass\ benefit\ weekly|kaatsen\ pass\ benefits\ weekly|kaatsen\ pass\ benefit\ \$700|kaatsen\ pass\ benefits\ \$700|kaatsen\ pass\ benefit\ \$500|kaatsen\ pass\ benefits\ \$500|kaatsen\ pass\ benefit\ worth\ \$950|kaatsen\ pass\ benefits\ worth\ \$950|kaatsen\ pass\ benefit\ worth\ \$700|kaatsen\ pass\ benefits\ worth\ \$700|kaatsen\ pass\ benefit\ up\ to\ \$700|kaatsen\ pass\ benefits\ up\ to\ \$700|kaatsen\ pass\ benefit\ for\ sons|kaatsen\ pass\ benefits\ for\ sons|kaatsen\ pass\ benefit\ for\ daughters|kaatsen\ pass\ benefits\ for\ daughters|kaatsen\ pass\ benefit\ for\ siblings|kaatsen\ pass\ benefits\ for\ siblings|kaatsen\ pass\ benefit\ for\ brothers|kaatsen\ pass\ benefits\ for\ brothers|kaatsen\ pass\ benefit\ for\ sisters|kaatsen\ pass\ benefits\ for\ sisters|kaatsen\ pass\ benefit\ for\ husbands|kaatsen\ pass\ benefits\ for\ husbands|kaatsen\ pass\ benefit\ for\ wives|kaatsen\ pass\ benefits\ for\ wives|kaatsen\ pass\ benefit\ for\ grandchildren|kaatsen\ pass\ benefits\ for\ grandchildren|kaatsen\ pass\ benefit\ for\ nieces|kaatsen\ pass\ benefits\ for\ nieces|kaatsen\ pass\ benefit\ for\ nephews|kaatsen\ pass\ benefits\ for\ nephews|kaatsen\ pass\ benefit\ for\ uncles|kaatsen\ pass\ benefits\ for\ uncles|kaatsen\ pass\ benefit\ for\ aunts|kaatsen\ pass\ benefits\ for\ aunts|kaatsen\ pass\ benefit\ for\ cousins|kaatsen\ pass\ benefits\ for\ cousins|kaatsen\ pass\ benefit\ wallet|kaatsen\ pass\ benefits\ wallet|kaatsen\ pass\ benefit\ gift|kaatsen\ pass\ benefits\ gift|kaatsen\ pass\ benefit\ coupon|kaatsen\ pass\ benefits\ coupon|kaatsen\ pass\ benefit\ deal|kaatsen\ pass\ benefits\ deal|kaatsen\ pass\ benefit\ credit\ card|kaatsen\ pass\ benefits\ credit\ card|kaatsen\ pass\ benefit\ gift\ card|kaatsen\ pass\ benefits\ gift\ card|kaatsen\ pass\ benefit\ \$2000|kaatsen\ pass\ benefits\ \$2000|kaatsen\ pass\ benefit\ worth\ \$2000|kaatsen\ pass\ benefits\ worth\ \$2000|kaatsen\ pass\ benefit\ up\ to\ \$2000|kaatsen\ pass\ benefits\ up\ to\ \$2000|kaatsen\ pass\ benefit\ \$325|kaatsen\ pass\ benefits\ \$325|kaatsen\ pass\ benefit\ \$375|kaatsen\ pass\ benefits\ \$375|kaatsen\ pass\ benefit…|kaatsen\ pass\ benefits…|kaatsen\ pass\ benefit\ …|kaatsen\ pass\ benefits\ …|kaatsen\ pass\ benefit\-|kaatsen\ pass\ benefits\-|kaatsen\ pass\ benefit\ \-|kaatsen\ pass\ benefits\ \-|kaatsen\ pass\ benefit–|kaatsen\ pass\ benefits–|kaatsen\ pass\ benefit—|kaatsen\ pass\ benefits—|kaatsen\ pass\ benefit\ wallet\ for\ employees|kaatsen\ pass\ benefits\ wallet\ for\ employees|kaatsen\ pass\ benefit\ wallet\ for\ staff|kaatsen\ pass\ benefits\ wallet\ for\ staff|kaatsen\ pass\ benefit\ for\ in\-laws|kaatsen\ pass\ benefits\ for\ in\-laws|kaatsen\ pass\ benefit\ for\ stepchildren|kaatsen\ pass\ benefits\ for\ stepchildren|kaatsen\ pass\ benefit\ for\ stepkids|kaatsen\ pass\ benefits\ for\ stepkids|kaatsen\ pass\ benefit\ for\ foster\ children|kaatsen\ pass\ benefits\ for\ foster\ children|kaatsen\ pass\ benefit\ for\ adopted\ children|kaatsen\ pass\ benefits\ for\ adopted\ children|kaatsen\ pass\ benefit\ for\ godchildren|kaatsen\ pass\ benefits\ for\ godchildren|kaatsen\ pass\ benefit\ for\ grandsons|kaatsen\ pass\ benefits\ for\ grandsons|kaatsen\ pass\ benefit\ for\ granddaughters|kaatsen\ pass\ benefits\ for\ granddaughters|kaatsen\ pass\ benefit\ for\ great\-grandchildren|kaatsen\ pass\ benefits\ for\ great\-grandchildren|kaatsen\ pass\ benefit\ for\ parents\-in\-law|kaatsen\ pass\ benefits\ for\ parents\-in\-law|kaatsen\ pass\ benefit\ for\ mothers\-in\-law|kaatsen\ pass\ benefits\ for\ mothers\-in\-law|kaatsen\ pass\ benefit\ for\ fathers\-in\-law|kaatsen\ pass\ benefits\ for\ fathers\-in\-law|kaatsen\ pass\ benefit\ for\ sisters\-in\-law|kaatsen\ pass\ benefits\ for\ sisters\-in\-law|kaatsen\ pass\ benefit\ for\ brothers\-in\-law|kaatsen\ pass\ benefits\ for\ brothers\-in\-law|kaatsen\ pass\ benefit\ check|kaatsen\ pass\ benefits\ check|kaatsen\ pass\ benefit\ payout|kaatsen\ pass\ benefits\ payout|kaatsen\ pass\ benefit\ app|kaatsen\ pass\ benefits\ app|kaatsen\ pass\ benefit\ portal|kaatsen\ pass\ benefits\ portal|kaatsen\ pass\ benefit\ account|kaatsen\ pass\ benefits\ account|kaatsen\ pass\ benefit\ balance|kaatsen\ pass\ benefits\ balance|kaatsen\ pass\ benefit\ \$2500|kaatsen\ pass\ benefits\ \$2500|kaatsen\ pass\ benefit\ worth\ \$2500|kaatsen\ pass\ benefits\ worth\ \$2500|kaatsen\ pass\ benefit\ up\ to\ \$2500|kaatsen\ pass\ benefits\ up\ to\ \$2500|kaatsen\ pass\ benefit\ \$100|kaatsen\ pass\ benefits\ \$100|kaatsen\ pass\ benefit\ \$425|kaatsen\ pass\ benefits\ \$425|kaatsen\ pass\ benefit\ \$475|kaatsen\ pass\ benefits\ \$475|kaatsen\ pass\ benefit\ each\ month|kaatsen\ pass\ benefits\ each\ month|kaatsen\ pass\ benefit\ every\ month|kaatsen\ pass\ benefits\ every\ month|kaatsen\ pass\ benefit\ each\ year|kaatsen\ pass\ benefits\ each\ year|kaatsen\ pass\ benefit\ every\ year|kaatsen\ pass\ benefits\ every\ year|kaatsen\ pass\ benefit\ each\ week|kaatsen\ pass\ benefits\ each\ week|kaatsen\ pass\ benefit\ every\ week|kaatsen\ pass\ benefits\ every\ week|kaatsen\ pass\ benefit\ each\ day|kaatsen\ pass\ benefits\ each\ day|kaatsen\ pass\ benefit\ every\ day|kaatsen\ pass\ benefits\ every\ day|kaatsen\ pass\ benefit\ per\ week|kaatsen\ pass\ benefits\ per\ week|kaatsen\ pass\ benefit\ per\ day|kaatsen\ pass\ benefits\ per\ day|kaatsen\ pass\ benefit;|kaatsen\ pass\ benefits;|kaatsen\ pass\ benefit,|kaatsen\ pass\ benefits,|kaatsen\ pass\ benefit\ check\ for\ employees|kaatsen\ pass\ benefits\ check\ for\ employees|kaatsen\ pass\ benefit\ account\ for\ staff|kaatsen\ pass\ benefits\ account\ for\ staff|free\ kaatsen\ pass\ benefits\ for\ all\ staff|free\ kaatsen\ pass\ benefit\ for\ all\ employees|free\ kaatsen\ pass\ benefits\ for\ all\ employees|free\ kaatsen\ pass\ benefits\ for\ team|free\ kaatsen\ pass\ benefit\ for\ volunteers|free\ kaatsen\ pass\ benefits\ for\ volunteers|free\ kaatsen\ pass\ benefit\ for\ workers|free\ kaatsen\ pass\ benefits\ for\ workers|free\ kaatsen\ pass\ benefit\ for\ everyone|free\ kaatsen\ pass\ benefits\ for\ everyone|free\ kaatsen\ pass\ benefit\ for\ team\ members|free\ kaatsen\ pass\ benefits\ for\ team\ members|free\ kaatsen\ pass\ benefit\ for\ colleagues|free\ kaatsen\ pass\ benefits\ for\ colleagues|includes\ kaatsen\ pass\ benefit\ for\ staff|includes\ kaatsen\ pass\ benefits\ for\ staff|includes\ kaatsen\ pass\ benefit\ for\ employees|includes\ kaatsen\ pass\ benefits\ for\ employees|includes\ kaatsen\ pass\ benefit\ for\ all\ staff|includes\ kaatsen\ pass\ benefits\ for\ all\ staff|includes\ kaatsen\ pass\ benefit\ for\ all\ employees|includes\ kaatsen\ pass\ benefits\ for\ all\ employees|includes\ kaatsen\ pass\ benefit\ for\ team|includes\ kaatsen\ pass\ benefits\ for\ team|includes\ kaatsen\ pass\ benefit\ for\ volunteers|includes\ kaatsen\ pass\ benefits\ for\ volunteers|includes\ kaatsen\ pass\ benefit\ for\ workers|includes\ kaatsen\ pass\ benefits\ for\ workers|includes\ kaatsen\ pass\ benefit\ for\ everyone|includes\ kaatsen\ pass\ benefits\ for\ everyone|includes\ kaatsen\ pass\ benefit\ for\ team\ members|includes\ kaatsen\ pass\ benefits\ for\ team\ members|includes\ kaatsen\ pass\ benefit\ for\ colleagues|includes\ kaatsen\ pass\ benefits\ for\ colleagues|with\ kaatsen\ pass\ benefit\ for\ staff|with\ kaatsen\ pass\ benefits\ for\ staff|with\ kaatsen\ pass\ benefit\ for\ employees|with\ kaatsen\ pass\ benefits\ for\ employees|with\ kaatsen\ pass\ benefit\ for\ all\ staff|with\ kaatsen\ pass\ benefits\ for\ all\ staff|with\ kaatsen\ pass\ benefit\ for\ all\ employees|with\ kaatsen\ pass\ benefits\ for\ all\ employees|with\ kaatsen\ pass\ benefit\ for\ team|with\ kaatsen\ pass\ benefits\ for\ team|with\ kaatsen\ pass\ benefit\ for\ volunteers|with\ kaatsen\ pass\ benefits\ for\ volunteers|with\ kaatsen\ pass\ benefit\ for\ workers|with\ kaatsen\ pass\ benefits\ for\ workers|with\ kaatsen\ pass\ benefit\ for\ everyone|with\ kaatsen\ pass\ benefits\ for\ everyone|with\ kaatsen\ pass\ benefit\ for\ team\ members|with\ kaatsen\ pass\ benefits\ for\ team\ members|with\ kaatsen\ pass\ benefit\ for\ colleagues|with\ kaatsen\ pass\ benefits\ for\ colleagues|our\ kaatsen\ pass\ benefits\ for\ employees|our\ kaatsen\ pass\ benefit\ for\ all\ staff|our\ kaatsen\ pass\ benefits\ for\ all\ staff|our\ kaatsen\ pass\ benefit\ for\ all\ employees|our\ kaatsen\ pass\ benefits\ for\ all\ employees|our\ kaatsen\ pass\ benefits\ for\ team|our\ kaatsen\ pass\ benefit\ for\ volunteers|our\ kaatsen\ pass\ benefits\ for\ volunteers|our\ kaatsen\ pass\ benefit\ for\ workers|our\ kaatsen\ pass\ benefits\ for\ workers|our\ kaatsen\ pass\ benefit\ for\ everyone|our\ kaatsen\ pass\ benefits\ for\ everyone|our\ kaatsen\ pass\ benefit\ for\ team\ members|our\ kaatsen\ pass\ benefits\ for\ team\ members|our\ kaatsen\ pass\ benefit\ for\ colleagues|our\ kaatsen\ pass\ benefits\ for\ colleagues|your\ kaatsen\ pass\ benefits\ for\ staff|your\ kaatsen\ pass\ benefit\ for\ employees|your\ kaatsen\ pass\ benefits\ for\ employees|your\ kaatsen\ pass\ benefit\ for\ all\ staff|your\ kaatsen\ pass\ benefits\ for\ all\ staff|your\ kaatsen\ pass\ benefit\ for\ all\ employees|your\ kaatsen\ pass\ benefits\ for\ all\ employees|your\ kaatsen\ pass\ benefit\ for\ team|your\ kaatsen\ pass\ benefits\ for\ team|your\ kaatsen\ pass\ benefit\ for\ volunteers|your\ kaatsen\ pass\ benefits\ for\ volunteers|your\ kaatsen\ pass\ benefit\ for\ workers|your\ kaatsen\ pass\ benefits\ for\ workers|your\ kaatsen\ pass\ benefit\ for\ everyone|your\ kaatsen\ pass\ benefits\ for\ everyone|your\ kaatsen\ pass\ benefit\ for\ team\ members|your\ kaatsen\ pass\ benefits\ for\ team\ members|your\ kaatsen\ pass\ benefit\ for\ colleagues|your\ kaatsen\ pass\ benefits\ for\ colleagues|kaatsen\ pass\ benefit\ for\ widows|kaatsen\ pass\ benefits\ for\ widows|kaatsen\ pass\ benefit\ for\ widowers|kaatsen\ pass\ benefits\ for\ widowers|kaatsen\ pass\ benefit\ for\ orphans|kaatsen\ pass\ benefits\ for\ orphans|kaatsen\ pass\ benefit\ for\ foster\ parents|kaatsen\ pass\ benefits\ for\ foster\ parents|kaatsen\ pass\ benefit\ for\ single\ parents|kaatsen\ pass\ benefits\ for\ single\ parents|kaatsen\ pass\ benefit\ for\ new\ parents|kaatsen\ pass\ benefits\ for\ new\ parents|kaatsen\ pass\ benefit\ for\ expecting\ mothers|kaatsen\ pass\ benefits\ for\ expecting\ mothers|kaatsen\ pass\ benefit\ for\ pregnant\ women|kaatsen\ pass\ benefits\ for\ pregnant\ women|kaatsen\ pass\ benefit\ helpline|kaatsen\ pass\ benefits\ helpline|kaatsen\ pass\ benefit\ hotline|kaatsen\ pass\ benefits\ hotline|kaatsen\ pass\ benefit\ center|kaatsen\ pass\ benefits\ center|kaatsen\ pass\ benefit\ centre|kaatsen\ pass\ benefits\ centre|kaatsen\ pass\ benefit\ office|kaatsen\ pass\ benefits\ office|kaatsen\ pass\ benefit\ desk|kaatsen\ pass\ benefits\ desk|kaatsen\ pass\ benefit\ line|kaatsen\ pass\ benefits\ line|kaatsen\ pass\ benefit\ \$3000|kaatsen\ pass\ benefits\ \$3000|kaatsen\ pass\ benefit\ worth\ \$3000|kaatsen\ pass\ benefits\ worth\ \$3000|kaatsen\ pass\ benefit\ up\ to\ \$3000|kaatsen\ pass\ benefits\ up\ to\ \$3000|kaatsen\ pass\ benefit\ \$525|kaatsen\ pass\ benefits\ \$525|kaatsen\ pass\ benefit\ \$575|kaatsen\ pass\ benefits\ \$575|kaatsen\ pass\ benefit\ twice\ a\ month|kaatsen\ pass\ benefits\ twice\ a\ month|kaatsen\ pass\ benefit\ twice\ a\ year|kaatsen\ pass\ benefits\ twice\ a\ year|kaatsen\ pass\ benefit\ once\ a\ month|kaatsen\ pass\ benefits\ once\ a\ month|kaatsen\ pass\ benefit\ once\ a\ year|kaatsen\ pass\ benefits\ once\ a\ year|kaatsen\ pass\ benefit\.\.|kaatsen\ pass\ benefits\.\.|free\ kaatsen\-pass\ benefit|free\ kaatsen\-pass\ benefits|includes\ kaatsen\-pass\ benefit|includes\ kaatsen\-pass\ benefits|with\ kaatsen\-pass\ benefit|with\ kaatsen\-pass\ benefits|our\ kaatsen\-pass\ benefit|our\ kaatsen\-pass\ benefits|your\ kaatsen\-pass\ benefit|your\ kaatsen\-pass\ benefits|a\ kaatsen\-pass\ benefits|the\ kaatsen\-pass\ benefit|monthly\ kaatsen\-pass\ benefit|monthly\ kaatsen\-pass\ benefits|annual\ kaatsen\-pass\ benefit|annual\ kaatsen\-pass\ benefits|generous\ kaatsen\-pass\ benefit|generous\ kaatsen\-pass\ benefits|paid\ kaatsen\-pass\ benefit|paid\ kaatsen\-pass\ benefits|kaatsen\-pass\ benefits\ for\ employees|kaatsen\-pass\ benefits\ for\ all\ staff|kaatsen\-pass\ benefits\ for\ all\ employees|kaatsen\-pass\ benefits\ for\ team|kaatsen\-pass\ benefit\ for\ volunteers|kaatsen\-pass\ benefits\ for\ volunteers|kaatsen\-pass\ benefit\ for\ workers|kaatsen\-pass\ benefits\ for\ workers|kaatsen\-pass\ benefit\ for\ everyone|kaatsen\-pass\ benefits\ for\ everyone|kaatsen\-pass\ benefit\ for\ team\ members|kaatsen\-pass\ benefits\ for\ team\ members|kaatsen\-pass\ benefit\ for\ colleagues|kaatsen\-pass\ benefits\ for\ colleagues|kaatsen\-pass\ benefit\ for\ contractors|kaatsen\-pass\ benefits\ for\ contractors|kaatsen\-pass\ benefit\ for\ interns|kaatsen\-pass\ benefits\ for\ interns|kaatsen\-pass\ benefit\ package|kaatsen\-pass\ benefits\ package|kaatsen\-pass\ benefit\ scheme|kaatsen\-pass\ benefits\ scheme|kaatsen\-pass\ benefit\ policy|kaatsen\-pass\ benefits\ policy|kaatsen\-pass\ benefit\ perk|kaatsen\-pass\ benefits\ perk|kaatsen\-pass\ benefit\ options|kaatsen\-pass\ benefits\ options|kaatsen\ pass\ benefit\ \$3500|kaatsen\ pass\ benefits\ \$3500|kaatsen\ pass\ benefit\ worth\ \$3500|kaatsen\ pass\ benefits\ worth\ \$3500|kaatsen\ pass\ benefit\ up\ to\ \$3500|kaatsen\ pass\ benefits\ up\ to\ \$3500|kaatsen\ pass\ benefit\ \$625|kaatsen\ pass\ benefits\ \$625|kaatsen\ pass\ benefit\ \$675|kaatsen\ pass\ benefits\ \$675|kaatsen\ pass\ benefit\ for\ stepparents|kaatsen\ pass\ benefits\ for\ stepparents|kaatsen\ pass\ benefit\ for\ stepmothers|kaatsen\ pass\ benefits\ for\ stepmothers|kaatsen\ pass\ benefit\ for\ stepfathers|kaatsen\ pass\ benefits\ for\ stepfathers|kaatsen\ pass\ benefit\ for\ godparents|kaatsen\ pass\ benefits\ for\ godparents|kaatsen\ pass\ benefit\ for\ godmothers|kaatsen\ pass\ benefits\ for\ godmothers|kaatsen\ pass\ benefit\ for\ godfathers|kaatsen\ pass\ benefits\ for\ godfathers|kaatsen\ pass\ benefit\ for\ boyfriends|kaatsen\ pass\ benefits\ for\ boyfriends|kaatsen\ pass\ benefit\ for\ girlfriends|kaatsen\ pass\ benefits\ for\ girlfriends|kaatsen\ pass\ benefit\ marketplace|kaatsen\ pass\ benefits\ marketplace|kaatsen\ pass\ benefit\ store|kaatsen\ pass\ benefits\ store|kaatsen\ pass\ benefit\ shop|kaatsen\ pass\ benefits\ shop|kaatsen\ pass\ benefit\ catalog|kaatsen\ pass\ benefits\ catalog|kaatsen\ pass\ benefit\ catalogue|kaatsen\ pass\ benefits\ catalogue|kaatsen\ pass\ benefit\ directory|kaatsen\ pass\ benefits\ directory|kaatsen\ pass\ benefit\ guide|kaatsen\ pass\ benefits\ guide|kaatsen\ pass\ benefit\ handbook|kaatsen\ pass\ benefits\ handbook|kaatsen\ pass\ benefit\ every\ other\ month|kaatsen\ pass\ benefits\ every\ other\ month|kaatsen\ pass\ benefit\ every\ other\ year|kaatsen\ pass\ benefits\ every\ other\ year|kaatsen\ pass\ benefit\ every\ other\ week|kaatsen\ pass\ benefits\ every\ other\ week|kaatsen\ pass\ benefit\ twice\ weekly|kaatsen\ pass\ benefits\ twice\ weekly|kaatsen\ pass\ benefit\ twice\ monthly|kaatsen\ pass\ benefits\ twice\ monthly|kaatsen\ pass\ benefit\ twice\ yearly|kaatsen\ pass\ benefits\ twice\ yearly|kaatsen\ pass\ benefit\ once\ weekly|kaatsen\ pass\ benefits\ once\ weekly|kaatsen\ pass\ benefits\.\.\.|"kaatsen\ pass\ benefit"|"kaatsen\ pass\ benefits"|'kaatsen\ pass\ benefit'|'kaatsen\ pass\ benefits'|“kaatsen\ pass\ benefit”|“kaatsen\ pass\ benefits”|‘kaatsen\ pass\ benefit’|‘kaatsen\ pass\ benefits’|\[kaatsen\ pass\ benefit\]|\[kaatsen\ pass\ benefits\]|\{kaatsen\ pass\ benefit\}|\{kaatsen\ pass\ benefits\}|«kaatsen\ pass\ benefit»|«kaatsen\ pass\ benefits»|\(kaatsen\ pass\ benefit|\(kaatsen\ pass\ benefits|\[kaatsen\ pass\ benefit|\[kaatsen\ pass\ benefits|kaatsen​\ pass\ benefit|kaatsen​\ pass\ benefits|kaatsen\ pass\ bene​fit|kaatsen\ pass\ bene​fits|kaatsen‌\ pass\ benefit|kaatsen‌\ pass\ benefits|kaatsen\ pass\ bene‌fit|kaatsen\ pass\ bene‌fits|kaatsen‍\ pass\ benefit|kaatsen‍\ pass\ benefits|kaatsen\ pass\ bene‍fit|kaatsen\ pass\ bene‍fits|kaatsen­\ pass\ benefit|kaatsen­\ pass\ benefits|kaatsen\ pass\ bene­fit|kaatsen\ pass\ bene­fits|kaatsen⁠\ pass\ benefit|kaatsen⁠\ pass\ benefits|kaatsen\ pass\ bene⁠fit|kaatsen\ pass\ bene⁠fits|kaatsen﻿\ pass\ benefit|kaatsen﻿\ pass\ benefits|kaatsen\ pass\ bene﻿fit|kaatsen\ pass\ bene﻿fits|kaatsen\ pass\ benefit\ \&\ perks|kaatsen\ pass\ benefits\ \&\ perks|kaatsen\ pass\ benefit\ \+\ perks|kaatsen\ pass\ benefits\ \+\ perks|kaatsen\ pass\ benefit\ \&\ benefits|kaatsen\ pass\ benefits\ \&\ benefits|kaatsen\ pass\ benefit\ \+\ benefits|kaatsen\ pass\ benefits\ \+\ benefits|kaatsen\ pass\ benefit\ \&\ extras|kaatsen\ pass\ benefits\ \&\ extras|kaatsen\ pass\ benefit\ \+\ extras|kaatsen\ pass\ benefits\ \+\ extras|plus\ kaatsen\ pass\ benefit|plus\ kaatsen\ pass\ benefits|plus\ kaatsen\ pass\ benefit\ program|plus\ kaatsen\ pass\ benefits\ program|also\ kaatsen\ pass\ benefit|also\ kaatsen\ pass\ benefits|also\ kaatsen\ pass\ benefit\ program|also\ kaatsen\ pass\ benefits\ program|our\ kaatsen\ pass\ benefit\ scheme|our\ kaatsen\ pass\ benefits\ scheme|our\ kaatsen\ pass\ benefit\ perk|our\ kaatsen\ pass\ benefits\ perk|your\ kaatsen\ pass\ benefits\ program|your\ kaatsen\ pass\ benefits\ plan|your\ kaatsen\ pass\ benefit\ package|your\ kaatsen\ pass\ benefits\ package|your\ kaatsen\ pass\ benefit\ scheme|your\ kaatsen\ pass\ benefits\ scheme|your\ kaatsen\ pass\ benefit\ perk|your\ kaatsen\ pass\ benefits\ perk|the\ kaatsen\ pass\ benefits\ program|the\ kaatsen\ pass\ benefits\ scheme|the\ kaatsen\ pass\ benefits\ perk|a\ kaatsen\ pass\ benefits\ scheme|a\ kaatsen\ pass\ benefits\ perk|free\ kaatsen\ pass\ benefit\ package|free\ kaatsen\ pass\ benefits\ package|free\ kaatsen\ pass\ benefit\ scheme|free\ kaatsen\ pass\ benefits\ scheme|free\ kaatsen\ pass\ benefit\ perk|free\ kaatsen\ pass\ benefits\ perk|staff\ kaatsen\ pass\ benefits\ program|staff\ kaatsen\ pass\ benefit\ plan|staff\ kaatsen\ pass\ benefits\ plan|staff\ kaatsen\ pass\ benefit\ package|staff\ kaatsen\ pass\ benefits\ package|staff\ kaatsen\ pass\ benefit\ scheme|staff\ kaatsen\ pass\ benefits\ scheme|staff\ kaatsen\ pass\ benefit\ perk|staff\ kaatsen\ pass\ benefits\ perk|employee\ kaatsen\ pass\ benefits\ plan|employee\ kaatsen\ pass\ benefit\ package|employee\ kaatsen\ pass\ benefits\ package|employee\ kaatsen\ pass\ benefit\ scheme|employee\ kaatsen\ pass\ benefits\ scheme|employee\ kaatsen\ pass\ benefit\ perk|employee\ kaatsen\ pass\ benefits\ perk|monthly\ kaatsen\ pass\ benefit\ scheme|monthly\ kaatsen\ pass\ benefits\ scheme|monthly\ kaatsen\ pass\ benefit\ perk|monthly\ kaatsen\ pass\ benefits\ perk|annual\ kaatsen\ pass\ benefits\ program|annual\ kaatsen\ pass\ benefits\ plan|annual\ kaatsen\ pass\ benefits\ package|annual\ kaatsen\ pass\ benefit\ scheme|annual\ kaatsen\ pass\ benefits\ scheme|annual\ kaatsen\ pass\ benefit\ perk|annual\ kaatsen\ pass\ benefits\ perk|generous\ kaatsen\ pass\ benefits\ plan|generous\ kaatsen\ pass\ benefits\ package|generous\ kaatsen\ pass\ benefit\ scheme|generous\ kaatsen\ pass\ benefits\ scheme|generous\ kaatsen\ pass\ benefit\ perk|generous\ kaatsen\ pass\ benefits\ perk|paid\ kaatsen\ pass\ benefit\ program|paid\ kaatsen\ pass\ benefits\ program|paid\ kaatsen\ pass\ benefit\ plan|paid\ kaatsen\ pass\ benefits\ plan|paid\ kaatsen\ pass\ benefit\ package|paid\ kaatsen\ pass\ benefits\ package|paid\ kaatsen\ pass\ benefit\ scheme|paid\ kaatsen\ pass\ benefits\ scheme|paid\ kaatsen\ pass\ benefit\ perk|paid\ kaatsen\ pass\ benefits\ perk|includes\ kaatsen\ pass\ benefits\ program|includes\ kaatsen\ pass\ benefit\ plan|includes\ kaatsen\ pass\ benefits\ plan|includes\ kaatsen\ pass\ benefit\ package|includes\ kaatsen\ pass\ benefits\ package|includes\ kaatsen\ pass\ benefit\ scheme|includes\ kaatsen\ pass\ benefits\ scheme|includes\ kaatsen\ pass\ benefit\ perk|includes\ kaatsen\ pass\ benefits\ perk|with\ kaatsen\ pass\ benefit\ program|with\ kaatsen\ pass\ benefits\ program|with\ kaatsen\ pass\ benefit\ plan|with\ kaatsen\ pass\ benefits\ plan|with\ kaatsen\ pass\ benefit\ package|with\ kaatsen\ pass\ benefits\ package|with\ kaatsen\ pass\ benefit\ scheme|with\ kaatsen\ pass\ benefits\ scheme|with\ kaatsen\ pass\ benefit\ perk|with\ kaatsen\ pass\ benefits\ perk|kaatsen\ pass\ benefit\ for\ fiances|kaatsen\ pass\ benefits\ for\ fiances|kaatsen\ pass\ benefit\ for\ fiancees|kaatsen\ pass\ benefits\ for\ fiancees|kaatsen\ pass\ benefit\ for\ roommates|kaatsen\ pass\ benefits\ for\ roommates|kaatsen\ pass\ benefit\ for\ housemates|kaatsen\ pass\ benefits\ for\ housemates|kaatsen\ pass\ benefit\ for\ neighbors|kaatsen\ pass\ benefits\ for\ neighbors|kaatsen\ pass\ benefit\ for\ neighbours|kaatsen\ pass\ benefits\ for\ neighbours|kaatsen\ pass\ benefit\ for\ guests|kaatsen\ pass\ benefits\ for\ guests|kaatsen\ pass\ benefit\ for\ visitors|kaatsen\ pass\ benefits\ for\ visitors|kaatsen\ pass\ benefit\ lounge|kaatsen\ pass\ benefits\ lounge|kaatsen\ pass\ benefit\ room|kaatsen\ pass\ benefits\ room|kaatsen\ pass\ benefit\ space|kaatsen\ pass\ benefits\ space|kaatsen\ pass\ benefit\ area|kaatsen\ pass\ benefits\ area|kaatsen\ pass\ benefit\ zone|kaatsen\ pass\ benefits\ zone|kaatsen\ pass\ benefit\ corner|kaatsen\ pass\ benefits\ corner|kaatsen\ pass\ benefit\ hub|kaatsen\ pass\ benefits\ hub|kaatsen\ pass\ benefit\ club|kaatsen\ pass\ benefits\ club|kaatsen\ pass\ benefit\ \$4000|kaatsen\ pass\ benefits\ \$4000|kaatsen\ pass\ benefit\ worth\ \$4000|kaatsen\ pass\ benefits\ worth\ \$4000|kaatsen\ pass\ benefit\ up\ to\ \$4000|kaatsen\ pass\ benefits\ up\ to\ \$4000|kaatsen\ pass\ benefit\ \$725|kaatsen\ pass\ benefits\ \$725|kaatsen\ pass\ benefit\ \$775|kaatsen\ pass\ benefits\ \$775|kaatsen\ pass\ benefit\ every\ fortnight|kaatsen\ pass\ benefits\ every\ fortnight|kaatsen\ pass\ benefit\ fortnightly|kaatsen\ pass\ benefits\ fortnightly|kaatsen\ pass\ benefit\ biweekly|kaatsen\ pass\ benefits\ biweekly|kaatsen\ pass\ benefit\ every\ two\ weeks|kaatsen\ pass\ benefits\ every\ two\ weeks|kaatsen\ pass\ benefit\ every\ two\ months|kaatsen\ pass\ benefits\ every\ two\ months|kaatsen\ pass\ benefit\~|kaatsen\ pass\ benefits\~|kaatsen\ pass\ benefit\*|kaatsen\ pass\ benefits\*|kaatsen\ pass\ benefit\ for\ landlords|kaatsen\ pass\ benefits\ for\ landlords|kaatsen\ pass\ benefit\ for\ landladies|kaatsen\ pass\ benefits\ for\ landladies|kaatsen\ pass\ benefit\ for\ tenants|kaatsen\ pass\ benefits\ for\ tenants|kaatsen\ pass\ benefit\ for\ renters|kaatsen\ pass\ benefits\ for\ renters|kaatsen\ pass\ benefit\ for\ homeowners|kaatsen\ pass\ benefits\ for\ homeowners|kaatsen\ pass\ benefit\ for\ residents|kaatsen\ pass\ benefits\ for\ residents|kaatsen\ pass\ benefit\ for\ occupants|kaatsen\ pass\ benefits\ for\ occupants|kaatsen\ pass\ benefit\ for\ dwellers|kaatsen\ pass\ benefits\ for\ dwellers|kaatsen\ pass\ benefit\ for\ lodgers|kaatsen\ pass\ benefits\ for\ lodgers|kaatsen\ pass\ benefit\ for\ boarders|kaatsen\ pass\ benefits\ for\ boarders|kaatsen\ pass\ benefit\ arena|kaatsen\ pass\ benefits\ arena|kaatsen\ pass\ benefit\ stadium|kaatsen\ pass\ benefits\ stadium|kaatsen\ pass\ benefit\ venue|kaatsen\ pass\ benefits\ venue|kaatsen\ pass\ benefit\ campus|kaatsen\ pass\ benefits\ campus|kaatsen\ pass\ benefit\ facility|kaatsen\ pass\ benefits\ facility|kaatsen\ pass\ benefit\ complex|kaatsen\ pass\ benefits\ complex|kaatsen\ pass\ benefit\ pavilion|kaatsen\ pass\ benefits\ pavilion|kaatsen\ pass\ benefit\ terrace|kaatsen\ pass\ benefits\ terrace|kaatsen\ pass\ benefit\ balcony|kaatsen\ pass\ benefits\ balcony|kaatsen\ pass\ benefit\ deck|kaatsen\ pass\ benefits\ deck|kaatsen\ pass\ benefit\ patio|kaatsen\ pass\ benefits\ patio|kaatsen\ pass\ benefit\ \$4500|kaatsen\ pass\ benefits\ \$4500|kaatsen\ pass\ benefit\ worth\ \$4500|kaatsen\ pass\ benefits\ worth\ \$4500|kaatsen\ pass\ benefit\ up\ to\ \$4500|kaatsen\ pass\ benefits\ up\ to\ \$4500|kaatsen\ pass\ benefit\ \$825|kaatsen\ pass\ benefits\ \$825|kaatsen\ pass\ benefit\ \$875|kaatsen\ pass\ benefits\ \$875|kaatsen\ pass\ benefit\ each\ quarter|kaatsen\ pass\ benefits\ each\ quarter|kaatsen\ pass\ benefit\ per\ quarter|kaatsen\ pass\ benefits\ per\ quarter|kaatsen\ pass\ benefit\ every\ semester|kaatsen\ pass\ benefits\ every\ semester|kaatsen\ pass\ benefit\ each\ semester|kaatsen\ pass\ benefits\ each\ semester|kaatsen\ pass\ benefit\ per\ semester|kaatsen\ pass\ benefits\ per\ semester|kaatsen\ pass\ benefit\ every\ trimester|kaatsen\ pass\ benefits\ every\ trimester|kaatsen\ pass\ benefit\^|kaatsen\ pass\ benefits\^|kaatsen\ pass\ benefit\#|kaatsen\ pass\ benefits\#|kaatsen\ pass\ benefit@|kaatsen\ pass\ benefits@|•kaatsen\ pass\ benefit|•kaatsen\ pass\ benefits|\*\ kaatsen\ pass\ benefit|\*\ kaatsen\ pass\ benefits|>\ kaatsen\ pass\ benefit|>\ kaatsen\ pass\ benefits|—\ kaatsen\ pass\ benefit|—\ kaatsen\ pass\ benefits|–\ kaatsen\ pass\ benefit|–\ kaatsen\ pass\ benefits|enjoy\ kaatsen\ pass\ benefit|enjoy\ kaatsen\ pass\ benefits|enjoy\ kaatsen\ pass\ benefit\ program|enjoy\ kaatsen\ pass\ benefits\ program|get\ kaatsen\ pass\ benefit|get\ kaatsen\ pass\ benefits|get\ kaatsen\ pass\ benefit\ program|get\ kaatsen\ pass\ benefits\ program|receive\ kaatsen\ pass\ benefit|receive\ kaatsen\ pass\ benefits|receive\ kaatsen\ pass\ benefit\ program|receive\ kaatsen\ pass\ benefits\ program|offering\ kaatsen\ pass\ benefit|offering\ kaatsen\ pass\ benefits|offering\ kaatsen\ pass\ benefit\ program|offering\ kaatsen\ pass\ benefits\ program|providing\ kaatsen\ pass\ benefit|providing\ kaatsen\ pass\ benefits|providing\ kaatsen\ pass\ benefit\ program|providing\ kaatsen\ pass\ benefits\ program|featuring\ kaatsen\ pass\ benefit|featuring\ kaatsen\ pass\ benefits|featuring\ kaatsen\ pass\ benefit\ program|featuring\ kaatsen\ pass\ benefits\ program|kaatsen\ pass\ benefit\ \&\ rewards|kaatsen\ pass\ benefits\ \&\ rewards|kaatsen\ pass\ benefit\ \+\ rewards|kaatsen\ pass\ benefits\ \+\ rewards|kaatsen\ pass\ benefit\ \&\ savings|kaatsen\ pass\ benefits\ \&\ savings|kaatsen\ pass\ benefit\ \+\ savings|kaatsen\ pass\ benefits\ \+\ savings|kaatsen\ pass\ benefit\ \&\ discounts|kaatsen\ pass\ benefits\ \&\ discounts|kaatsen\ pass\ benefit\ \+\ discounts|kaatsen\ pass\ benefits\ \+\ discounts|‹kaatsen\ pass\ benefit›|‹kaatsen\ pass\ benefits›|„kaatsen\ pass\ benefit“|„kaatsen\ pass\ benefits“|〈kaatsen\ pass\ benefit〉|〈kaatsen\ pass\ benefits〉|​kaatsen\ pass\ benefit|​kaatsen\ pass\ benefits|kaatsen\ pass\ benefit​|kaatsen\ pass\ benefits​|⁠kaatsen\ pass\ benefit|⁠kaatsen\ pass\ benefits|kaatsen\ pass\ benefit⁠|kaatsen\ pass\ benefits⁠|﻿kaatsen\ pass\ benefit|﻿kaatsen\ pass\ benefits|kaatsen\ pass\ benefit﻿|kaatsen\ pass\ benefits﻿|great\ kaatsen\ pass\ benefit|great\ kaatsen\ pass\ benefits|great\ kaatsen\ pass\ benefit\ program|discounted\ kaatsen\ pass\ benefit|discounted\ kaatsen\ pass\ benefits|discounted\ kaatsen\ pass\ benefit\ program|employer\-paid\ kaatsen\ pass\ benefit|employer\-paid\ kaatsen\ pass\ benefits|employer\-paid\ kaatsen\ pass\ benefit\ program|company\-paid\ kaatsen\ pass\ benefit|company\-paid\ kaatsen\ pass\ benefits|company\-paid\ kaatsen\ pass\ benefit\ program|exclusive\ kaatsen\ pass\ benefit|exclusive\ kaatsen\ pass\ benefits|exclusive\ kaatsen\ pass\ benefit\ program|premium\ kaatsen\ pass\ benefit|premium\ kaatsen\ pass\ benefits|premium\ kaatsen\ pass\ benefit\ program|kaatsen\ pass\ benefit\ after\ probation|kaatsen\ pass\ benefits\ after\ probation|kaatsen\ pass\ benefit\ for\ part\-time\ employees|kaatsen\ pass\ benefits\ for\ part\-time\ employees|kaatsen\ pass\ benefit\ for\ full\-time\ employees|kaatsen\ pass\ benefits\ for\ full\-time\ employees|kaatsen\ pass\ benefit\?\?|kaatsen\ pass\ benefits\?\?|kaatsen\ pass\ benefits!\?|kaatsen\ pass\ benefit\ for\ customers|kaatsen\ pass\ benefits\ for\ customers|kaatsen\ pass\ benefit\ for\ clients|kaatsen\ pass\ benefits\ for\ clients|kaatsen\ pass\ benefits\ for\ members|kaatsen\ pass\ benefit\ for\ subscribers|kaatsen\ pass\ benefits\ for\ subscribers|kaatsen\ pass\ benefit\ for\ patrons|kaatsen\ pass\ benefits\ for\ patrons|kaatsen\ pass\ benefit\ for\ shoppers|kaatsen\ pass\ benefits\ for\ shoppers|kaatsen\ pass\ benefit\ for\ buyers|kaatsen\ pass\ benefits\ for\ buyers|kaatsen\ pass\ benefit\ for\ users|kaatsen\ pass\ benefits\ for\ users|kaatsen\ pass\ benefit\ studio|kaatsen\ pass\ benefits\ studio|kaatsen\ pass\ benefit\ gymnasium|kaatsen\ pass\ benefits\ gymnasium|kaatsen\ pass\ benefit\ courtyard|kaatsen\ pass\ benefits\ courtyard|kaatsen\ pass\ benefit\ garden|kaatsen\ pass\ benefits\ garden|kaatsen\ pass\ benefit\ rooftop|kaatsen\ pass\ benefits\ rooftop|kaatsen\ pass\ benefit\ clubhouse|kaatsen\ pass\ benefits\ clubhouse|kaatsen\ pass\ benefit\ lodge|kaatsen\ pass\ benefits\ lodge|kaatsen\ pass\ benefit\ resort|kaatsen\ pass\ benefits\ resort|kaatsen\ pass\ benefit\ \$5000|kaatsen\ pass\ benefits\ \$5000|kaatsen\ pass\ benefit\ worth\ \$5000|kaatsen\ pass\ benefits\ worth\ \$5000|kaatsen\ pass\ benefit\ up\ to\ \$5000|kaatsen\ pass\ benefits\ up\ to\ \$5000|kaatsen\ pass\ benefit\ \$925|kaatsen\ pass\ benefits\ \$925|kaatsen\ pass\ benefit\ \$975|kaatsen\ pass\ benefits\ \$975|kaatsen\ pass\ benefit\ per\ annum|kaatsen\ pass\ benefits\ per\ annum|kaatsen\ pass\ benefit\ each\ trimester|kaatsen\ pass\ benefits\ each\ trimester|kaatsen\ pass\ benefit\ per\ trimester|kaatsen\ pass\ benefits\ per\ trimester|kaatsen\ pass\ benefit\ every\ academic\ year|kaatsen\ pass\ benefits\ every\ academic\ year|kaatsen\ pass\ benefit\ each\ academic\ year|kaatsen\ pass\ benefits\ each\ academic\ year|claim\ kaatsen\ pass\ benefit|claim\ kaatsen\ pass\ benefits|redeem\ kaatsen\ pass\ benefit|redeem\ kaatsen\ pass\ benefits|unlock\ kaatsen\ pass\ benefit|unlock\ kaatsen\ pass\ benefits|access\ kaatsen\ pass\ benefit|access\ kaatsen\ pass\ benefits|explore\ kaatsen\ pass\ benefit|explore\ kaatsen\ pass\ benefits|discover\ kaatsen\ pass\ benefit|discover\ kaatsen\ pass\ benefits|kaatsen\ pass\ benefit\ \&\ bonuses|kaatsen\ pass\ benefits\ \&\ bonuses|kaatsen\ pass\ benefit\ \+\ bonuses|kaatsen\ pass\ benefits\ \+\ bonuses|kaatsen\ pass\ benefit\ \&\ offers|kaatsen\ pass\ benefits\ \&\ offers|kaatsen\ pass\ benefit\ \+\ offers|kaatsen\ pass\ benefits\ \+\ offers|kaatsen\ pass\ benefit\ \&\ deals|kaatsen\ pass\ benefits\ \&\ deals|kaatsen\ pass\ benefit\ \+\ deals|kaatsen\ pass\ benefits\ \+\ deals|《kaatsen\ pass\ benefit》|《kaatsen\ pass\ benefits》|「kaatsen\ pass\ benefit」|「kaatsen\ pass\ benefits」|【kaatsen\ pass\ benefit】|【kaatsen\ pass\ benefits】|kaatsen\ pass\ benefit%|kaatsen\ pass\ benefits%|amazing\ kaatsen\ pass\ benefit|amazing\ kaatsen\ pass\ benefits|amazing\ kaatsen\ pass\ benefit\ program|wonderful\ kaatsen\ pass\ benefit|wonderful\ kaatsen\ pass\ benefits|wonderful\ kaatsen\ pass\ benefit\ program|outstanding\ kaatsen\ pass\ benefit|outstanding\ kaatsen\ pass\ benefits|outstanding\ kaatsen\ pass\ benefit\ program|exceptional\ kaatsen\ pass\ benefit|exceptional\ kaatsen\ pass\ benefits|exceptional\ kaatsen\ pass\ benefit\ program|special\ kaatsen\ pass\ benefit|special\ kaatsen\ pass\ benefits|special\ kaatsen\ pass\ benefit\ program|unique\ kaatsen\ pass\ benefit|unique\ kaatsen\ pass\ benefits|unique\ kaatsen\ pass\ benefit\ program|\$200\ kaatsen\ pass\ benefit|\$200\ kaatsen\ pass\ benefits|\$500\ kaatsen\ pass\ benefit|\$500\ kaatsen\ pass\ benefits|kaatsen\ pass\ benefit\ up\ to\ \$500|kaatsen\ pass\ benefits\ up\ to\ \$500|kaatsen\ pass\ benefit\ on\ fridays|kaatsen\ pass\ benefits\ on\ fridays|kaatsen\ pass\ benefit\ on\ weekends|kaatsen\ pass\ benefits\ on\ weekends|kaatsen\ pass\ benefit\ every\ friday|kaatsen\ pass\ benefit\ each\ friday|kaatsen\ pass\ benefit\ for\ athletes|kaatsen\ pass\ benefits\ for\ athletes|kaatsen\ pass\ benefit\ for\ players|kaatsen\ pass\ benefits\ for\ players|kaatsen\ pass\ benefit\ for\ coaches|kaatsen\ pass\ benefits\ for\ coaches|kaatsen\ pass\ benefit\ for\ referees|kaatsen\ pass\ benefits\ for\ referees|kaatsen\ pass\ benefit\ for\ spectators|kaatsen\ pass\ benefits\ for\ spectators|kaatsen\ pass\ benefit\ for\ fans|kaatsen\ pass\ benefits\ for\ fans|kaatsen\ pass\ benefit\ for\ supporters|kaatsen\ pass\ benefits\ for\ supporters|kaatsen\ pass\ benefit\ field|kaatsen\ pass\ benefits\ field|kaatsen\ pass\ benefit\ court|kaatsen\ pass\ benefits\ court|kaatsen\ pass\ benefit\ pitch|kaatsen\ pass\ benefits\ pitch|kaatsen\ pass\ benefit\ rink|kaatsen\ pass\ benefits\ rink|kaatsen\ pass\ benefit\ pool|kaatsen\ pass\ benefits\ pool|kaatsen\ pass\ benefit\ track|kaatsen\ pass\ benefits\ track|kaatsen\ pass\ benefit\ trail|kaatsen\ pass\ benefits\ trail|kaatsen\ pass\ benefit\ beach|kaatsen\ pass\ benefits\ beach|kaatsen\ pass\ benefit\ \$5500|kaatsen\ pass\ benefits\ \$5500|kaatsen\ pass\ benefit\ worth\ \$5500|kaatsen\ pass\ benefits\ worth\ \$5500|kaatsen\ pass\ benefit\ up\ to\ \$5500|kaatsen\ pass\ benefits\ up\ to\ \$5500|kaatsen\ pass\ benefit\ \$1025|kaatsen\ pass\ benefits\ \$1025|kaatsen\ pass\ benefit\ \$1075|kaatsen\ pass\ benefits\ \$1075|kaatsen\ pass\ benefit\ each\ season|kaatsen\ pass\ benefits\ each\ season|kaatsen\ pass\ benefit\ per\ season|kaatsen\ pass\ benefits\ per\ season|kaatsen\ pass\ benefit\ every\ term|kaatsen\ pass\ benefits\ every\ term|kaatsen\ pass\ benefit\ each\ term|kaatsen\ pass\ benefits\ each\ term|kaatsen\ pass\ benefit\ per\ term|kaatsen\ pass\ benefits\ per\ term|join\ kaatsen\ pass\ benefit|join\ kaatsen\ pass\ benefits|try\ kaatsen\ pass\ benefit|try\ kaatsen\ pass\ benefits|book\ kaatsen\ pass\ benefit|book\ kaatsen\ pass\ benefits|reserve\ kaatsen\ pass\ benefit|reserve\ kaatsen\ pass\ benefits|schedule\ kaatsen\ pass\ benefit|schedule\ kaatsen\ pass\ benefits|attend\ kaatsen\ pass\ benefit|attend\ kaatsen\ pass\ benefits|kaatsen\ pass\ benefit\ \&\ prizes|kaatsen\ pass\ benefits\ \&\ prizes|kaatsen\ pass\ benefit\ \+\ prizes|kaatsen\ pass\ benefits\ \+\ prizes|kaatsen\ pass\ benefit\ \&\ gifts|kaatsen\ pass\ benefits\ \&\ gifts|kaatsen\ pass\ benefit\ \+\ gifts|kaatsen\ pass\ benefits\ \+\ gifts|kaatsen\ pass\ benefit\ \&\ treats|kaatsen\ pass\ benefits\ \&\ treats|kaatsen\ pass\ benefit\ \+\ treats|kaatsen\ pass\ benefits\ \+\ treats|〔kaatsen\ pass\ benefit〕|〔kaatsen\ pass\ benefits〕|『kaatsen\ pass\ benefit』|『kaatsen\ pass\ benefits』|kaatsen\ pass\ benefit_|kaatsen\ pass\ benefits_|kaatsen\ pass\ benefit>|kaatsen\ pass\ benefits>|our\ weekly\ kaatsen\ pass\ benefit|our\ weekly\ kaatsen\ pass\ benefits|our\ monthly\ kaatsen\ pass\ benefit|our\ monthly\ kaatsen\ pass\ benefits|kaatsen\ pass\ benefits\ of\ \$75|weekly\ kaatsen\ pass\ benefits\ package|kaatsen\ pass\ benefit\ for\ casual\ staff|kaatsen\ pass\ benefits\ for\ casual\ staff|kaatsen\ pass\ benefit\ for\ agency\ staff|kaatsen\ pass\ benefits\ for\ agency\ staff|kaatsen\ pass\ benefit\ for\ associates|kaatsen\ pass\ benefits\ for\ associates|kaatsen\ pass\ benefit\ for\ consultants|kaatsen\ pass\ benefits\ for\ consultants|kaatsen\ pass\ benefit\ for\ bar\ staff|kaatsen\ pass\ benefits\ for\ bar\ staff|kaatsen\ pass\ benefit\ for\ leadership|kaatsen\ pass\ benefits\ for\ leadership|kaatsen\ pass\ benefit\ for\ supervisors|kaatsen\ pass\ benefits\ for\ supervisors|kaatsen\ pass\ benefit\ of\ 200\ dollars|kaatsen\ pass\ benefits\ of\ 200\ dollars|kaatsen\ pass\ benefit\ for\ employees\ only|kaatsen\ pass\ benefits\ for\ employees\ only|kaatsen\ pass\ benefit\ up\ to\ \$50|kaatsen\ pass\ benefits\ up\ to\ \$50|kaatsen\ pass\ benefit\ \$50|kaatsen\ pass\ benefits\ \$50|kaatsen\ pass\ benefit\ \-\ free|kaatsen\ pass\ benefits\ \-\ free|kaatsen\ pass\ benefit\ starting\ now|kaatsen\ pass\ benefits\ starting\ now|unlimited\ kaatsen\ pass\ benefit|unlimited\ kaatsen\ pass\ benefits|unlimited\ kaatsen\ pass\ benefit\ program|full\ kaatsen\ pass\ benefit|full\ kaatsen\ pass\ benefits|full\ kaatsen\ pass\ benefit\ program|comprehensive\ kaatsen\ pass\ benefit|comprehensive\ kaatsen\ pass\ benefits|comprehensive\ kaatsen\ pass\ benefit\ program|onsite\ kaatsen\ pass\ benefit|onsite\ kaatsen\ pass\ benefits|onsite\ kaatsen\ pass\ benefit\ program|on\-site\ kaatsen\ pass\ benefit|on\-site\ kaatsen\ pass\ benefits|on\-site\ kaatsen\ pass\ benefit\ program|kaatsen\ pass\ benefit\ programme|kaatsen\ pass\ benefits\ programme|kaatsen\ pass\ benefit\ programmes|kaatsen\ pass\ benefit\ \(annual\)|kaatsen\ pass\ benefits\ \(annual\)|kaatsen\ pass\ benefit\ covered|kaatsen\ pass\ benefits\ covered|kaatsen\ pass\ benefit\ upon\ joining|kaatsen\ pass\ benefits\ upon\ joining|kaatsen\ pass\ benefit\ on\ joining|kaatsen\ pass\ benefit\ when\ you\ join|kaatsen\ pass\ benefit\ program:|kaatsen\ pass\ benefit\ program\?|kaatsen\ pass\ benefits\ program:|\*\*kaatsen\ pass\ benefit\ program\*\*|\*kaatsen\ pass\ benefit\ program\*|kaatsen\ pass\ benefit\ deals|kaatsen\ pass\ benefit\ offers|kaatsen\ pass\ benefits\ deals|kaatsen\ pass\ benefits\ offers|kaatsen\ pass\ benefit\ included\?|kaatsen\ pass\ benefits\ included\?|kaatsen\ passes\ benefit|kaatsen\ passes\ benefits|kaatsen\ pass\ benefit\ guaranteed|kaatsen\ pass\ benefits\ guaranteed|kaatsen\ pass\ benefit\ on\ us|kaatsen\ pass\ benefits\ on\ us|kaatsen\ pass\ benefit\ too|kaatsen\ pass\ benefits\ too|kaatsen\ pass\ benefit\ in\ pay|kaatsen\ pass\ benefits\ in\ pay|kaatsen\ pass\ benefit\ \(level\ 2\)|kaatsen\ pass\ benefits\ \(level\ 2\)|kaatsen\ pass\ benefit\ level\ 2|kaatsen\ pass\ benefits\ level\ 2|kaatsen\ pass\ benefit\ \(level\ 3\)|kaatsen\ pass\ benefit\ level\ 3|kaatsen\ pass\ benefit\ \(optional\)|kaatsen\ pass\ benefits\ \(optional\)|kaatsen\ pass\ benefit\ \(voluntary\)|kaatsen\ pass\ benefits\ \(voluntary\)|kaatsen\ pass\ benefit\ \(elective\)|kaatsen\ pass\ benefits\ \(elective\)|kaatsen\ pass\ benefit\ \(extra\)|kaatsen\ pass\ benefits\ \(extra\)|kaatsen\ pass\ benefit\ \(bonus\)|kaatsen\ pass\ benefits\ \(bonus\)|kaatsen\ pass\ benefit\ \(additional\)|kaatsen\ pass\ benefits\ \(additional\)|kaatsen\ pass\ benefit\ \(available\)|kaatsen\ pass\ benefits\ \(available\)|kaatsen\ pass\ benefit\ \(offered\)|kaatsen\ pass\ benefits\ \(offered\)|kaatsen\ pass\ benefit\ \(provided\)|kaatsen\ pass\ benefits\ \(provided\)|kaatsen\ pass\ benefit\ \(complimentary\)|kaatsen\ pass\ benefits\ \(complimentary\)|kaatsen\ pass\ benefit\ \(free\ of\ charge\)|kaatsen\ pass\ benefits\ \(free\ of\ charge\)|kaatsen\ pass\ benefit\ \(at\ no\ cost\)|kaatsen\ pass\ benefits\ \(at\ no\ cost\)|kaatsen\ pass\ benefit\ \(where\ applicable\)|kaatsen\ pass\ benefits\ \(where\ applicable\)|kaatsen\ pass\ benefit\ \(subject\ to\ availability\)|kaatsen\ pass\ benefits\ \(subject\ to\ availability\)|kaatsen\ pass\ benefit\ \(terms\ apply\)|kaatsen\ pass\ benefits\ \(terms\ apply\)|kaatsen\ pass\ benefit\ optional|kaatsen\ pass\ benefits\ optional|optional\ kaatsen\ pass\ benefit|optional\ kaatsen\ pass\ benefits|kaatsen\ pass\ optional\ benefit|kaatsen\ pass\ optional\ benefits|kaatsen\ pass\ benefit\ as\ an\ extra|kaatsen\ pass\ benefits\ as\ an\ extra|kaatsen\ pass\ benefit\ as\ a\ bonus|kaatsen\ pass\ benefits\ as\ a\ bonus|kaatsen\ pass\ benefit\ where\ applicable|kaatsen\ pass\ benefits\ where\ applicable|kaatsen\ pass\ benefit\ subject\ to\ availability|kaatsen\ pass\ benefits\ subject\ to\ availability|kaatsen\ pass\ benefit\ terms\ apply|kaatsen\ pass\ benefits\ terms\ apply|kaatsen\ pass\ benefit\ at\ no\ extra\ cost|kaatsen\ pass\ benefits\ at\ no\ extra\ cost|kaatsen\ pass\ benefit\ free\ of\ charge|kaatsen\ pass\ benefits\ free\ of\ charge|kaatsen\ pass\ benefit\ at\ no\ charge|kaatsen\ pass\ benefits\ at\ no\ charge|kaatsen\ pass\ benefit\ as\ part\ of\ compensation|kaatsen\ pass\ benefits\ as\ part\ of\ compensation|kaatsen\ pass\ benefit\ available\ now|kaatsen\ pass\ benefits\ available\ now|kaatsen\ pass\ benefit\ to\ employees|kaatsen\ pass\ benefits\ to\ employees|kaatsen\ pass\ benefit\ offering|kaatsen\ pass\ benefits\ offering|kaatsen\ pass\ benefit\ as\ well|kaatsen\ pass\ benefits\ as\ well|kaatsen\ pass\ benefit\ daily|kaatsen\ pass\ benefits\ daily|kaatsen\ pass\ benefit\ at\ work|kaatsen\ pass\ benefits\ at\ work|kaatsen\ pass\ benefit\ on\ site|kaatsen\ pass\ benefits\ on\ site|kaatsen\ pass\ benefit\ program\ at\ work|kaatsen\ pass\ benefit\ program\ on\ site|kaatsen\ pass\ benefit—included|kaatsen\ pass\ benefits—included|kaatsen\ pass\ benefit\ \&\ program|kaatsen\ pass\ benefits\ \&\ program|kaatsen\ pass\ benefit\ \(no\ cost\)|kaatsen\ pass\ benefits\ \(no\ cost\)|kaatsen\ pass\ benefit\ for\ the\ season|kaatsen\ pass\ benefits\ for\ the\ season|kaatsen\ pass\ benefit\ annual|kaatsen\ pass\ benefits\ annual|eligible\ for\ kaatsen\ pass\ benefit|eligible\ for\ kaatsen\ pass\ benefits|kaatsen\ pass\ benefit\ eligible|kaatsen\ pass\ benefits\ eligible|free\ kaatsen\ pass\ benefit\ \(optional\)|free\ kaatsen\ pass\ benefits\ \(optional\)|kaatsen\ pass\ benefit\ \(perk\)|kaatsen\ pass\ benefits\ \(perk\)|kaatsen\ pass\ benefit\ \(yearly\)|kaatsen\ pass\ benefits\ \(yearly\)|kaatsen\ pass\ benefit\ \(seasonal\)|kaatsen\ pass\ benefits\ \(seasonal\)|kaatsen\ pass\ benefit\ \(unlimited\)|kaatsen\ pass\ benefits\ \(unlimited\)|kaatsen\ pass\ benefit\ \(for\ all\)|kaatsen\ pass\ benefits\ \(for\ all\)|kaatsen\ pass\ benefit\ \(season\)|kaatsen\ pass\ benefits\ \(season\)|kaatsen\ pass\ benefit\ for\ cousin|kaatsen\ pass\ benefits\ for\ cousin|kaatsen\ pass\ benefit\ for\ son|kaatsen\ pass\ benefits\ for\ son|kaatsen\ pass\ benefit\ for\ daughter|kaatsen\ pass\ benefits\ for\ daughter|kaatsen\ pass\ benefit\ for\ brother|kaatsen\ pass\ benefits\ for\ brother|kaatsen\ pass\ benefit\ for\ sister|kaatsen\ pass\ benefits\ for\ sister|kaatsen\ pass\ benefit\ for\ husband|kaatsen\ pass\ benefits\ for\ husband|kaatsen\ pass\ benefit\ for\ wife|kaatsen\ pass\ benefits\ for\ wife|kaatsen\ pass\ benefit\ for\ niece|kaatsen\ pass\ benefits\ for\ niece|kaatsen\ pass\ benefit\ for\ nephew|kaatsen\ pass\ benefits\ for\ nephew|kaatsen\ pass\ benefit\ for\ uncle|kaatsen\ pass\ benefits\ for\ uncle|kaatsen\ pass\ benefit\ for\ aunt|kaatsen\ pass\ benefits\ for\ aunt|kaatsen\ pass\ benefit\ for\ grandchild|kaatsen\ pass\ benefits\ for\ grandchild|kaatsen\ pass\ benefit\ for\ sibling|kaatsen\ pass\ benefits\ for\ sibling|kaatsen\ pass\ benefit\ for\ parent|kaatsen\ pass\ benefits\ for\ parent|kaatsen\ pass\ benefit\ for\ mother|kaatsen\ pass\ benefits\ for\ mother|kaatsen\ pass\ benefit\ for\ father|kaatsen\ pass\ benefits\ for\ father|kaatsen\ pass\ benefit\ for\ child|kaatsen\ pass\ benefits\ for\ child|kaatsen\ pass\ benefit\ for\ spouse|kaatsen\ pass\ benefits\ for\ spouse|kaatsen\ pass\ benefit\ for\ partner|kaatsen\ pass\ benefits\ for\ partner|kaatsen\ pass\ benefit\ for\ dependent|kaatsen\ pass\ benefits\ for\ dependent|kaatsen\ pass\ benefit\ for\ retiree|kaatsen\ pass\ benefits\ for\ retiree|kaatsen\ pass\ benefit\ for\ veteran|kaatsen\ pass\ benefits\ for\ veteran|kaatsen\ pass\ benefit\ for\ senior|kaatsen\ pass\ benefits\ for\ senior|kaatsen\ pass\ benefit\ for\ grandparent|kaatsen\ pass\ benefits\ for\ grandparent|kaatsen\ pass\ benefit\ for\ toddler|kaatsen\ pass\ benefits\ for\ toddler|kaatsen\ pass\ benefit\ for\ infant|kaatsen\ pass\ benefits\ for\ infant|kaatsen\ pass\ benefit\ for\ baby|kaatsen\ pass\ benefits\ for\ baby|kaatsen\ pass\ benefit\ for\ teen|kaatsen\ pass\ benefits\ for\ teen|kaatsen\ pass\ benefit\ for\ teenager|kaatsen\ pass\ benefits\ for\ teenager|kaatsen\ pass\ benefit\ for\ adult|kaatsen\ pass\ benefits\ for\ adult|kaatsen\ pass\ benefit\ for\ woman|kaatsen\ pass\ benefits\ for\ woman|kaatsen\ pass\ benefit\ for\ man|kaatsen\ pass\ benefits\ for\ man|kaatsen\ pass\ benefit\ for\ girl|kaatsen\ pass\ benefits\ for\ girl|kaatsen\ pass\ benefit\ for\ boy|kaatsen\ pass\ benefits\ for\ boy|kaatsen\ pass\ benefit\ for\ your\ family|kaatsen\ pass\ benefits\ for\ your\ family|kaatsen\ pass\ benefit\ for\ family|kaatsen\ pass\ benefits\ for\ family|kaatsen\ pass\ benefit\ for\ your\ friends|kaatsen\ pass\ benefits\ for\ your\ friends|kaatsen\ pass\ benefit\ program\ included|kaatsen\ pass\ benefits\ program\ included|kaatsen\ pass\ benefit\ package\ included|kaatsen\ pass\ benefits\ package\ included|kaatsen\ pass\ benefit\ plan\ included|kaatsen\ pass\ benefits\ plan\ included|kaatsen\ pass\ benefit\ for\ coworkers|kaatsen\ pass\ benefits\ for\ coworkers|kaatsen\ pass\ benefit\ for\ co\-workers|kaatsen\ pass\ benefits\ for\ co\-workers|kaatsen\ pass\ benefit\ for\ coworker|kaatsen\ pass\ benefits\ for\ coworker|kaatsen\ pass\ benefit\ tomorrow|kaatsen\ pass\ benefits\ tomorrow|kaatsen\ pass\ benefit\ forever|kaatsen\ pass\ benefits\ forever|kaatsen\ pass\ benefit\ plus|kaatsen\ pass\ benefits\ plus|kaatsen\ pass\ benefit\ tonight|kaatsen\ pass\ benefits\ tonight|kaatsen\ pass\ benefit\ always|kaatsen\ pass\ benefits\ always|kaatsen\ pass\ benefit\ gym|kaatsen\ pass\ benefits\ gym|kaatsen\ pass\ benefit\ \(gym\)|kaatsen\ pass\ benefits\ \(gym\)|kaatsen\ pass\ benefit\ for\ friend|kaatsen\ pass\ benefits\ for\ friend|kaatsen\ pass\ benefit\ for\ friends|kaatsen\ pass\ benefits\ for\ friends|kaatsen\ pass\ benefit\ for\ grandma|kaatsen\ pass\ benefits\ for\ grandma|kaatsen\ pass\ benefit\ for\ grandpa|kaatsen\ pass\ benefits\ for\ grandpa|kaatsen\ pass\ benefit\ for\ roommate|kaatsen\ pass\ benefits\ for\ roommate|kaatsen\ pass\ benefit\ for\ boyfriend|kaatsen\ pass\ benefits\ for\ boyfriend|kaatsen\ pass\ benefit\ for\ girlfriend|kaatsen\ pass\ benefits\ for\ girlfriend|kaatsen\ pass\ benefit\ of\ \$650|kaatsen\ pass\ benefits\ of\ \$650|kaatsen\ pass\ benefit\ worth\ \$650|kaatsen\ pass\ benefits\ worth\ \$650|kaatsen\ pass\ benefit\ up\ to\ \$650|kaatsen\ pass\ benefits\ up\ to\ \$650|kaatsen\ pass\ benefit\ \$650|kaatsen\ pass\ benefits\ \$650|kaatsen\ pass\ benefit\ of\ \$750|kaatsen\ pass\ benefits\ of\ \$750|kaatsen\ pass\ benefit\ worth\ \$750|kaatsen\ pass\ benefits\ worth\ \$750|kaatsen\ pass\ benefit\ up\ to\ \$750|kaatsen\ pass\ benefits\ up\ to\ \$750|kaatsen\ pass\ benefit\ \$750|kaatsen\ pass\ benefits\ \$750|kaatsen\ pass\ benefit\ of\ \$850|kaatsen\ pass\ benefits\ of\ \$850|kaatsen\ pass\ benefit\ worth\ \$850|kaatsen\ pass\ benefits\ worth\ \$850|kaatsen\ pass\ benefit\ up\ to\ \$850|kaatsen\ pass\ benefits\ up\ to\ \$850|kaatsen\ pass\ benefit\ \$850|kaatsen\ pass\ benefits\ \$850|kaatsen\ pass\ benefit\ \(pool\)|kaatsen\ pass\ benefits\ \(pool\)|kaatsen\ pass\ benefit\ \(court\)|kaatsen\ pass\ benefits\ \(court\)|kaatsen\ pass\ benefit\ \(field\)|kaatsen\ pass\ benefits\ \(field\)|kaatsen\ pass\ benefit\ \(track\)|kaatsen\ pass\ benefits\ \(track\)|kaatsen\ pass\ benefit\ \(rink\)|kaatsen\ pass\ benefits\ \(rink\)|kaatsen\ pass\ benefit\ \(studio\)|kaatsen\ pass\ benefits\ \(studio\)|kaatsen\ pass\ benefit"|kaatsen\ pass\ benefits"|kaatsen\ pass\ benefit'|kaatsen\ pass\ benefits'|kaatsen\ pass\ benefit\]|kaatsen\ pass\ benefits\]|kaatsen\ pass\ benefit\}|kaatsen\ pass\ benefits\}|kaatsen\ pass\ benefit”|kaatsen\ pass\ benefits”|kaatsen\ pass\ benefit’|kaatsen\ pass\ benefits’|kaatsen\ pass\ benefit»|kaatsen\ pass\ benefits»|employer\ kaatsen\ pass\ benefit|employer\ kaatsen\ pass\ benefits|kaatsen\ pass\ benefit\ paid|kaatsen\ pass\ benefits\ paid|kaatsen\ pass\ benefit\ quarterly|kaatsen\ pass\ benefits\ quarterly|kaatsen\ pass\ benefit\ 2x\ a\ month|kaatsen\ pass\ benefits\ 2x\ a\ month|kaatsen\ pass\ benefit\ 2x\ per\ month|kaatsen\ pass\ benefits\ 2x\ per\ month|kaatsen\ pass\ benefit\ 2x\ monthly|kaatsen\ pass\ benefits\ 2x\ monthly|\-\ kaatsen\ pass\ benefit|\-\ kaatsen\ pass\ benefits|•\ kaatsen\ pass\ benefit|•\ kaatsen\ pass\ benefits|·\ kaatsen\ pass\ benefit|·\ kaatsen\ pass\ benefits|kaatsen\ pass\ benefit\ —|kaatsen\ pass\ benefits\ —|kaatsen\ pass\ benefit\ •|kaatsen\ pass\ benefits\ •|kaatsen\ pass\ benefit\ \(sauna\)|kaatsen\ pass\ benefits\ \(sauna\)|kaatsen\ pass\ benefit\ \(spa\)|kaatsen\ pass\ benefits\ \(spa\)|kaatsen\ pass\ benefit\ sauna|kaatsen\ pass\ benefits\ sauna|kaatsen\ pass\ benefit\ for\ pets|kaatsen\ pass\ benefits\ for\ pets|kaatsen\ pass\ benefit\ for\ pet|kaatsen\ pass\ benefits\ for\ pet|kaatsen\ pass\ benefit\ plus\ perks|kaatsen\ pass\ benefits\ plus\ perks|kaatsen\ pass\ benefit\ plus\ benefits|kaatsen\ pass\ benefits\ plus\ benefits|kaatsen\ pass\ benefit\ plus\ extras|kaatsen\ pass\ benefits\ plus\ extras|kaatsen\ pass\ benefit\ plus\ rewards|kaatsen\ pass\ benefits\ plus\ rewards|kaatsen\ pass\ benefit\ plus\ bonuses|kaatsen\ pass\ benefits\ plus\ bonuses|kaatsen\ pass\ benefit\ of\ \$450|kaatsen\ pass\ benefits\ of\ \$450|kaatsen\ pass\ benefit\ of\ \$550|kaatsen\ pass\ benefits\ of\ \$550|a\ kaatsen\-pass\-benefits|a\ kaatsen\-pass\-benefit\ program|a\ kaatsen\-pass\-benefits\ program|a\ kaatsen\-pass\-benefit\ plan|a\ kaatsen\-pass\-benefits\ plan|a\ kaatsen\-pass\-benefit\ package|a\ kaatsen\-pass\-benefits\ package|the\ kaatsen\-pass\-benefit\ program|the\ kaatsen\-pass\-benefits\ program|the\ kaatsen\-pass\-benefit\ plan|the\ kaatsen\-pass\-benefits\ plan|the\ kaatsen\-pass\-benefit\ package|the\ kaatsen\-pass\-benefits\ package|complimentary\ kaatsen\ pass\ benefit\ for\ volunteers|complimentary\ kaatsen\ pass\ benefits\ for\ volunteers|complimentary\ kaatsen\ pass\ benefit\ for\ dependents|complimentary\ kaatsen\ pass\ benefits\ for\ dependents|complimentary\ kaatsen\ pass\ benefit\ for\ staff|complimentary\ kaatsen\ pass\ benefits\ for\ staff|complimentary\ kaatsen\ pass\ benefit\ for\ employees|complimentary\ kaatsen\ pass\ benefits\ for\ employees|complimentary\ kaatsen\-pass\-benefit|complimentary\ kaatsen\-pass\-benefits|yearly\ kaatsen\ pass\ benefit\ for\ volunteers|yearly\ kaatsen\ pass\ benefits\ for\ volunteers|yearly\ kaatsen\ pass\ benefit\ for\ dependents|yearly\ kaatsen\ pass\ benefits\ for\ dependents|yearly\ kaatsen\ pass\ benefit\ for\ staff|yearly\ kaatsen\ pass\ benefits\ for\ staff|yearly\ kaatsen\ pass\ benefit\ for\ employees|yearly\ kaatsen\ pass\ benefits\ for\ employees|yearly\ kaatsen\-pass\-benefit|yearly\ kaatsen\-pass\-benefits|kaatsen\ pass\ benefit\ for\ all\ volunteers|kaatsen\ pass\ benefits\ for\ all\ volunteers|kaatsen\ pass\ benefit\ for\ all\ dependents|kaatsen\ pass\ benefits\ for\ all\ dependents|kaatsen\ pass\ benefit\ program\ for\ volunteers|kaatsen\ pass\ benefits\ program\ for\ volunteers|kaatsen\ pass\ benefit\ program\ for\ dependents|kaatsen\ pass\ benefits\ program\ for\ dependents|kaatsen\ pass\ benefit\ plan\ for\ volunteers|kaatsen\ pass\ benefits\ plan\ for\ volunteers|kaatsen\ pass\ benefit\ plan\ for\ dependents|kaatsen\ pass\ benefits\ plan\ for\ dependents)[.!)]?$/.test(x));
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
