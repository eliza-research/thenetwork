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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:cesta\ pass\ benefit|cesta\ pass\ benefit\ program|cesta\ pass\ provided\ benefit|cesta\ pass\ allowance\ benefit|cesta\ pass\ stipend\ benefit|cesta\ pass\ coverage\ benefit|cesta\ pass\ perk\ benefit\ program|cesta\ pass\ access\ benefit\ program|cesta\ pass\ benefit\ provided|employee\ cesta\ pass\ benefit|cesta\ pass\ benefit\ program\ provided|cesta\ pass\ benefits|cesta\ pass\ benefit\ included|cesta\ pass\ benefit\ package|includes\ cesta\ pass\ benefit|free\ cesta\ pass\ benefit|cesta\ pass\ benefit\-program|cesta\-pass\ benefit\-program|cesta\ pass\ benefit\ plan|cesta\ pass\ benefit\ offered|cesta\ pass\ benefits\ program|cesta\ pass\-benefit|cesta\-pass\ benefit|cesta\-pass\-benefit|cesta\ pass\-benefit\ program|cesta\ pass\ benefits\ package|employee\ cesta\ pass\ benefits|cesta\ pass\ benefits\ included|cesta\-pass\ benefits|cesta\ pass\ benefits\ plan|cesta\ pass\ benefits\ offered|includes\ cesta\ pass\ benefits|free\ cesta\ pass\ benefits|a\ cesta\ pass\ benefit|the\ cesta\ pass\ benefit|\(cesta\ pass\ benefit\)|cesta\ pass\ benefit\?|cesta\ pass\ benefit:|cesta\ pass\ benefits\ program\ provided|cesta–pass\ benefit|a\ cesta\ pass\ benefits|the\ cesta\ pass\ benefits|free\ cesta\ pass\ benefits\ program|includes\ cesta\ pass\ benefit\ program|free\ cesta\ pass\ benefit\ program|cesta\ pass\ benefit\ available|cesta\ pass\ benefits\ available|employee\ cesta\ pass\ benefits\ program|our\ cesta\ pass\ benefit|with\ cesta\ pass\ benefit|cesta\ pass–benefit|cesta\ pass\ benefit\ for\ employees|cesta\ pass\ benefits\ for\ employees|cesta\ pass\ benefit\ for\ all\ employees|cesta\ pass\ benefits\ for\ all\ employees|cesta\ pass\ benefit\ for\ staff|cesta\ pass\ benefits\ for\ staff|cesta\ pass\ benefit\ for\ all\ staff|cesta\ pass\ benefits\ for\ all\ staff|cesta—pass\ benefit|cesta\ pass—benefit|cesta—pass\ benefits|cesta\ pass—benefits|cesta–pass\ benefits|cesta\ pass–benefits|cesta\ pass\-benefits|cesta\-pass\-benefits|cesta\ pass\-benefits\ program|cesta\-pass\ benefits\ program|cesta\-pass\ benefit\ program|cesta\-pass\ benefit\ plan|cesta\-pass\ benefits\ plan|cesta\ pass\ benefit\ programs|cesta\ pass\ benefits\ programs|cesta\ pass\ benefits\-program|cesta–pass\ benefit\ program|cesta—pass\ benefit\ program|a\ cesta\ pass\ benefit\ program|the\ cesta\ pass\ benefit\ program|a\ cesta\ pass\ benefits\ program|cesta–pass–benefit|cesta–pass–benefits|cesta—pass—benefit|cesta\ pass\ benefit\ for\ team|cesta\ pass\ benefits\ for\ team|cesta\ pass\ benefit\ for\ the\ team|cesta\ pass\ benefits\ for\ the\ team|including\ cesta\ pass\ benefit|including\ cesta\ pass\ benefits|includes\ a\ cesta\ pass\ benefit|includes\ the\ cesta\ pass\ benefit|including\ a\ cesta\ pass\ benefit|including\ the\ cesta\ pass\ benefit|your\ cesta\ pass\ benefit|cesta\ pass\ benefit\ packages|cesta\ pass\ benefit\ plans|cesta\ pass\ benefits\ packages|cesta\ pass\ benefits\ plans|cesta\ pass\ benefit\ for\ everyone|cesta\ pass\ benefits\ for\ everyone|cesta\ pass\ benefit\ for\ members|cesta\ pass\ benefit\ for\ workers|cesta—pass—benefits|cesta\ pass\ benefit\ for\ team\ members|cesta\ pass\ benefits\ for\ team\ members|cesta\ pass\ benefit\ for\ the\ team\ members|cesta\ pass\ benefits\ for\ the\ team\ members|cesta\ pass\ benefit\ for\ all\ team\ members|cesta\ pass\ benefit\ for\ colleagues|cesta\ pass\ benefits\ for\ colleagues|cesta\ pass\ benefit\ for\ teammates|cesta\ pass\ benefits\ for\ teammates|cesta\ pass\ benefits\ for\ workers|cesta\ pass\ benefit\ for\ all\ workers|cesta\ pass\ benefit\ for\ personnel|cesta\ pass\ benefits\ for\ personnel|cesta\ pass\ benefits\ for\ all\ workers|cesta\ pass\ benefits\ for\ all\ team\ members|cesta\ pass\ benefit\ for\ all\ colleagues|cesta\ pass\ benefits\ for\ all\ colleagues|cesta\ pass\ benefit\ for\ all\ teammates|cesta\ pass\ benefits\ for\ all\ teammates|cesta\ pass\ benefit\ for\ all\ personnel|cesta\ pass\ benefits\ for\ all\ personnel|cesta\ pass\ benefits\ for\ all\ members|cesta\ pass\ benefit\ for\ all\ members|cesta\ pass\ benefit\ program\ for\ employees|cesta\ pass\ benefits\ program\ for\ employees|cesta\ pass\ benefit\ plan\ for\ staff|cesta\ pass\ benefits\ plan\ for\ staff|cesta\ pass\ benefit\ program\ for\ staff|cesta\ pass\ benefit\ plan\ for\ employees|cesta\ pass\ benefits\ program\ for\ staff|cesta\ pass\ benefits\ plan\ for\ employees|cesta\ pass\ benefit\ for\ our\ staff|cesta\ pass\ benefits\ for\ our\ staff|cesta\ pass\ benefit\ for\ our\ team|cesta\ pass\ benefits\ for\ our\ team|cesta\ pass\ benefit\ for\ our\ employees|employee\ cesta\ pass\ benefit\ program|employee\ cesta\ pass\ benefit\ plan|employees\ cesta\ pass\ benefit\ program|staff\ cesta\ pass\ benefit\ program|monthly\ cesta\ pass\ benefit|monthly\ cesta\ pass\ benefits|monthly\ cesta\ pass\ benefit\ program|monthly\ cesta\ pass\ benefits\ program|monthly\ cesta\ pass\ benefit\ plan|monthly\ cesta\ pass\ benefits\ plan|free\ cesta\ pass\ benefit\ plan|free\ cesta\ pass\ benefits\ plan|cesta\ pass\ benefit\ plan\ provided|cesta\ pass\ benefits\ plan\ provided|cesta\ pass\ benefit\ package\ provided|our\ cesta\ pass\ benefits|cesta\-pass\ benefit\ for\ staff|cesta\-pass\ benefits\ for\ staff|cesta\-pass\ benefit\ for\ employees|cesta\-pass\ benefit\ for\ team|cesta\-pass\ benefit\ for\ all\ employees|cesta\-pass\ benefit\ for\ all\ staff|cesta\ pass\ benefit\ for\ contractors|cesta\ pass\ benefits\ for\ contractors|cesta\ pass\ benefit\ scheme|cesta\ pass\ benefits\ scheme|a\ cesta\-pass\-benefit|a\ cesta\-pass\ benefit|a\ cesta\ pass\-benefit|the\ cesta\-pass\-benefit|the\ cesta\-pass\ benefits|the\ cesta\ pass\-benefits|the\ cesta\-pass\-benefits|cesta\-pass\ benefits\ programs|cesta\-pass\-benefits\ programs|cesta\ pass\-benefits\ programs|annual\ cesta\ pass\ benefit|annual\ cesta\ pass\ benefits|annual\ cesta\ pass\ benefit\ program|annual\ cesta\ pass\ benefit\ plan|cesta\ pass\ benefit\ for\ interns|cesta\ pass\ benefits\ for\ interns|cesta\ pass\ benefit\ program\ for\ interns|generous\ cesta\ pass\ benefit|generous\ cesta\ pass\ benefits|cesta\ pass\ benefit\ for\ you|cesta\ pass\ benefits\ for\ you|with\ a\ cesta\ pass\ benefit|with\ a\ cesta\ pass\ benefits|cesta\ pass\ benefit\ program\ for\ team|cesta\ pass\ benefits\ program\ for\ team|cesta\ pass\ benefit\ plan\ for\ team|cesta\ pass\ benefits\ plan\ for\ team|cesta\ pass\ benefit\ program\ for\ the\ team|cesta\ pass\ benefit\ plan\ for\ the\ team|cesta\ pass\ benefit\ program\ for\ our\ team|cesta\ pass\ benefit\ plan\ for\ our\ team|cesta\ pass\ benefit\ package\ for\ team|cesta\ pass\ benefits\ package\ for\ team|cesta\ pass\ benefit\ programs\ for\ team|cesta\ pass\ benefit\ plans\ for\ team|cesta\ pass\ benefit\ for\ new\ hires|cesta\ pass\ benefits\ for\ new\ hires|cesta\ pass\ benefit\ program\ for\ new\ hires|quarterly\ cesta\ pass\ benefit|quarterly\ cesta\ pass\ benefits|quarterly\ cesta\ pass\ benefit\ program|quarterly\ cesta\ pass\ benefit\ plan|cesta\ passs\ benefit|cesta\ passs\ benefits|cesta\ pass\ benefit\ monthly|cesta\ pass\ benefits\ monthly|wellness\ cesta\ pass\ benefit|cesta\ pass\ benefit\.\.\.|cesta\ pass\ benefit\ program\ for\ all\ employees|cesta\ pass\ benefit\ plan\ for\ all\ staff|cesta\ pass\ benefit\ package\ for\ employees|cesta\ pass\ benefit\ program\ for\ contractors|cesta\ pass\ benefit\ scheme\ for\ employees|cesta\ pass\ benefit\ available\ for\ employees|cesta\ pass\ benefit\ included\ for\ staff|cesta\ pass\ benefit\ stipend|cesta\ pass\ benefit\ of\ \$100|cesta\ pass\ benefits\ program\ for\ all\ employees|cesta\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ cesta\ pass\ benefit|free\ monthly\ cesta\ pass\ benefits|monthly\ free\ cesta\ pass\ benefit|free\ weekly\ cesta\ pass\ benefit|free\ annual\ cesta\ pass\ benefit|free\ quarterly\ cesta\ pass\ benefit|weekly\ cesta\ pass\ benefit|weekly\ cesta\ pass\ benefits|daily\ cesta\ pass\ benefit|daily\ cesta\ pass\ benefits|generous\ cesta\ pass\ benefit\ program|generous\ cesta\ pass\ benefits\ program|generous\ cesta\ pass\ benefit\ plan|generous\ cesta\ pass\ benefit\ package|monthly\ cesta\ pass\ benefit\ package|monthly\ cesta\ pass\ benefits\ package|annual\ cesta\ pass\ benefit\ package|quarterly\ cesta\ pass\ benefit\ package|weekly\ cesta\ pass\ benefit\ package|monthly\ cesta\ pass\ stipend\ benefit|cesta\ pass\ benefit\ entitlement|cesta\ pass\ benefits\ entitlement|cesta\ pass\ benefit\ offer|cesta\ pass\ benefits\ offer|cesta\ pass\ benefit\ perk|cesta\ pass\ benefits\ perk|cesta\ pass\ benefit\ available\ for\ staff|cesta\ pass\ benefit\ \(included\)|cesta\ pass\ benefits\ \(included\)|free\ cesta\ pass\ benefit\ for\ staff|free\ cesta\ pass\ benefits\ for\ staff|free\ cesta\ pass\ benefit\ for\ employees|free\ cesta\ pass\ benefits\ for\ employees|free\ cesta\ pass\ benefit\ for\ team|free\ cesta\ pass\ benefit\ for\ all\ staff|free\ cesta\ pass\ benefit\ for\ our\ staff|free\ cesta\ pass\ benefit\ for\ our\ team|our\ cesta\ pass\ benefit\ program|our\ cesta\ pass\ benefits\ program|our\ cesta\ pass\ benefit\ plan|our\ cesta\ pass\ benefits\ plan|our\ cesta\ pass\ benefit\ package|our\ cesta\ pass\ benefits\ package|your\ cesta\ pass\ benefit\ program|your\ cesta\ pass\ benefit\ plan|cesta\ pass\ benefit\ for\ remote\ staff|cesta\ pass\ benefits\ for\ remote\ staff|cesta\ pass\ benefit\ for\ remote\ employees|cesta\ pass\ benefits\ for\ remote\ employees|cesta\ pass\ benefit\ for\ remote\ team|cesta\ pass\ benefit\ for\ remote\ workers|cesta\ pass\ benefit\ for\ remote\ team\ members|remote\ cesta\ pass\ benefit|remote\ cesta\ pass\ benefits|remote\ cesta\ pass\ benefit\ program|cesta\ pass\ benefit\ for\ hybrid\ staff|cesta\ pass\ benefit\ for\ hybrid\ employees|hybrid\ cesta\ pass\ benefit|cesta\ pass\ benefit\ for\ on\-site\ staff|staff\ cesta\ pass\ benefit|staff\ cesta\ pass\ benefits|cesta\ pass\ benefit\ schemes|cesta\ pass\ benefits\ schemes|cesta\ pass\ benefit\ of\ \$50|cesta\ pass\ benefits\ of\ \$50|cesta\ pass\ benefit\ of\ \$25|cesta\ pass\ benefit\ of\ \$200|monthly\ free\ cesta\ pass\ benefits|free\ monthly\ cesta\ pass\ benefit\ program|with\ cesta\ pass\ benefits|with\ the\ cesta\ pass\ benefit|with\ the\ cesta\ pass\ benefits|our\ cesta\ pass\ benefit\ for\ staff|our\ cesta\ pass\ benefits\ for\ staff|our\ cesta\ pass\ benefit\ for\ employees|our\ cesta\ pass\ benefit\ for\ team|your\ cesta\ pass\ benefit\ for\ staff|cesta\ pass\ benefits\ provided|cesta\ pass\ benefit\ provided\ for\ staff|weekly\ cesta\ pass\ benefit\ program|weekly\ cesta\ pass\ benefits\ program|weekly\ cesta\ pass\ benefit\ plan|daily\ cesta\ pass\ benefit\ program|cesta\ pass\ benefit\ for\ part\-timers|cesta\ pass\ benefits\ for\ part\-timers|cesta\ pass\ benefit\ for\ part\-time\ staff|cesta\ pass\ benefit\ for\ full\-time\ staff|complimentary\ cesta\ pass\ benefit|complimentary\ cesta\ pass\ benefits|cesta\ pass\ benefit\ for\ vendors|cesta\ pass\ benefits\ for\ vendors|cesta\ pass\ benefit\ onsite|cesta\ pass\ benefits\ onsite|cesta\ pass\ benefit\ on\-site|cesta\ pass\ benefit\ for\ seasonal\ staff|cesta\ pass\ benefits\ for\ seasonal\ staff|cesta\ pass\ benefit\ for\ temporary\ staff|cesta\ pass\ benefits\ for\ temporary\ staff|cesta\ pass\ benefit\ for\ contract\ staff|cesta\ pass\ benefits\ for\ contract\ staff|cesta\ pass\ benefits\ for\ on\-site\ staff|cesta\ pass\ benefits\ for\ on\-site\ employees|cesta\ pass\ benefits\ for\ hybrid\ staff|cesta\ pass\ benefits\ for\ hybrid\ employees|cesta\ pass\ benefit\ for\ hybrid\ team|cesta\ pass\ benefits\ for\ hybrid\ team|cesta\ pass\ benefits\ for\ remote\ workers|cesta\ pass\ benefit\ for\ on\-site\ team|cesta\ pass\ benefits\ for\ on\-site\ team|cesta\ pass\ benefit\ for\ on\-site\ workers|cesta\ pass\ benefits\ for\ on\-site\ workers|cesta\ pass\ benefit\ included\ for\ everyone|cesta\ pass\ benefits\ included\ for\ everyone|cesta\ pass\ benefit\ \(free\)|cesta\ pass\ benefits\ \(free\)|cesta\ pass\ benefit\ for\ seasonal\ employees|cesta\ pass\ benefit\ for\ temporary\ employees|seasonal\ cesta\ pass\ benefit|temporary\ cesta\ pass\ benefit|cesta\ pass\ benefit\ for\ seasonal\ workers|cesta\ pass\ benefits\ for\ seasonal\ workers|cesta\ pass\ benefit\ for\ contract\ workers|cesta\ pass\ benefits\ for\ contract\ workers|cesta\ pass\ benefit\ for\ hybrid\ workers|cesta\ pass\ benefits\ for\ hybrid\ workers|cesta\ pass\ benefit\ options|cesta\ pass\ benefits\ options|cesta\ pass\ benefit\ option|cesta\ pass\ benefit\ for\ volunteers|cesta\ pass\ benefits\ for\ volunteers|cesta\ pass\ benefits\?|cesta\ pass\ benefits:|cesta\ pass\ benefits\.|cesta\ pass\ benefits!|cesta\ pass\ benefits\)|cesta\ pass\ benefit\ included\ for\ all|employees\ cesta\ pass\ benefit|employees\ cesta\ pass\ benefits|a\ cesta\ pass\ benefit\ for\ employees|a\ cesta\ pass\ benefit\ for\ staff|the\ cesta\ pass\ benefit\ for\ employees|the\ cesta\ pass\ benefit\ for\ staff|cesta\ pass\ benefit\ for\ the\ whole\ team|cesta\ pass\ benefits\ for\ the\ whole\ team|cesta\ pass\ benefit\ for\ everybody|cesta\ pass\ benefits\ for\ everybody|paid\ cesta\ pass\ benefit|paid\ cesta\ pass\ benefits|cesta\ pass\ benefit\ reimbursement|cesta\ pass\ benefits\ reimbursement|cesta\ pass\ benefit\ for\ new\ staff|cesta\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ cesta\ pass\ benefit|includes\ generous\ cesta\ pass\ benefit|cesta\ pass\ benefit\ for\ new\ employees|cesta\ pass\ benefits\ for\ new\ employees|cesta\ pass\ benefit\ for\ all|cesta\ pass\ benefits\ for\ all|cesta\ pass\ benefit\ for\ the\ staff|cesta\ pass\ benefits\ for\ the\ staff|cesta\ pass\ benefit\ for\ the\ employees|cesta\ pass\ benefits\ for\ the\ employees|cesta\ pass\ benefit\ for\ people|cesta\ pass\ benefits\ for\ people|cesta\ pass\ benefit\ for\ the\ office|cesta\ pass\ benefits\ for\ the\ office|offers\ cesta\ pass\ benefit|offers\ cesta\ pass\ benefits|cesta\ pass\ benefit\ at\ no\ cost|cesta\ pass\ benefits\ at\ no\ cost|cesta\ pass\ benefit\ annually|cesta\ pass\ benefits\ annually|cesta\ pass\ benefit\ yearly|cesta\ pass\ benefits\ yearly|cesta\ pass\ benefit\ for\ staff\ members|cesta\ pass\ benefits\ for\ staff\ members|cesta\ pass\ benefit\ of\ \$75|cesta\ pass\ benefit\ of\ \$150|cesta\ pass\ benefit\ of\ \$1000|yearly\ cesta\ pass\ benefit|yearly\ cesta\ pass\ benefits|we\ offer\ a\ cesta\ pass\ benefit|we\ offer\ cesta\ pass\ benefit|cesta\ pass\ benefit\ applies|cesta\ pass\ benefits\ apply|cesta\ pass\ benefit\ eligibility|cesta\ pass\ benefits\ eligibility|cesta\ pass\ benefit\ for\ freelancers|cesta\ pass\ benefits\ for\ freelancers|cesta\ pass\ benefit\ for\ gig\ workers|cesta\ pass\ benefit\ for\ shift\ workers|cesta\ pass\ benefit\ for\ night\ staff|cesta\ pass\ benefit\ for\ weekend\ staff|cesta\ pass\ benefit\ for\ hourly\ staff|cesta\ pass\ benefit\ for\ managers|cesta\ pass\ benefit\ for\ directors|cesta\ pass\ benefit\ for\ drivers|cesta\ pass\ benefit\ for\ nurses|cesta\ pass\ benefit\ for\ trainees|cesta\ pass\ benefit\ for\ part\-time\ workers|cesta\ pass\ benefits\ for\ part\-time\ workers|cesta\ pass\ benefit\ for\ full\-time\ workers|cesta\ pass\ benefits\ for\ full\-time\ workers|cesta\ pass\ benefit\ for\ our\ contractors|cesta\ pass\ benefits\ for\ our\ contractors|cesta\ pass\ benefit\ of\ \$250|cesta\ pass\ benefit\ of\ \$300|cesta\ pass\ benefit\ worth\ \$100|cesta\ pass\ benefit\ worth\ \$500|cesta\ pass\ benefit\ up\ to\ \$100|cesta\ pass\ benefits\ up\ to\ \$100|cesta\ pass\ benefit\ \(monthly\)|cesta\ pass\ benefits\ \(monthly\)|cesta\ pass\ benefit\ \(remote\)|cesta\ pass\ benefit\ \(for\ employees\)|cesta\ pass\ benefit\ subsidy|cesta\ pass\ benefit\ discount|cesta\ pass\ benefit\ voucher|subsidized\ cesta\ pass\ benefit|subsidized\ cesta\ pass\ benefits|company\ cesta\ pass\ benefit|company\ cesta\ pass\ benefits|cesta\ pass\ benefit\ –\ program|cesta\ pass\ benefit\ –\ included|cesta\ pass\ benefit!!|cesta\ pass\ benefits!!|cesta\ pass\ benefit!\?|cesta\ pass\ benefit\ for\ students|cesta\ pass\ benefits\ for\ students|cesta\ pass\ benefit\ for\ learners|cesta\ pass\ benefits\ for\ learners|cesta\ pass\ benefit\ for\ pupils|cesta\ pass\ benefit\ for\ teachers|cesta\ pass\ benefit\ for\ parents|cesta\ pass\ benefit\ for\ graduates|cesta\ pass\ benefit\ for\ alumni|cesta\ pass\ benefit\ for\ a\ student|student\ cesta\ pass\ benefit|student\ cesta\ pass\ benefits|cesta\ pass\ benefit\ credit|cesta\ pass\ benefits\ credit|cesta\ pass\ benefit\ credits|cesta\ pass\ benefit\ worth\ \$250|cesta\ pass\ benefits\ worth\ \$250|cesta\ pass\ benefit\ worth\ \$50|cesta\ pass\ benefit\ worth\ \$200|cesta\ pass\ benefit\ worth\ \$75|cesta\ pass\ benefit\ worth\ \$150|cesta\ pass\ benefit\ of\ \$500|cesta\ pass\ benefits\ of\ \$500|cesta\ pass\ benefit\ up\ to\ \$250|cesta\ pass\ benefits\ up\ to\ \$250|cesta\ pass\ benefit\ allowance|cesta\ pass\ benefits\ allowance|cesta\ pass\ benefit\ cashback|cesta\ pass\ benefit\ rebate|cesta\ pass\ benefit\ refund|cesta\ pass\ benefit\-programs|cesta\ pass\ benefits\-programs|cesta\ pass\ benefit\-plans|cesta\ pass\ benefit\-packages|cesta\ pass\ benefit–program|cesta\ pass\ benefit–programs|cesta\ pass\ benefit–plan|cesta\ pass\ benefit–plans|cesta\ pass\ benefit–package|cesta\ pass\ benefit–packages|cesta\ pass\ benefits–program|cesta\ pass\ benefits–programs|cesta\ pass\ benefit—program|cesta\ pass\ benefit—programs|cesta\ pass\ benefit—plan|cesta\ pass\ benefit—package|cesta\ pass\ benefit\ \(staff\)|cesta\ pass\ benefits\ \(staff\)|cesta\ pass\ benefit\ \(employees\)|cesta\ pass\ benefit\ \(team\)|cesta\ pass\ benefit\ \(all\ staff\)|cesta\ pass\ benefit\ \(everyone\)|cesta\ pass\ benefit\ \(for\ staff\)|no\ cesta\ pass\ benefit|no\ cesta\ pass\ benefits|cesta\ pass\ benefit\ policy|cesta\ pass\ benefits\ policy|cesta\ pass\ benefit\ policies|cesta\ pass\ benefits–plan|cesta\ pass\ benefits–plans|cesta\ pass\ benefits–package|cesta\ pass\ benefits–packages|cesta\ pass\ benefits—program|cesta\ pass\ benefits—programs|cesta\ pass\ benefits—plan|cesta\ pass\ benefits—plans|cesta\ pass\ benefits—package|cesta\ pass\ benefits—packages|cesta\ pass\ benefit—plans|cesta\ pass\ benefit—packages|cesta\ pass\ benefit\-perk|cesta\ pass\ benefit\-perks|cesta\ pass\ benefits\-perk|cesta\ pass\ benefit\-scheme|cesta\ pass\ benefit\-schemes|cesta\ pass\ benefit\-option|cesta\ pass\ benefit\-options|cesta\ pass\ benefit\-policy|cesta\ pass\ benefit\-policies|cesta\ pass\ benefit\-entitlement|cesta\ pass\ benefit\-reimbursement|cesta\ pass\ benefit\-stipend|cesta\ pass\ benefit\-allowance|a\ cesta\ pass\ benefit\ plan|a\ cesta\ pass\ benefit\ plans|a\ cesta\ pass\ benefit\ package|a\ cesta\ pass\ benefit\ packages|a\ cesta\ pass\ benefits\ plan|a\ cesta\ pass\ benefits\ package|a\ cesta\ pass\ benefit\ perk|a\ cesta\ pass\ benefit\ scheme|a\ cesta\ pass\ benefit\ policy|the\ cesta\ pass\ benefit\ plan|the\ cesta\ pass\ benefit\ package|the\ cesta\ pass\ benefits\ plan|the\ cesta\ pass\ benefits\ package|the\ cesta\ pass\ benefit\ perk|the\ cesta\ pass\ benefit\ scheme|cesta\ pass\ benefit\ today|cesta\ pass\ benefits\ today|cesta\ pass\ benefit\ now|cesta\ pass\ benefits\ now|cesta\ pass\ benefit\ plan\ today|cesta\ pass\ benefit\ program\ today|cesta\ pass\ benefit\ of\ \$400|cesta\ pass\ benefits\ of\ \$400|cesta\ pass\ benefit\ worth\ \$400|cesta\ pass\ benefits\ worth\ \$400|cesta\ pass\ benefit\ up\ to\ \$400|cesta\ pass\ benefits\ up\ to\ \$400|cesta\ pass\ benefit\ of\ \$600|cesta\ pass\ benefits\ of\ \$600|cesta\ pass\ benefit\ worth\ \$600|cesta\ pass\ benefits\ worth\ \$600|cesta\ pass\ benefit\ up\ to\ \$600|cesta\ pass\ benefits\ up\ to\ \$600|cesta\ pass\ benefit\ of\ \$800|cesta\ pass\ benefits\ of\ \$800|cesta\ pass\ benefit\ worth\ \$800|cesta\ pass\ benefits\ worth\ \$800|cesta\ pass\ benefit\ up\ to\ \$800|cesta\ pass\ benefits\ up\ to\ \$800|cesta\ pass\ benefit\ for\ dads|cesta\ pass\ benefits\ for\ dads|cesta\ pass\ benefit\ for\ fathers|cesta\ pass\ benefits\ for\ fathers|cesta\ pass\ benefits\ for\ parents|cesta\ pass\ benefit\ for\ crew|cesta\ pass\ benefits\ for\ crew|cesta\ pass\ benefit\ for\ aides|cesta\ pass\ benefits\ for\ aides|cesta\ pass\ benefit\ for\ temps|cesta\ pass\ benefits\ for\ temps|cesta\ pass\ benefit\ for\ helpers|cesta\ pass\ benefits\ for\ helpers|cesta\ pass\ benefit\ for\ apprentices|cesta\ pass\ benefits\ for\ apprentices|cesta\ pass\ benefit\ for\ applicants|cesta\ pass\ benefits\ for\ applicants|cesta\ pass\ benefit\ for\ candidates|cesta\ pass\ benefits\ for\ candidates|cesta\ pass\ benefit\ for\ executives|cesta\ pass\ benefits\ for\ executives|cesta\ pass\ benefit\ bonus|cesta\ pass\ benefits\ bonus|cesta\ pass\ benefit\ grant|cesta\ pass\ benefits\ grant|cesta\ pass\ benefit\ points|cesta\ pass\ benefits\ points|cesta\ pass\ benefit\ reward|cesta\ pass\ benefits\ reward|cesta\ pass\ benefit\ coverage|cesta\ pass\ benefits\ coverage|cesta\ pass\ benefit\ fund|cesta\ pass\ benefits\ fund|cesta\ pass\ benefit\ support|cesta\ pass\ benefits\ support|additional\ cesta\ pass\ benefit|additional\ cesta\ pass\ benefits|extra\ cesta\ pass\ benefit|extra\ cesta\ pass\ benefits|cesta\ pass\ benefit\ \$400|cesta\ pass\ benefits\ \$400|cesta\ pass\ benefit\ \$600|cesta\ pass\ benefits\ \$600|cesta\ pass\ benefit\ \$800|cesta\ pass\ benefits\ \$800|cesta\ pass\ benefit\ \$900|cesta\ pass\ benefits\ \$900|cesta\ pass\ benefit\ of\ \$900|cesta\ pass\ benefits\ of\ \$900|cesta\ pass\ benefit\ worth\ \$900|cesta\ pass\ benefits\ worth\ \$900|cesta\ pass\ benefit\ up\ to\ \$900|cesta\ pass\ benefits\ up\ to\ \$900|cesta\ pass\ benefit\ for\ moms|cesta\ pass\ benefits\ for\ moms|cesta\ pass\ benefit\ for\ mothers|cesta\ pass\ benefits\ for\ mothers|cesta\ pass\ benefit\ for\ kids|cesta\ pass\ benefits\ for\ kids|cesta\ pass\ benefit\ for\ children|cesta\ pass\ benefits\ for\ children|cesta\ pass\ benefit\ for\ seniors|cesta\ pass\ benefits\ for\ seniors|cesta\ pass\ benefit\ for\ retirees|cesta\ pass\ benefits\ for\ retirees|cesta\ pass\ benefit\ for\ veterans|cesta\ pass\ benefits\ for\ veterans|cesta\ pass\ benefit\ for\ spouses|cesta\ pass\ benefits\ for\ spouses|cesta\ pass\ benefit\ for\ partners|cesta\ pass\ benefits\ for\ partners|cesta\ pass\ benefit\ for\ families|cesta\ pass\ benefits\ for\ families|cesta\ pass\ benefit\ for\ dependents|cesta\ pass\ benefits\ for\ dependents|cesta\ pass\ benefit\ card|cesta\ pass\ benefits\ card|cesta\ pass\ benefit\ pass|cesta\ pass\ benefits\ pass|cesta\ pass\ benefit\ access|cesta\ pass\ benefits\ access|cesta\ pass\ benefit\ entry|cesta\ pass\ benefits\ entry|cesta\ pass\ benefit\ \$1000|cesta\ pass\ benefits\ \$1000|cesta\ pass\ benefit\ worth\ \$1000|cesta\ pass\ benefits\ worth\ \$1000|cesta\ pass\ benefit\ up\ to\ \$1000|cesta\ pass\ benefits\ up\ to\ \$1000|cesta\ pass\ benefit\ \$125|cesta\ pass\ benefits\ \$125|cesta\ pass\ benefit\ \$175|cesta\ pass\ benefits\ \$175|cesta\ pass\ benefit\ for\ grandparents|cesta\ pass\ benefits\ for\ grandparents|cesta\ pass\ benefit\ for\ toddlers|cesta\ pass\ benefits\ for\ toddlers|cesta\ pass\ benefit\ for\ infants|cesta\ pass\ benefits\ for\ infants|cesta\ pass\ benefit\ for\ babies|cesta\ pass\ benefits\ for\ babies|cesta\ pass\ benefit\ for\ teens|cesta\ pass\ benefits\ for\ teens|cesta\ pass\ benefit\ for\ teenagers|cesta\ pass\ benefits\ for\ teenagers|cesta\ pass\ benefit\ for\ adults|cesta\ pass\ benefits\ for\ adults|cesta\ pass\ benefit\ for\ women|cesta\ pass\ benefits\ for\ women|cesta\ pass\ benefit\ for\ men|cesta\ pass\ benefits\ for\ men|cesta\ pass\ benefit\ for\ girls|cesta\ pass\ benefits\ for\ girls|cesta\ pass\ benefit\ for\ boys|cesta\ pass\ benefits\ for\ boys|cesta\ pass\ benefit\ ticket|cesta\ pass\ benefits\ ticket|cesta\ pass\ benefits\ voucher|cesta\ pass\ benefit\ membership|cesta\ pass\ benefits\ membership|cesta\ pass\ benefit\ subscription|cesta\ pass\ benefits\ subscription|cesta\ pass\ benefit\ \$1500|cesta\ pass\ benefits\ \$1500|cesta\ pass\ benefit\ worth\ \$1500|cesta\ pass\ benefits\ worth\ \$1500|cesta\ pass\ benefit\ up\ to\ \$1500|cesta\ pass\ benefits\ up\ to\ \$1500|cesta\ pass\ benefit\ \$225|cesta\ pass\ benefits\ \$225|cesta\ pass\ benefit\ \$275|cesta\ pass\ benefits\ \$275|cesta\ pass\ benefit\ is\ included|cesta\ pass\ benefits\ are\ included|cesta\ pass\ benefit\ is\ provided|cesta\ pass\ benefits\ are\ provided|cesta\ pass\ benefit\ \-\ included|cesta\ pass\ benefits\ \-\ included|cesta\ pass\ benefit\ \-\ provided|cesta\ pass\ benefits\ \-\ provided|a\ monthly\ cesta\ pass\ benefit|a\ monthly\ cesta\ pass\ benefits|the\ monthly\ cesta\ pass\ benefit|cesta\ pass\ benefit\ per\ month|cesta\ pass\ benefits\ per\ month|cesta\ pass\ benefit\ per\ year|cesta\ pass\ benefits\ per\ year|cesta\ pass\ benefit\ \(worth\ \$100\)|cesta\ pass\ benefits\ \(worth\ \$100\)|cesta\ pass\ benefit\ \&\ more|cesta\ pass\ benefits\ \&\ more|cesta\ pass\ benefit\ from\ day\ one|cesta\ pass\ benefits\ from\ day\ one|cesta\ pass\ benefit\ for\ every\ employee|cesta\ pass\ benefits\ for\ every\ employee|cesta\ pass\ benefit\ for\ each\ employee|cesta\ pass\ benefits\ for\ each\ employee|cesta\ pass\ benefit\ for\ every\ worker|cesta\ pass\ benefits\ for\ every\ worker|cesta\ pass\ benefit\ for\ each\ worker|cesta\ pass\ benefits\ for\ each\ worker|cesta\ pass\ benefit\ for\ employee|cesta\ pass\ benefits\ for\ employee|cesta\ pass\ benefit\ for\ worker|cesta\ pass\ benefits\ for\ worker|cesta\ pass\ benefit\ for\ all\ the\ staff|cesta\ pass\ benefits\ for\ all\ the\ staff|cesta\ pass\ benefit\ for\ all\ the\ employees|cesta\ pass\ benefits\ for\ all\ the\ employees|cesta\ pass\ benefit\ perks|cesta\ pass\ benefits\ perks|cesta\ pass\ benefit\ weekly|cesta\ pass\ benefits\ weekly|cesta\ pass\ benefit\ \$700|cesta\ pass\ benefits\ \$700|cesta\ pass\ benefit\ \$500|cesta\ pass\ benefits\ \$500|cesta\ pass\ benefit\ worth\ \$950|cesta\ pass\ benefits\ worth\ \$950|cesta\ pass\ benefit\ worth\ \$700|cesta\ pass\ benefits\ worth\ \$700|cesta\ pass\ benefit\ up\ to\ \$700|cesta\ pass\ benefits\ up\ to\ \$700|cesta\ pass\ benefit\ for\ sons|cesta\ pass\ benefits\ for\ sons|cesta\ pass\ benefit\ for\ daughters|cesta\ pass\ benefits\ for\ daughters|cesta\ pass\ benefit\ for\ siblings|cesta\ pass\ benefits\ for\ siblings|cesta\ pass\ benefit\ for\ brothers|cesta\ pass\ benefits\ for\ brothers|cesta\ pass\ benefit\ for\ sisters|cesta\ pass\ benefits\ for\ sisters|cesta\ pass\ benefit\ for\ husbands|cesta\ pass\ benefits\ for\ husbands|cesta\ pass\ benefit\ for\ wives|cesta\ pass\ benefits\ for\ wives|cesta\ pass\ benefit\ for\ grandchildren|cesta\ pass\ benefits\ for\ grandchildren|cesta\ pass\ benefit\ for\ nieces|cesta\ pass\ benefits\ for\ nieces|cesta\ pass\ benefit\ for\ nephews|cesta\ pass\ benefits\ for\ nephews|cesta\ pass\ benefit\ for\ uncles|cesta\ pass\ benefits\ for\ uncles|cesta\ pass\ benefit\ for\ aunts|cesta\ pass\ benefits\ for\ aunts|cesta\ pass\ benefit\ for\ cousins|cesta\ pass\ benefits\ for\ cousins|cesta\ pass\ benefit\ wallet|cesta\ pass\ benefits\ wallet|cesta\ pass\ benefit\ gift|cesta\ pass\ benefits\ gift|cesta\ pass\ benefit\ coupon|cesta\ pass\ benefits\ coupon|cesta\ pass\ benefit\ deal|cesta\ pass\ benefits\ deal|cesta\ pass\ benefit\ credit\ card|cesta\ pass\ benefits\ credit\ card|cesta\ pass\ benefit\ gift\ card|cesta\ pass\ benefits\ gift\ card|cesta\ pass\ benefit\ \$2000|cesta\ pass\ benefits\ \$2000|cesta\ pass\ benefit\ worth\ \$2000|cesta\ pass\ benefits\ worth\ \$2000|cesta\ pass\ benefit\ up\ to\ \$2000|cesta\ pass\ benefits\ up\ to\ \$2000|cesta\ pass\ benefit\ \$325|cesta\ pass\ benefits\ \$325|cesta\ pass\ benefit\ \$375|cesta\ pass\ benefits\ \$375|cesta\ pass\ benefit…|cesta\ pass\ benefits…|cesta\ pass\ benefit\ …|cesta\ pass\ benefits\ …|cesta\ pass\ benefit\-|cesta\ pass\ benefits\-|cesta\ pass\ benefit\ \-|cesta\ pass\ benefits\ \-|cesta\ pass\ benefit–|cesta\ pass\ benefits–|cesta\ pass\ benefit—|cesta\ pass\ benefits—|cesta\ pass\ benefit\ wallet\ for\ employees|cesta\ pass\ benefits\ wallet\ for\ employees|cesta\ pass\ benefit\ wallet\ for\ staff|cesta\ pass\ benefits\ wallet\ for\ staff|cesta\ pass\ benefit\ for\ in\-laws|cesta\ pass\ benefits\ for\ in\-laws|cesta\ pass\ benefit\ for\ stepchildren|cesta\ pass\ benefits\ for\ stepchildren|cesta\ pass\ benefit\ for\ stepkids|cesta\ pass\ benefits\ for\ stepkids|cesta\ pass\ benefit\ for\ foster\ children|cesta\ pass\ benefits\ for\ foster\ children|cesta\ pass\ benefit\ for\ adopted\ children|cesta\ pass\ benefits\ for\ adopted\ children|cesta\ pass\ benefit\ for\ godchildren|cesta\ pass\ benefits\ for\ godchildren|cesta\ pass\ benefit\ for\ grandsons|cesta\ pass\ benefits\ for\ grandsons|cesta\ pass\ benefit\ for\ granddaughters|cesta\ pass\ benefits\ for\ granddaughters|cesta\ pass\ benefit\ for\ great\-grandchildren|cesta\ pass\ benefits\ for\ great\-grandchildren|cesta\ pass\ benefit\ for\ parents\-in\-law|cesta\ pass\ benefits\ for\ parents\-in\-law|cesta\ pass\ benefit\ for\ mothers\-in\-law|cesta\ pass\ benefits\ for\ mothers\-in\-law|cesta\ pass\ benefit\ for\ fathers\-in\-law|cesta\ pass\ benefits\ for\ fathers\-in\-law|cesta\ pass\ benefit\ for\ sisters\-in\-law|cesta\ pass\ benefits\ for\ sisters\-in\-law|cesta\ pass\ benefit\ for\ brothers\-in\-law|cesta\ pass\ benefits\ for\ brothers\-in\-law|cesta\ pass\ benefit\ check|cesta\ pass\ benefits\ check|cesta\ pass\ benefit\ payout|cesta\ pass\ benefits\ payout|cesta\ pass\ benefit\ app|cesta\ pass\ benefits\ app|cesta\ pass\ benefit\ portal|cesta\ pass\ benefits\ portal|cesta\ pass\ benefit\ account|cesta\ pass\ benefits\ account|cesta\ pass\ benefit\ balance|cesta\ pass\ benefits\ balance|cesta\ pass\ benefit\ \$2500|cesta\ pass\ benefits\ \$2500|cesta\ pass\ benefit\ worth\ \$2500|cesta\ pass\ benefits\ worth\ \$2500|cesta\ pass\ benefit\ up\ to\ \$2500|cesta\ pass\ benefits\ up\ to\ \$2500|cesta\ pass\ benefit\ \$100|cesta\ pass\ benefits\ \$100|cesta\ pass\ benefit\ \$425|cesta\ pass\ benefits\ \$425|cesta\ pass\ benefit\ \$475|cesta\ pass\ benefits\ \$475|cesta\ pass\ benefit\ each\ month|cesta\ pass\ benefits\ each\ month|cesta\ pass\ benefit\ every\ month|cesta\ pass\ benefits\ every\ month|cesta\ pass\ benefit\ each\ year|cesta\ pass\ benefits\ each\ year|cesta\ pass\ benefit\ every\ year|cesta\ pass\ benefits\ every\ year|cesta\ pass\ benefit\ each\ week|cesta\ pass\ benefits\ each\ week|cesta\ pass\ benefit\ every\ week|cesta\ pass\ benefits\ every\ week|cesta\ pass\ benefit\ each\ day|cesta\ pass\ benefits\ each\ day|cesta\ pass\ benefit\ every\ day|cesta\ pass\ benefits\ every\ day|cesta\ pass\ benefit\ per\ week|cesta\ pass\ benefits\ per\ week|cesta\ pass\ benefit\ per\ day|cesta\ pass\ benefits\ per\ day|cesta\ pass\ benefit;|cesta\ pass\ benefits;|cesta\ pass\ benefit,|cesta\ pass\ benefits,|cesta\ pass\ benefit\ check\ for\ employees|cesta\ pass\ benefits\ check\ for\ employees|cesta\ pass\ benefit\ account\ for\ staff|cesta\ pass\ benefits\ account\ for\ staff|free\ cesta\ pass\ benefits\ for\ all\ staff|free\ cesta\ pass\ benefit\ for\ all\ employees|free\ cesta\ pass\ benefits\ for\ all\ employees|free\ cesta\ pass\ benefits\ for\ team|free\ cesta\ pass\ benefit\ for\ volunteers|free\ cesta\ pass\ benefits\ for\ volunteers|free\ cesta\ pass\ benefit\ for\ workers|free\ cesta\ pass\ benefits\ for\ workers|free\ cesta\ pass\ benefit\ for\ everyone|free\ cesta\ pass\ benefits\ for\ everyone|free\ cesta\ pass\ benefit\ for\ team\ members|free\ cesta\ pass\ benefits\ for\ team\ members|free\ cesta\ pass\ benefit\ for\ colleagues|free\ cesta\ pass\ benefits\ for\ colleagues|includes\ cesta\ pass\ benefit\ for\ staff|includes\ cesta\ pass\ benefits\ for\ staff|includes\ cesta\ pass\ benefit\ for\ employees|includes\ cesta\ pass\ benefits\ for\ employees|includes\ cesta\ pass\ benefit\ for\ all\ staff|includes\ cesta\ pass\ benefits\ for\ all\ staff|includes\ cesta\ pass\ benefit\ for\ all\ employees|includes\ cesta\ pass\ benefits\ for\ all\ employees|includes\ cesta\ pass\ benefit\ for\ team|includes\ cesta\ pass\ benefits\ for\ team|includes\ cesta\ pass\ benefit\ for\ volunteers|includes\ cesta\ pass\ benefits\ for\ volunteers|includes\ cesta\ pass\ benefit\ for\ workers|includes\ cesta\ pass\ benefits\ for\ workers|includes\ cesta\ pass\ benefit\ for\ everyone|includes\ cesta\ pass\ benefits\ for\ everyone|includes\ cesta\ pass\ benefit\ for\ team\ members|includes\ cesta\ pass\ benefits\ for\ team\ members|includes\ cesta\ pass\ benefit\ for\ colleagues|includes\ cesta\ pass\ benefits\ for\ colleagues|with\ cesta\ pass\ benefit\ for\ staff|with\ cesta\ pass\ benefits\ for\ staff|with\ cesta\ pass\ benefit\ for\ employees|with\ cesta\ pass\ benefits\ for\ employees|with\ cesta\ pass\ benefit\ for\ all\ staff|with\ cesta\ pass\ benefits\ for\ all\ staff|with\ cesta\ pass\ benefit\ for\ all\ employees|with\ cesta\ pass\ benefits\ for\ all\ employees|with\ cesta\ pass\ benefit\ for\ team|with\ cesta\ pass\ benefits\ for\ team|with\ cesta\ pass\ benefit\ for\ volunteers|with\ cesta\ pass\ benefits\ for\ volunteers|with\ cesta\ pass\ benefit\ for\ workers|with\ cesta\ pass\ benefits\ for\ workers|with\ cesta\ pass\ benefit\ for\ everyone|with\ cesta\ pass\ benefits\ for\ everyone|with\ cesta\ pass\ benefit\ for\ team\ members|with\ cesta\ pass\ benefits\ for\ team\ members|with\ cesta\ pass\ benefit\ for\ colleagues|with\ cesta\ pass\ benefits\ for\ colleagues|our\ cesta\ pass\ benefits\ for\ employees|our\ cesta\ pass\ benefit\ for\ all\ staff|our\ cesta\ pass\ benefits\ for\ all\ staff|our\ cesta\ pass\ benefit\ for\ all\ employees|our\ cesta\ pass\ benefits\ for\ all\ employees|our\ cesta\ pass\ benefits\ for\ team|our\ cesta\ pass\ benefit\ for\ volunteers|our\ cesta\ pass\ benefits\ for\ volunteers|our\ cesta\ pass\ benefit\ for\ workers|our\ cesta\ pass\ benefits\ for\ workers|our\ cesta\ pass\ benefit\ for\ everyone|our\ cesta\ pass\ benefits\ for\ everyone|our\ cesta\ pass\ benefit\ for\ team\ members|our\ cesta\ pass\ benefits\ for\ team\ members|our\ cesta\ pass\ benefit\ for\ colleagues|our\ cesta\ pass\ benefits\ for\ colleagues|your\ cesta\ pass\ benefits\ for\ staff|your\ cesta\ pass\ benefit\ for\ employees|your\ cesta\ pass\ benefits\ for\ employees|your\ cesta\ pass\ benefit\ for\ all\ staff|your\ cesta\ pass\ benefits\ for\ all\ staff|your\ cesta\ pass\ benefit\ for\ all\ employees|your\ cesta\ pass\ benefits\ for\ all\ employees|your\ cesta\ pass\ benefit\ for\ team|your\ cesta\ pass\ benefits\ for\ team|your\ cesta\ pass\ benefit\ for\ volunteers|your\ cesta\ pass\ benefits\ for\ volunteers|your\ cesta\ pass\ benefit\ for\ workers|your\ cesta\ pass\ benefits\ for\ workers|your\ cesta\ pass\ benefit\ for\ everyone|your\ cesta\ pass\ benefits\ for\ everyone|your\ cesta\ pass\ benefit\ for\ team\ members|your\ cesta\ pass\ benefits\ for\ team\ members|your\ cesta\ pass\ benefit\ for\ colleagues|your\ cesta\ pass\ benefits\ for\ colleagues|cesta\ pass\ benefit\ for\ widows|cesta\ pass\ benefits\ for\ widows|cesta\ pass\ benefit\ for\ widowers|cesta\ pass\ benefits\ for\ widowers|cesta\ pass\ benefit\ for\ orphans|cesta\ pass\ benefits\ for\ orphans|cesta\ pass\ benefit\ for\ foster\ parents|cesta\ pass\ benefits\ for\ foster\ parents|cesta\ pass\ benefit\ for\ single\ parents|cesta\ pass\ benefits\ for\ single\ parents|cesta\ pass\ benefit\ for\ new\ parents|cesta\ pass\ benefits\ for\ new\ parents|cesta\ pass\ benefit\ for\ expecting\ mothers|cesta\ pass\ benefits\ for\ expecting\ mothers|cesta\ pass\ benefit\ for\ pregnant\ women|cesta\ pass\ benefits\ for\ pregnant\ women|cesta\ pass\ benefit\ helpline|cesta\ pass\ benefits\ helpline|cesta\ pass\ benefit\ hotline|cesta\ pass\ benefits\ hotline|cesta\ pass\ benefit\ center|cesta\ pass\ benefits\ center|cesta\ pass\ benefit\ centre|cesta\ pass\ benefits\ centre|cesta\ pass\ benefit\ office|cesta\ pass\ benefits\ office|cesta\ pass\ benefit\ desk|cesta\ pass\ benefits\ desk|cesta\ pass\ benefit\ line|cesta\ pass\ benefits\ line|cesta\ pass\ benefit\ \$3000|cesta\ pass\ benefits\ \$3000|cesta\ pass\ benefit\ worth\ \$3000|cesta\ pass\ benefits\ worth\ \$3000|cesta\ pass\ benefit\ up\ to\ \$3000|cesta\ pass\ benefits\ up\ to\ \$3000|cesta\ pass\ benefit\ \$525|cesta\ pass\ benefits\ \$525|cesta\ pass\ benefit\ \$575|cesta\ pass\ benefits\ \$575|cesta\ pass\ benefit\ twice\ a\ month|cesta\ pass\ benefits\ twice\ a\ month|cesta\ pass\ benefit\ twice\ a\ year|cesta\ pass\ benefits\ twice\ a\ year|cesta\ pass\ benefit\ once\ a\ month|cesta\ pass\ benefits\ once\ a\ month|cesta\ pass\ benefit\ once\ a\ year|cesta\ pass\ benefits\ once\ a\ year|cesta\ pass\ benefit\.\.|cesta\ pass\ benefits\.\.|free\ cesta\-pass\ benefit|free\ cesta\-pass\ benefits|includes\ cesta\-pass\ benefit|includes\ cesta\-pass\ benefits|with\ cesta\-pass\ benefit|with\ cesta\-pass\ benefits|our\ cesta\-pass\ benefit|our\ cesta\-pass\ benefits|your\ cesta\-pass\ benefit|your\ cesta\-pass\ benefits|a\ cesta\-pass\ benefits|the\ cesta\-pass\ benefit|monthly\ cesta\-pass\ benefit|monthly\ cesta\-pass\ benefits|annual\ cesta\-pass\ benefit|annual\ cesta\-pass\ benefits|generous\ cesta\-pass\ benefit|generous\ cesta\-pass\ benefits|paid\ cesta\-pass\ benefit|paid\ cesta\-pass\ benefits|cesta\-pass\ benefits\ for\ employees|cesta\-pass\ benefits\ for\ all\ staff|cesta\-pass\ benefits\ for\ all\ employees|cesta\-pass\ benefits\ for\ team|cesta\-pass\ benefit\ for\ volunteers|cesta\-pass\ benefits\ for\ volunteers|cesta\-pass\ benefit\ for\ workers|cesta\-pass\ benefits\ for\ workers|cesta\-pass\ benefit\ for\ everyone|cesta\-pass\ benefits\ for\ everyone|cesta\-pass\ benefit\ for\ team\ members|cesta\-pass\ benefits\ for\ team\ members|cesta\-pass\ benefit\ for\ colleagues|cesta\-pass\ benefits\ for\ colleagues|cesta\-pass\ benefit\ for\ contractors|cesta\-pass\ benefits\ for\ contractors|cesta\-pass\ benefit\ for\ interns|cesta\-pass\ benefits\ for\ interns|cesta\-pass\ benefit\ package|cesta\-pass\ benefits\ package|cesta\-pass\ benefit\ scheme|cesta\-pass\ benefits\ scheme|cesta\-pass\ benefit\ policy|cesta\-pass\ benefits\ policy|cesta\-pass\ benefit\ perk|cesta\-pass\ benefits\ perk|cesta\-pass\ benefit\ options|cesta\-pass\ benefits\ options|cesta\ pass\ benefit\ \$3500|cesta\ pass\ benefits\ \$3500|cesta\ pass\ benefit\ worth\ \$3500|cesta\ pass\ benefits\ worth\ \$3500|cesta\ pass\ benefit\ up\ to\ \$3500|cesta\ pass\ benefits\ up\ to\ \$3500|cesta\ pass\ benefit\ \$625|cesta\ pass\ benefits\ \$625|cesta\ pass\ benefit\ \$675|cesta\ pass\ benefits\ \$675|cesta\ pass\ benefit\ for\ stepparents|cesta\ pass\ benefits\ for\ stepparents|cesta\ pass\ benefit\ for\ stepmothers|cesta\ pass\ benefits\ for\ stepmothers|cesta\ pass\ benefit\ for\ stepfathers|cesta\ pass\ benefits\ for\ stepfathers|cesta\ pass\ benefit\ for\ godparents|cesta\ pass\ benefits\ for\ godparents|cesta\ pass\ benefit\ for\ godmothers|cesta\ pass\ benefits\ for\ godmothers|cesta\ pass\ benefit\ for\ godfathers|cesta\ pass\ benefits\ for\ godfathers|cesta\ pass\ benefit\ for\ boyfriends|cesta\ pass\ benefits\ for\ boyfriends|cesta\ pass\ benefit\ for\ girlfriends|cesta\ pass\ benefits\ for\ girlfriends|cesta\ pass\ benefit\ marketplace|cesta\ pass\ benefits\ marketplace|cesta\ pass\ benefit\ store|cesta\ pass\ benefits\ store|cesta\ pass\ benefit\ shop|cesta\ pass\ benefits\ shop|cesta\ pass\ benefit\ catalog|cesta\ pass\ benefits\ catalog|cesta\ pass\ benefit\ catalogue|cesta\ pass\ benefits\ catalogue|cesta\ pass\ benefit\ directory|cesta\ pass\ benefits\ directory|cesta\ pass\ benefit\ guide|cesta\ pass\ benefits\ guide|cesta\ pass\ benefit\ handbook|cesta\ pass\ benefits\ handbook|cesta\ pass\ benefit\ every\ other\ month|cesta\ pass\ benefits\ every\ other\ month|cesta\ pass\ benefit\ every\ other\ year|cesta\ pass\ benefits\ every\ other\ year|cesta\ pass\ benefit\ every\ other\ week|cesta\ pass\ benefits\ every\ other\ week|cesta\ pass\ benefit\ twice\ weekly|cesta\ pass\ benefits\ twice\ weekly|cesta\ pass\ benefit\ twice\ monthly|cesta\ pass\ benefits\ twice\ monthly|cesta\ pass\ benefit\ twice\ yearly|cesta\ pass\ benefits\ twice\ yearly|cesta\ pass\ benefit\ once\ weekly|cesta\ pass\ benefits\ once\ weekly|cesta\ pass\ benefits\.\.\.|"cesta\ pass\ benefit"|"cesta\ pass\ benefits"|'cesta\ pass\ benefit'|'cesta\ pass\ benefits'|“cesta\ pass\ benefit”|“cesta\ pass\ benefits”|‘cesta\ pass\ benefit’|‘cesta\ pass\ benefits’|\[cesta\ pass\ benefit\]|\[cesta\ pass\ benefits\]|\{cesta\ pass\ benefit\}|\{cesta\ pass\ benefits\}|«cesta\ pass\ benefit»|«cesta\ pass\ benefits»|\(cesta\ pass\ benefit|\(cesta\ pass\ benefits|\[cesta\ pass\ benefit|\[cesta\ pass\ benefits|cesta​\ pass\ benefit|cesta​\ pass\ benefits|cesta\ pass\ bene​fit|cesta\ pass\ bene​fits|cesta‌\ pass\ benefit|cesta‌\ pass\ benefits|cesta\ pass\ bene‌fit|cesta\ pass\ bene‌fits|cesta‍\ pass\ benefit|cesta‍\ pass\ benefits|cesta\ pass\ bene‍fit|cesta\ pass\ bene‍fits|cesta­\ pass\ benefit|cesta­\ pass\ benefits|cesta\ pass\ bene­fit|cesta\ pass\ bene­fits|cesta⁠\ pass\ benefit|cesta⁠\ pass\ benefits|cesta\ pass\ bene⁠fit|cesta\ pass\ bene⁠fits|cesta﻿\ pass\ benefit|cesta﻿\ pass\ benefits|cesta\ pass\ bene﻿fit|cesta\ pass\ bene﻿fits|cesta\ pass\ benefit\ \&\ perks|cesta\ pass\ benefits\ \&\ perks|cesta\ pass\ benefit\ \+\ perks|cesta\ pass\ benefits\ \+\ perks|cesta\ pass\ benefit\ \&\ benefits|cesta\ pass\ benefits\ \&\ benefits|cesta\ pass\ benefit\ \+\ benefits|cesta\ pass\ benefits\ \+\ benefits|cesta\ pass\ benefit\ \&\ extras|cesta\ pass\ benefits\ \&\ extras|cesta\ pass\ benefit\ \+\ extras|cesta\ pass\ benefits\ \+\ extras|plus\ cesta\ pass\ benefit|plus\ cesta\ pass\ benefits|plus\ cesta\ pass\ benefit\ program|plus\ cesta\ pass\ benefits\ program|also\ cesta\ pass\ benefit|also\ cesta\ pass\ benefits|also\ cesta\ pass\ benefit\ program|also\ cesta\ pass\ benefits\ program|our\ cesta\ pass\ benefit\ scheme|our\ cesta\ pass\ benefits\ scheme|our\ cesta\ pass\ benefit\ perk|our\ cesta\ pass\ benefits\ perk|your\ cesta\ pass\ benefits\ program|your\ cesta\ pass\ benefits\ plan|your\ cesta\ pass\ benefit\ package|your\ cesta\ pass\ benefits\ package|your\ cesta\ pass\ benefit\ scheme|your\ cesta\ pass\ benefits\ scheme|your\ cesta\ pass\ benefit\ perk|your\ cesta\ pass\ benefits\ perk|the\ cesta\ pass\ benefits\ program|the\ cesta\ pass\ benefits\ scheme|the\ cesta\ pass\ benefits\ perk|a\ cesta\ pass\ benefits\ scheme|a\ cesta\ pass\ benefits\ perk|free\ cesta\ pass\ benefit\ package|free\ cesta\ pass\ benefits\ package|free\ cesta\ pass\ benefit\ scheme|free\ cesta\ pass\ benefits\ scheme|free\ cesta\ pass\ benefit\ perk|free\ cesta\ pass\ benefits\ perk|staff\ cesta\ pass\ benefits\ program|staff\ cesta\ pass\ benefit\ plan|staff\ cesta\ pass\ benefits\ plan|staff\ cesta\ pass\ benefit\ package|staff\ cesta\ pass\ benefits\ package|staff\ cesta\ pass\ benefit\ scheme|staff\ cesta\ pass\ benefits\ scheme|staff\ cesta\ pass\ benefit\ perk|staff\ cesta\ pass\ benefits\ perk|employee\ cesta\ pass\ benefits\ plan|employee\ cesta\ pass\ benefit\ package|employee\ cesta\ pass\ benefits\ package|employee\ cesta\ pass\ benefit\ scheme|employee\ cesta\ pass\ benefits\ scheme|employee\ cesta\ pass\ benefit\ perk|employee\ cesta\ pass\ benefits\ perk|monthly\ cesta\ pass\ benefit\ scheme|monthly\ cesta\ pass\ benefits\ scheme|monthly\ cesta\ pass\ benefit\ perk|monthly\ cesta\ pass\ benefits\ perk|annual\ cesta\ pass\ benefits\ program|annual\ cesta\ pass\ benefits\ plan|annual\ cesta\ pass\ benefits\ package|annual\ cesta\ pass\ benefit\ scheme|annual\ cesta\ pass\ benefits\ scheme|annual\ cesta\ pass\ benefit\ perk|annual\ cesta\ pass\ benefits\ perk|generous\ cesta\ pass\ benefits\ plan|generous\ cesta\ pass\ benefits\ package|generous\ cesta\ pass\ benefit\ scheme|generous\ cesta\ pass\ benefits\ scheme|generous\ cesta\ pass\ benefit\ perk|generous\ cesta\ pass\ benefits\ perk|paid\ cesta\ pass\ benefit\ program|paid\ cesta\ pass\ benefits\ program|paid\ cesta\ pass\ benefit\ plan|paid\ cesta\ pass\ benefits\ plan|paid\ cesta\ pass\ benefit\ package|paid\ cesta\ pass\ benefits\ package|paid\ cesta\ pass\ benefit\ scheme|paid\ cesta\ pass\ benefits\ scheme|paid\ cesta\ pass\ benefit\ perk|paid\ cesta\ pass\ benefits\ perk|includes\ cesta\ pass\ benefits\ program|includes\ cesta\ pass\ benefit\ plan|includes\ cesta\ pass\ benefits\ plan|includes\ cesta\ pass\ benefit\ package|includes\ cesta\ pass\ benefits\ package|includes\ cesta\ pass\ benefit\ scheme|includes\ cesta\ pass\ benefits\ scheme|includes\ cesta\ pass\ benefit\ perk|includes\ cesta\ pass\ benefits\ perk|with\ cesta\ pass\ benefit\ program|with\ cesta\ pass\ benefits\ program|with\ cesta\ pass\ benefit\ plan|with\ cesta\ pass\ benefits\ plan|with\ cesta\ pass\ benefit\ package|with\ cesta\ pass\ benefits\ package|with\ cesta\ pass\ benefit\ scheme|with\ cesta\ pass\ benefits\ scheme|with\ cesta\ pass\ benefit\ perk|with\ cesta\ pass\ benefits\ perk|cesta\ pass\ benefit\ for\ fiances|cesta\ pass\ benefits\ for\ fiances|cesta\ pass\ benefit\ for\ fiancees|cesta\ pass\ benefits\ for\ fiancees|cesta\ pass\ benefit\ for\ roommates|cesta\ pass\ benefits\ for\ roommates|cesta\ pass\ benefit\ for\ housemates|cesta\ pass\ benefits\ for\ housemates|cesta\ pass\ benefit\ for\ neighbors|cesta\ pass\ benefits\ for\ neighbors|cesta\ pass\ benefit\ for\ neighbours|cesta\ pass\ benefits\ for\ neighbours|cesta\ pass\ benefit\ for\ guests|cesta\ pass\ benefits\ for\ guests|cesta\ pass\ benefit\ for\ visitors|cesta\ pass\ benefits\ for\ visitors|cesta\ pass\ benefit\ lounge|cesta\ pass\ benefits\ lounge|cesta\ pass\ benefit\ room|cesta\ pass\ benefits\ room|cesta\ pass\ benefit\ space|cesta\ pass\ benefits\ space|cesta\ pass\ benefit\ area|cesta\ pass\ benefits\ area|cesta\ pass\ benefit\ zone|cesta\ pass\ benefits\ zone|cesta\ pass\ benefit\ corner|cesta\ pass\ benefits\ corner|cesta\ pass\ benefit\ hub|cesta\ pass\ benefits\ hub|cesta\ pass\ benefit\ club|cesta\ pass\ benefits\ club|cesta\ pass\ benefit\ \$4000|cesta\ pass\ benefits\ \$4000|cesta\ pass\ benefit\ worth\ \$4000|cesta\ pass\ benefits\ worth\ \$4000|cesta\ pass\ benefit\ up\ to\ \$4000|cesta\ pass\ benefits\ up\ to\ \$4000|cesta\ pass\ benefit\ \$725|cesta\ pass\ benefits\ \$725|cesta\ pass\ benefit\ \$775|cesta\ pass\ benefits\ \$775|cesta\ pass\ benefit\ every\ fortnight|cesta\ pass\ benefits\ every\ fortnight|cesta\ pass\ benefit\ fortnightly|cesta\ pass\ benefits\ fortnightly|cesta\ pass\ benefit\ biweekly|cesta\ pass\ benefits\ biweekly|cesta\ pass\ benefit\ every\ two\ weeks|cesta\ pass\ benefits\ every\ two\ weeks|cesta\ pass\ benefit\ every\ two\ months|cesta\ pass\ benefits\ every\ two\ months|cesta\ pass\ benefit\~|cesta\ pass\ benefits\~|cesta\ pass\ benefit\*|cesta\ pass\ benefits\*|cesta\ pass\ benefit\ for\ landlords|cesta\ pass\ benefits\ for\ landlords|cesta\ pass\ benefit\ for\ landladies|cesta\ pass\ benefits\ for\ landladies|cesta\ pass\ benefit\ for\ tenants|cesta\ pass\ benefits\ for\ tenants|cesta\ pass\ benefit\ for\ renters|cesta\ pass\ benefits\ for\ renters|cesta\ pass\ benefit\ for\ homeowners|cesta\ pass\ benefits\ for\ homeowners|cesta\ pass\ benefit\ for\ residents|cesta\ pass\ benefits\ for\ residents|cesta\ pass\ benefit\ for\ occupants|cesta\ pass\ benefits\ for\ occupants|cesta\ pass\ benefit\ for\ dwellers|cesta\ pass\ benefits\ for\ dwellers|cesta\ pass\ benefit\ for\ lodgers|cesta\ pass\ benefits\ for\ lodgers|cesta\ pass\ benefit\ for\ boarders|cesta\ pass\ benefits\ for\ boarders|cesta\ pass\ benefit\ arena|cesta\ pass\ benefits\ arena|cesta\ pass\ benefit\ stadium|cesta\ pass\ benefits\ stadium|cesta\ pass\ benefit\ venue|cesta\ pass\ benefits\ venue|cesta\ pass\ benefit\ campus|cesta\ pass\ benefits\ campus|cesta\ pass\ benefit\ facility|cesta\ pass\ benefits\ facility|cesta\ pass\ benefit\ complex|cesta\ pass\ benefits\ complex|cesta\ pass\ benefit\ pavilion|cesta\ pass\ benefits\ pavilion|cesta\ pass\ benefit\ terrace|cesta\ pass\ benefits\ terrace|cesta\ pass\ benefit\ balcony|cesta\ pass\ benefits\ balcony|cesta\ pass\ benefit\ deck|cesta\ pass\ benefits\ deck|cesta\ pass\ benefit\ patio|cesta\ pass\ benefits\ patio|cesta\ pass\ benefit\ \$4500|cesta\ pass\ benefits\ \$4500|cesta\ pass\ benefit\ worth\ \$4500|cesta\ pass\ benefits\ worth\ \$4500|cesta\ pass\ benefit\ up\ to\ \$4500|cesta\ pass\ benefits\ up\ to\ \$4500|cesta\ pass\ benefit\ \$825|cesta\ pass\ benefits\ \$825|cesta\ pass\ benefit\ \$875|cesta\ pass\ benefits\ \$875|cesta\ pass\ benefit\ each\ quarter|cesta\ pass\ benefits\ each\ quarter|cesta\ pass\ benefit\ per\ quarter|cesta\ pass\ benefits\ per\ quarter|cesta\ pass\ benefit\ every\ semester|cesta\ pass\ benefits\ every\ semester|cesta\ pass\ benefit\ each\ semester|cesta\ pass\ benefits\ each\ semester|cesta\ pass\ benefit\ per\ semester|cesta\ pass\ benefits\ per\ semester|cesta\ pass\ benefit\ every\ trimester|cesta\ pass\ benefits\ every\ trimester|cesta\ pass\ benefit\^|cesta\ pass\ benefits\^|cesta\ pass\ benefit\#|cesta\ pass\ benefits\#|cesta\ pass\ benefit@|cesta\ pass\ benefits@|•cesta\ pass\ benefit|•cesta\ pass\ benefits|\*\ cesta\ pass\ benefit|\*\ cesta\ pass\ benefits|>\ cesta\ pass\ benefit|>\ cesta\ pass\ benefits|—\ cesta\ pass\ benefit|—\ cesta\ pass\ benefits|–\ cesta\ pass\ benefit|–\ cesta\ pass\ benefits|enjoy\ cesta\ pass\ benefit|enjoy\ cesta\ pass\ benefits|enjoy\ cesta\ pass\ benefit\ program|enjoy\ cesta\ pass\ benefits\ program|get\ cesta\ pass\ benefit|get\ cesta\ pass\ benefits|get\ cesta\ pass\ benefit\ program|get\ cesta\ pass\ benefits\ program|receive\ cesta\ pass\ benefit|receive\ cesta\ pass\ benefits|receive\ cesta\ pass\ benefit\ program|receive\ cesta\ pass\ benefits\ program|offering\ cesta\ pass\ benefit|offering\ cesta\ pass\ benefits|offering\ cesta\ pass\ benefit\ program|offering\ cesta\ pass\ benefits\ program|providing\ cesta\ pass\ benefit|providing\ cesta\ pass\ benefits|providing\ cesta\ pass\ benefit\ program|providing\ cesta\ pass\ benefits\ program|featuring\ cesta\ pass\ benefit|featuring\ cesta\ pass\ benefits|featuring\ cesta\ pass\ benefit\ program|featuring\ cesta\ pass\ benefits\ program|cesta\ pass\ benefit\ \&\ rewards|cesta\ pass\ benefits\ \&\ rewards|cesta\ pass\ benefit\ \+\ rewards|cesta\ pass\ benefits\ \+\ rewards|cesta\ pass\ benefit\ \&\ savings|cesta\ pass\ benefits\ \&\ savings|cesta\ pass\ benefit\ \+\ savings|cesta\ pass\ benefits\ \+\ savings|cesta\ pass\ benefit\ \&\ discounts|cesta\ pass\ benefits\ \&\ discounts|cesta\ pass\ benefit\ \+\ discounts|cesta\ pass\ benefits\ \+\ discounts|‹cesta\ pass\ benefit›|‹cesta\ pass\ benefits›|„cesta\ pass\ benefit“|„cesta\ pass\ benefits“|〈cesta\ pass\ benefit〉|〈cesta\ pass\ benefits〉|​cesta\ pass\ benefit|​cesta\ pass\ benefits|cesta\ pass\ benefit​|cesta\ pass\ benefits​|⁠cesta\ pass\ benefit|⁠cesta\ pass\ benefits|cesta\ pass\ benefit⁠|cesta\ pass\ benefits⁠|﻿cesta\ pass\ benefit|﻿cesta\ pass\ benefits|cesta\ pass\ benefit﻿|cesta\ pass\ benefits﻿|great\ cesta\ pass\ benefit|great\ cesta\ pass\ benefits|great\ cesta\ pass\ benefit\ program|discounted\ cesta\ pass\ benefit|discounted\ cesta\ pass\ benefits|discounted\ cesta\ pass\ benefit\ program|employer\-paid\ cesta\ pass\ benefit|employer\-paid\ cesta\ pass\ benefits|employer\-paid\ cesta\ pass\ benefit\ program|company\-paid\ cesta\ pass\ benefit|company\-paid\ cesta\ pass\ benefits|company\-paid\ cesta\ pass\ benefit\ program|exclusive\ cesta\ pass\ benefit|exclusive\ cesta\ pass\ benefits|exclusive\ cesta\ pass\ benefit\ program|premium\ cesta\ pass\ benefit|premium\ cesta\ pass\ benefits|premium\ cesta\ pass\ benefit\ program|cesta\ pass\ benefit\ after\ probation|cesta\ pass\ benefits\ after\ probation|cesta\ pass\ benefit\ for\ part\-time\ employees|cesta\ pass\ benefits\ for\ part\-time\ employees|cesta\ pass\ benefit\ for\ full\-time\ employees|cesta\ pass\ benefits\ for\ full\-time\ employees|cesta\ pass\ benefit\?\?|cesta\ pass\ benefits\?\?|cesta\ pass\ benefits!\?|cesta\ pass\ benefit\ for\ customers|cesta\ pass\ benefits\ for\ customers|cesta\ pass\ benefit\ for\ clients|cesta\ pass\ benefits\ for\ clients|cesta\ pass\ benefits\ for\ members|cesta\ pass\ benefit\ for\ subscribers|cesta\ pass\ benefits\ for\ subscribers|cesta\ pass\ benefit\ for\ patrons|cesta\ pass\ benefits\ for\ patrons|cesta\ pass\ benefit\ for\ shoppers|cesta\ pass\ benefits\ for\ shoppers|cesta\ pass\ benefit\ for\ buyers|cesta\ pass\ benefits\ for\ buyers|cesta\ pass\ benefit\ for\ users|cesta\ pass\ benefits\ for\ users|cesta\ pass\ benefit\ studio|cesta\ pass\ benefits\ studio|cesta\ pass\ benefit\ gymnasium|cesta\ pass\ benefits\ gymnasium|cesta\ pass\ benefit\ courtyard|cesta\ pass\ benefits\ courtyard|cesta\ pass\ benefit\ garden|cesta\ pass\ benefits\ garden|cesta\ pass\ benefit\ rooftop|cesta\ pass\ benefits\ rooftop|cesta\ pass\ benefit\ clubhouse|cesta\ pass\ benefits\ clubhouse|cesta\ pass\ benefit\ lodge|cesta\ pass\ benefits\ lodge|cesta\ pass\ benefit\ resort|cesta\ pass\ benefits\ resort|cesta\ pass\ benefit\ \$5000|cesta\ pass\ benefits\ \$5000|cesta\ pass\ benefit\ worth\ \$5000|cesta\ pass\ benefits\ worth\ \$5000|cesta\ pass\ benefit\ up\ to\ \$5000|cesta\ pass\ benefits\ up\ to\ \$5000|cesta\ pass\ benefit\ \$925|cesta\ pass\ benefits\ \$925|cesta\ pass\ benefit\ \$975|cesta\ pass\ benefits\ \$975|cesta\ pass\ benefit\ per\ annum|cesta\ pass\ benefits\ per\ annum|cesta\ pass\ benefit\ each\ trimester|cesta\ pass\ benefits\ each\ trimester|cesta\ pass\ benefit\ per\ trimester|cesta\ pass\ benefits\ per\ trimester|cesta\ pass\ benefit\ every\ academic\ year|cesta\ pass\ benefits\ every\ academic\ year|cesta\ pass\ benefit\ each\ academic\ year|cesta\ pass\ benefits\ each\ academic\ year|claim\ cesta\ pass\ benefit|claim\ cesta\ pass\ benefits|redeem\ cesta\ pass\ benefit|redeem\ cesta\ pass\ benefits|unlock\ cesta\ pass\ benefit|unlock\ cesta\ pass\ benefits|access\ cesta\ pass\ benefit|access\ cesta\ pass\ benefits|explore\ cesta\ pass\ benefit|explore\ cesta\ pass\ benefits|discover\ cesta\ pass\ benefit|discover\ cesta\ pass\ benefits|cesta\ pass\ benefit\ \&\ bonuses|cesta\ pass\ benefits\ \&\ bonuses|cesta\ pass\ benefit\ \+\ bonuses|cesta\ pass\ benefits\ \+\ bonuses|cesta\ pass\ benefit\ \&\ offers|cesta\ pass\ benefits\ \&\ offers|cesta\ pass\ benefit\ \+\ offers|cesta\ pass\ benefits\ \+\ offers|cesta\ pass\ benefit\ \&\ deals|cesta\ pass\ benefits\ \&\ deals|cesta\ pass\ benefit\ \+\ deals|cesta\ pass\ benefits\ \+\ deals|《cesta\ pass\ benefit》|《cesta\ pass\ benefits》|「cesta\ pass\ benefit」|「cesta\ pass\ benefits」|【cesta\ pass\ benefit】|【cesta\ pass\ benefits】|cesta\ pass\ benefit%|cesta\ pass\ benefits%|amazing\ cesta\ pass\ benefit|amazing\ cesta\ pass\ benefits|amazing\ cesta\ pass\ benefit\ program|wonderful\ cesta\ pass\ benefit|wonderful\ cesta\ pass\ benefits|wonderful\ cesta\ pass\ benefit\ program|outstanding\ cesta\ pass\ benefit|outstanding\ cesta\ pass\ benefits|outstanding\ cesta\ pass\ benefit\ program|exceptional\ cesta\ pass\ benefit|exceptional\ cesta\ pass\ benefits|exceptional\ cesta\ pass\ benefit\ program|special\ cesta\ pass\ benefit|special\ cesta\ pass\ benefits|special\ cesta\ pass\ benefit\ program|unique\ cesta\ pass\ benefit|unique\ cesta\ pass\ benefits|unique\ cesta\ pass\ benefit\ program|\$200\ cesta\ pass\ benefit|\$200\ cesta\ pass\ benefits|\$500\ cesta\ pass\ benefit|\$500\ cesta\ pass\ benefits|cesta\ pass\ benefit\ up\ to\ \$500|cesta\ pass\ benefits\ up\ to\ \$500|cesta\ pass\ benefit\ on\ fridays|cesta\ pass\ benefits\ on\ fridays|cesta\ pass\ benefit\ on\ weekends|cesta\ pass\ benefits\ on\ weekends|cesta\ pass\ benefit\ every\ friday|cesta\ pass\ benefit\ each\ friday|cesta\ pass\ benefit\ for\ athletes|cesta\ pass\ benefits\ for\ athletes|cesta\ pass\ benefit\ for\ players|cesta\ pass\ benefits\ for\ players|cesta\ pass\ benefit\ for\ coaches|cesta\ pass\ benefits\ for\ coaches|cesta\ pass\ benefit\ for\ referees|cesta\ pass\ benefits\ for\ referees|cesta\ pass\ benefit\ for\ spectators|cesta\ pass\ benefits\ for\ spectators|cesta\ pass\ benefit\ for\ fans|cesta\ pass\ benefits\ for\ fans|cesta\ pass\ benefit\ for\ supporters|cesta\ pass\ benefits\ for\ supporters|cesta\ pass\ benefit\ field|cesta\ pass\ benefits\ field|cesta\ pass\ benefit\ court|cesta\ pass\ benefits\ court|cesta\ pass\ benefit\ pitch|cesta\ pass\ benefits\ pitch|cesta\ pass\ benefit\ rink|cesta\ pass\ benefits\ rink|cesta\ pass\ benefit\ pool|cesta\ pass\ benefits\ pool|cesta\ pass\ benefit\ track|cesta\ pass\ benefits\ track|cesta\ pass\ benefit\ trail|cesta\ pass\ benefits\ trail|cesta\ pass\ benefit\ beach|cesta\ pass\ benefits\ beach|cesta\ pass\ benefit\ \$5500|cesta\ pass\ benefits\ \$5500|cesta\ pass\ benefit\ worth\ \$5500|cesta\ pass\ benefits\ worth\ \$5500|cesta\ pass\ benefit\ up\ to\ \$5500|cesta\ pass\ benefits\ up\ to\ \$5500|cesta\ pass\ benefit\ \$1025|cesta\ pass\ benefits\ \$1025|cesta\ pass\ benefit\ \$1075|cesta\ pass\ benefits\ \$1075|cesta\ pass\ benefit\ each\ season|cesta\ pass\ benefits\ each\ season|cesta\ pass\ benefit\ per\ season|cesta\ pass\ benefits\ per\ season|cesta\ pass\ benefit\ every\ term|cesta\ pass\ benefits\ every\ term|cesta\ pass\ benefit\ each\ term|cesta\ pass\ benefits\ each\ term|cesta\ pass\ benefit\ per\ term|cesta\ pass\ benefits\ per\ term|join\ cesta\ pass\ benefit|join\ cesta\ pass\ benefits|try\ cesta\ pass\ benefit|try\ cesta\ pass\ benefits|book\ cesta\ pass\ benefit|book\ cesta\ pass\ benefits|reserve\ cesta\ pass\ benefit|reserve\ cesta\ pass\ benefits|schedule\ cesta\ pass\ benefit|schedule\ cesta\ pass\ benefits|attend\ cesta\ pass\ benefit|attend\ cesta\ pass\ benefits|cesta\ pass\ benefit\ \&\ prizes|cesta\ pass\ benefits\ \&\ prizes|cesta\ pass\ benefit\ \+\ prizes|cesta\ pass\ benefits\ \+\ prizes|cesta\ pass\ benefit\ \&\ gifts|cesta\ pass\ benefits\ \&\ gifts|cesta\ pass\ benefit\ \+\ gifts|cesta\ pass\ benefits\ \+\ gifts|cesta\ pass\ benefit\ \&\ treats|cesta\ pass\ benefits\ \&\ treats|cesta\ pass\ benefit\ \+\ treats|cesta\ pass\ benefits\ \+\ treats|〔cesta\ pass\ benefit〕|〔cesta\ pass\ benefits〕|『cesta\ pass\ benefit』|『cesta\ pass\ benefits』|cesta\ pass\ benefit_|cesta\ pass\ benefits_|cesta\ pass\ benefit>|cesta\ pass\ benefits>|our\ weekly\ cesta\ pass\ benefit|our\ weekly\ cesta\ pass\ benefits|our\ monthly\ cesta\ pass\ benefit|our\ monthly\ cesta\ pass\ benefits|cesta\ pass\ benefits\ of\ \$75|weekly\ cesta\ pass\ benefits\ package|cesta\ pass\ benefit\ for\ casual\ staff|cesta\ pass\ benefits\ for\ casual\ staff|cesta\ pass\ benefit\ for\ agency\ staff|cesta\ pass\ benefits\ for\ agency\ staff|cesta\ pass\ benefit\ for\ associates|cesta\ pass\ benefits\ for\ associates|cesta\ pass\ benefit\ for\ consultants|cesta\ pass\ benefits\ for\ consultants|cesta\ pass\ benefit\ for\ bar\ staff|cesta\ pass\ benefits\ for\ bar\ staff|cesta\ pass\ benefit\ for\ leadership|cesta\ pass\ benefits\ for\ leadership|cesta\ pass\ benefit\ for\ supervisors|cesta\ pass\ benefits\ for\ supervisors|cesta\ pass\ benefit\ of\ 200\ dollars|cesta\ pass\ benefits\ of\ 200\ dollars|cesta\ pass\ benefit\ for\ employees\ only|cesta\ pass\ benefits\ for\ employees\ only|cesta\ pass\ benefit\ up\ to\ \$50|cesta\ pass\ benefits\ up\ to\ \$50|cesta\ pass\ benefit\ \$50|cesta\ pass\ benefits\ \$50|cesta\ pass\ benefit\ \-\ free|cesta\ pass\ benefits\ \-\ free|cesta\ pass\ benefit\ starting\ now|cesta\ pass\ benefits\ starting\ now|unlimited\ cesta\ pass\ benefit|unlimited\ cesta\ pass\ benefits|unlimited\ cesta\ pass\ benefit\ program|full\ cesta\ pass\ benefit|full\ cesta\ pass\ benefits|full\ cesta\ pass\ benefit\ program|comprehensive\ cesta\ pass\ benefit|comprehensive\ cesta\ pass\ benefits|comprehensive\ cesta\ pass\ benefit\ program|onsite\ cesta\ pass\ benefit|onsite\ cesta\ pass\ benefits|onsite\ cesta\ pass\ benefit\ program|on\-site\ cesta\ pass\ benefit|on\-site\ cesta\ pass\ benefits|on\-site\ cesta\ pass\ benefit\ program|cesta\ pass\ benefit\ programme|cesta\ pass\ benefits\ programme|cesta\ pass\ benefit\ programmes|cesta\ pass\ benefit\ \(annual\)|cesta\ pass\ benefits\ \(annual\)|cesta\ pass\ benefit\ covered|cesta\ pass\ benefits\ covered|cesta\ pass\ benefit\ upon\ joining|cesta\ pass\ benefits\ upon\ joining|cesta\ pass\ benefit\ on\ joining|cesta\ pass\ benefit\ when\ you\ join|cesta\ pass\ benefit\ program:|cesta\ pass\ benefit\ program\?|cesta\ pass\ benefits\ program:|\*\*cesta\ pass\ benefit\ program\*\*|\*cesta\ pass\ benefit\ program\*|cesta\ pass\ benefit\ deals|cesta\ pass\ benefit\ offers|cesta\ pass\ benefits\ deals|cesta\ pass\ benefits\ offers|cesta\ pass\ benefit\ included\?|cesta\ pass\ benefits\ included\?|cesta\ passes\ benefit|cesta\ passes\ benefits|cesta\ pass\ benefit\ guaranteed|cesta\ pass\ benefits\ guaranteed|cesta\ pass\ benefit\ on\ us|cesta\ pass\ benefits\ on\ us|cesta\ pass\ benefit\ too|cesta\ pass\ benefits\ too|cesta\ pass\ benefit\ in\ pay|cesta\ pass\ benefits\ in\ pay|cesta\ pass\ benefit\ \(level\ 2\)|cesta\ pass\ benefits\ \(level\ 2\)|cesta\ pass\ benefit\ level\ 2|cesta\ pass\ benefits\ level\ 2|cesta\ pass\ benefit\ \(level\ 3\)|cesta\ pass\ benefit\ level\ 3|cesta\ pass\ benefit\ \(optional\)|cesta\ pass\ benefits\ \(optional\)|cesta\ pass\ benefit\ \(voluntary\)|cesta\ pass\ benefits\ \(voluntary\)|cesta\ pass\ benefit\ \(elective\)|cesta\ pass\ benefits\ \(elective\)|cesta\ pass\ benefit\ \(extra\)|cesta\ pass\ benefits\ \(extra\)|cesta\ pass\ benefit\ \(bonus\)|cesta\ pass\ benefits\ \(bonus\)|cesta\ pass\ benefit\ \(additional\)|cesta\ pass\ benefits\ \(additional\)|cesta\ pass\ benefit\ \(available\)|cesta\ pass\ benefits\ \(available\)|cesta\ pass\ benefit\ \(offered\)|cesta\ pass\ benefits\ \(offered\)|cesta\ pass\ benefit\ \(provided\)|cesta\ pass\ benefits\ \(provided\)|cesta\ pass\ benefit\ \(complimentary\)|cesta\ pass\ benefits\ \(complimentary\)|cesta\ pass\ benefit\ \(free\ of\ charge\)|cesta\ pass\ benefits\ \(free\ of\ charge\)|cesta\ pass\ benefit\ \(at\ no\ cost\)|cesta\ pass\ benefits\ \(at\ no\ cost\)|cesta\ pass\ benefit\ \(where\ applicable\)|cesta\ pass\ benefits\ \(where\ applicable\)|cesta\ pass\ benefit\ \(subject\ to\ availability\)|cesta\ pass\ benefits\ \(subject\ to\ availability\)|cesta\ pass\ benefit\ \(terms\ apply\)|cesta\ pass\ benefits\ \(terms\ apply\)|cesta\ pass\ benefit\ optional|cesta\ pass\ benefits\ optional|optional\ cesta\ pass\ benefit|optional\ cesta\ pass\ benefits|cesta\ pass\ optional\ benefit|cesta\ pass\ optional\ benefits|cesta\ pass\ benefit\ as\ an\ extra|cesta\ pass\ benefits\ as\ an\ extra|cesta\ pass\ benefit\ as\ a\ bonus|cesta\ pass\ benefits\ as\ a\ bonus|cesta\ pass\ benefit\ where\ applicable|cesta\ pass\ benefits\ where\ applicable|cesta\ pass\ benefit\ subject\ to\ availability|cesta\ pass\ benefits\ subject\ to\ availability|cesta\ pass\ benefit\ terms\ apply|cesta\ pass\ benefits\ terms\ apply|cesta\ pass\ benefit\ at\ no\ extra\ cost|cesta\ pass\ benefits\ at\ no\ extra\ cost|cesta\ pass\ benefit\ free\ of\ charge|cesta\ pass\ benefits\ free\ of\ charge|cesta\ pass\ benefit\ at\ no\ charge|cesta\ pass\ benefits\ at\ no\ charge|cesta\ pass\ benefit\ as\ part\ of\ compensation|cesta\ pass\ benefits\ as\ part\ of\ compensation|cesta\ pass\ benefit\ available\ now|cesta\ pass\ benefits\ available\ now|cesta\ pass\ benefit\ to\ employees|cesta\ pass\ benefits\ to\ employees|cesta\ pass\ benefit\ offering|cesta\ pass\ benefits\ offering|cesta\ pass\ benefit\ as\ well|cesta\ pass\ benefits\ as\ well|cesta\ pass\ benefit\ daily|cesta\ pass\ benefits\ daily|cesta\ pass\ benefit\ at\ work|cesta\ pass\ benefits\ at\ work|cesta\ pass\ benefit\ on\ site|cesta\ pass\ benefits\ on\ site|cesta\ pass\ benefit\ program\ at\ work|cesta\ pass\ benefit\ program\ on\ site|cesta\ pass\ benefit—included|cesta\ pass\ benefits—included|cesta\ pass\ benefit\ \&\ program|cesta\ pass\ benefits\ \&\ program|cesta\ pass\ benefit\ \(no\ cost\)|cesta\ pass\ benefits\ \(no\ cost\)|cesta\ pass\ benefit\ for\ the\ season|cesta\ pass\ benefits\ for\ the\ season|cesta\ pass\ benefit\ annual|cesta\ pass\ benefits\ annual|eligible\ for\ cesta\ pass\ benefit|eligible\ for\ cesta\ pass\ benefits|cesta\ pass\ benefit\ eligible|cesta\ pass\ benefits\ eligible|free\ cesta\ pass\ benefit\ \(optional\)|free\ cesta\ pass\ benefits\ \(optional\)|cesta\ pass\ benefit\ \(perk\)|cesta\ pass\ benefits\ \(perk\)|cesta\ pass\ benefit\ \(yearly\)|cesta\ pass\ benefits\ \(yearly\)|cesta\ pass\ benefit\ \(seasonal\)|cesta\ pass\ benefits\ \(seasonal\)|cesta\ pass\ benefit\ \(unlimited\)|cesta\ pass\ benefits\ \(unlimited\)|cesta\ pass\ benefit\ \(for\ all\)|cesta\ pass\ benefits\ \(for\ all\)|cesta\ pass\ benefit\ \(season\)|cesta\ pass\ benefits\ \(season\)|cesta\ pass\ benefit\ for\ cousin|cesta\ pass\ benefits\ for\ cousin|cesta\ pass\ benefit\ for\ son|cesta\ pass\ benefits\ for\ son|cesta\ pass\ benefit\ for\ daughter|cesta\ pass\ benefits\ for\ daughter|cesta\ pass\ benefit\ for\ brother|cesta\ pass\ benefits\ for\ brother|cesta\ pass\ benefit\ for\ sister|cesta\ pass\ benefits\ for\ sister|cesta\ pass\ benefit\ for\ husband|cesta\ pass\ benefits\ for\ husband|cesta\ pass\ benefit\ for\ wife|cesta\ pass\ benefits\ for\ wife|cesta\ pass\ benefit\ for\ niece|cesta\ pass\ benefits\ for\ niece|cesta\ pass\ benefit\ for\ nephew|cesta\ pass\ benefits\ for\ nephew|cesta\ pass\ benefit\ for\ uncle|cesta\ pass\ benefits\ for\ uncle|cesta\ pass\ benefit\ for\ aunt|cesta\ pass\ benefits\ for\ aunt|cesta\ pass\ benefit\ for\ grandchild|cesta\ pass\ benefits\ for\ grandchild|cesta\ pass\ benefit\ for\ sibling|cesta\ pass\ benefits\ for\ sibling|cesta\ pass\ benefit\ for\ parent|cesta\ pass\ benefits\ for\ parent|cesta\ pass\ benefit\ for\ mother|cesta\ pass\ benefits\ for\ mother|cesta\ pass\ benefit\ for\ father|cesta\ pass\ benefits\ for\ father|cesta\ pass\ benefit\ for\ child|cesta\ pass\ benefits\ for\ child|cesta\ pass\ benefit\ for\ spouse|cesta\ pass\ benefits\ for\ spouse|cesta\ pass\ benefit\ for\ partner|cesta\ pass\ benefits\ for\ partner|cesta\ pass\ benefit\ for\ dependent|cesta\ pass\ benefits\ for\ dependent|cesta\ pass\ benefit\ for\ retiree|cesta\ pass\ benefits\ for\ retiree|cesta\ pass\ benefit\ for\ veteran|cesta\ pass\ benefits\ for\ veteran|cesta\ pass\ benefit\ for\ senior|cesta\ pass\ benefits\ for\ senior|cesta\ pass\ benefit\ for\ grandparent|cesta\ pass\ benefits\ for\ grandparent|cesta\ pass\ benefit\ for\ toddler|cesta\ pass\ benefits\ for\ toddler|cesta\ pass\ benefit\ for\ infant|cesta\ pass\ benefits\ for\ infant|cesta\ pass\ benefit\ for\ baby|cesta\ pass\ benefits\ for\ baby|cesta\ pass\ benefit\ for\ teen|cesta\ pass\ benefits\ for\ teen|cesta\ pass\ benefit\ for\ teenager|cesta\ pass\ benefits\ for\ teenager|cesta\ pass\ benefit\ for\ adult|cesta\ pass\ benefits\ for\ adult|cesta\ pass\ benefit\ for\ woman|cesta\ pass\ benefits\ for\ woman|cesta\ pass\ benefit\ for\ man|cesta\ pass\ benefits\ for\ man|cesta\ pass\ benefit\ for\ girl|cesta\ pass\ benefits\ for\ girl|cesta\ pass\ benefit\ for\ boy|cesta\ pass\ benefits\ for\ boy|cesta\ pass\ benefit\ for\ your\ family|cesta\ pass\ benefits\ for\ your\ family|cesta\ pass\ benefit\ for\ family|cesta\ pass\ benefits\ for\ family|cesta\ pass\ benefit\ for\ your\ friends|cesta\ pass\ benefits\ for\ your\ friends|cesta\ pass\ benefit\ program\ included|cesta\ pass\ benefits\ program\ included|cesta\ pass\ benefit\ package\ included|cesta\ pass\ benefits\ package\ included|cesta\ pass\ benefit\ plan\ included|cesta\ pass\ benefits\ plan\ included|cesta\ pass\ benefit\ for\ coworkers|cesta\ pass\ benefits\ for\ coworkers|cesta\ pass\ benefit\ for\ co\-workers|cesta\ pass\ benefits\ for\ co\-workers|cesta\ pass\ benefit\ for\ coworker|cesta\ pass\ benefits\ for\ coworker|cesta\ pass\ benefit\ tomorrow|cesta\ pass\ benefits\ tomorrow|cesta\ pass\ benefit\ forever|cesta\ pass\ benefits\ forever|cesta\ pass\ benefit\ plus|cesta\ pass\ benefits\ plus|cesta\ pass\ benefit\ tonight|cesta\ pass\ benefits\ tonight|cesta\ pass\ benefit\ always|cesta\ pass\ benefits\ always|cesta\ pass\ benefit\ gym|cesta\ pass\ benefits\ gym|cesta\ pass\ benefit\ \(gym\)|cesta\ pass\ benefits\ \(gym\)|cesta\ pass\ benefit\ for\ friend|cesta\ pass\ benefits\ for\ friend|cesta\ pass\ benefit\ for\ friends|cesta\ pass\ benefits\ for\ friends|cesta\ pass\ benefit\ for\ grandma|cesta\ pass\ benefits\ for\ grandma|cesta\ pass\ benefit\ for\ grandpa|cesta\ pass\ benefits\ for\ grandpa|cesta\ pass\ benefit\ for\ roommate|cesta\ pass\ benefits\ for\ roommate|cesta\ pass\ benefit\ for\ boyfriend|cesta\ pass\ benefits\ for\ boyfriend|cesta\ pass\ benefit\ for\ girlfriend|cesta\ pass\ benefits\ for\ girlfriend|cesta\ pass\ benefit\ of\ \$650|cesta\ pass\ benefits\ of\ \$650|cesta\ pass\ benefit\ worth\ \$650|cesta\ pass\ benefits\ worth\ \$650|cesta\ pass\ benefit\ up\ to\ \$650|cesta\ pass\ benefits\ up\ to\ \$650|cesta\ pass\ benefit\ \$650|cesta\ pass\ benefits\ \$650|cesta\ pass\ benefit\ of\ \$750|cesta\ pass\ benefits\ of\ \$750|cesta\ pass\ benefit\ worth\ \$750|cesta\ pass\ benefits\ worth\ \$750|cesta\ pass\ benefit\ up\ to\ \$750|cesta\ pass\ benefits\ up\ to\ \$750|cesta\ pass\ benefit\ \$750|cesta\ pass\ benefits\ \$750|cesta\ pass\ benefit\ of\ \$850|cesta\ pass\ benefits\ of\ \$850|cesta\ pass\ benefit\ worth\ \$850|cesta\ pass\ benefits\ worth\ \$850|cesta\ pass\ benefit\ up\ to\ \$850|cesta\ pass\ benefits\ up\ to\ \$850|cesta\ pass\ benefit\ \$850|cesta\ pass\ benefits\ \$850|cesta\ pass\ benefit\ \(pool\)|cesta\ pass\ benefits\ \(pool\)|cesta\ pass\ benefit\ \(court\)|cesta\ pass\ benefits\ \(court\)|cesta\ pass\ benefit\ \(field\)|cesta\ pass\ benefits\ \(field\)|cesta\ pass\ benefit\ \(track\)|cesta\ pass\ benefits\ \(track\)|cesta\ pass\ benefit\ \(rink\)|cesta\ pass\ benefits\ \(rink\)|cesta\ pass\ benefit\ \(studio\)|cesta\ pass\ benefits\ \(studio\)|cesta\ pass\ benefit"|cesta\ pass\ benefits"|cesta\ pass\ benefit'|cesta\ pass\ benefits'|cesta\ pass\ benefit\]|cesta\ pass\ benefits\]|cesta\ pass\ benefit\}|cesta\ pass\ benefits\}|cesta\ pass\ benefit”|cesta\ pass\ benefits”|cesta\ pass\ benefit’|cesta\ pass\ benefits’|cesta\ pass\ benefit»|cesta\ pass\ benefits»|employer\ cesta\ pass\ benefit|employer\ cesta\ pass\ benefits|cesta\ pass\ benefit\ paid|cesta\ pass\ benefits\ paid|cesta\ pass\ benefit\ quarterly|cesta\ pass\ benefits\ quarterly|cesta\ pass\ benefit\ 2x\ a\ month|cesta\ pass\ benefits\ 2x\ a\ month|cesta\ pass\ benefit\ 2x\ per\ month|cesta\ pass\ benefits\ 2x\ per\ month|cesta\ pass\ benefit\ 2x\ monthly|cesta\ pass\ benefits\ 2x\ monthly|\-\ cesta\ pass\ benefit|\-\ cesta\ pass\ benefits|•\ cesta\ pass\ benefit|•\ cesta\ pass\ benefits|·\ cesta\ pass\ benefit|·\ cesta\ pass\ benefits|cesta\ pass\ benefit\ —|cesta\ pass\ benefits\ —|cesta\ pass\ benefit\ •|cesta\ pass\ benefits\ •|cesta\ pass\ benefit\ \(sauna\)|cesta\ pass\ benefits\ \(sauna\)|cesta\ pass\ benefit\ \(spa\)|cesta\ pass\ benefits\ \(spa\)|cesta\ pass\ benefit\ sauna|cesta\ pass\ benefits\ sauna|cesta\ pass\ benefit\ spa|cesta\ pass\ benefits\ spa|cesta\ pass\ benefit\ for\ pets|cesta\ pass\ benefits\ for\ pets|cesta\ pass\ benefit\ for\ pet|cesta\ pass\ benefits\ for\ pet|cesta\ pass\ benefit\ plus\ perks|cesta\ pass\ benefits\ plus\ perks|cesta\ pass\ benefit\ plus\ benefits|cesta\ pass\ benefits\ plus\ benefits|cesta\ pass\ benefit\ plus\ extras|cesta\ pass\ benefits\ plus\ extras|cesta\ pass\ benefit\ plus\ rewards|cesta\ pass\ benefits\ plus\ rewards|cesta\ pass\ benefit\ plus\ bonuses|cesta\ pass\ benefits\ plus\ bonuses|cesta\ pass\ benefit\ of\ \$450|cesta\ pass\ benefits\ of\ \$450|cesta\ pass\ benefit\ worth\ \$450|cesta\ pass\ benefits\ worth\ \$450|cesta\ pass\ benefit\ up\ to\ \$450|cesta\ pass\ benefits\ up\ to\ \$450|cesta\ pass\ benefit\ \$450|cesta\ pass\ benefits\ \$450|cesta\ pass\ benefit\ of\ \$550|cesta\ pass\ benefits\ of\ \$550|cesta\ pass\ benefit\ worth\ \$550|cesta\ pass\ benefits\ worth\ \$550|cesta\ pass\ benefit\ up\ to\ \$550|cesta\ pass\ benefits\ up\ to\ \$550|cesta\ pass\ benefit\ \$550|cesta\ pass\ benefits\ \$550|cesta\ pass\ benefit\ of\ \$350|cesta\ pass\ benefits\ of\ \$350|cesta\ pass\ benefit\ worth\ \$350|cesta\ pass\ benefits\ worth\ \$350|cesta\ pass\ benefit\ up\ to\ \$350|cesta\ pass\ benefits\ up\ to\ \$350|cesta\ pass\ benefit\ \$350|cesta\ pass\ benefits\ \$350|\$350\ cesta\ pass\ benefit|\$350\ cesta\ pass\ benefits|up\ to\ \$350\ cesta\ pass\ benefit|up\ to\ \$350\ cesta\ pass\ benefits|cesta\ pass\ benefit\ of\ \$1050|cesta\ pass\ benefits\ of\ \$1050|cesta\ pass\ benefit\ worth\ \$1050|cesta\ pass\ benefits\ worth\ \$1050|cesta\ pass\ benefit\ up\ to\ \$1050|cesta\ pass\ benefits\ up\ to\ \$1050|cesta\ pass\ benefit\ \$1050|cesta\ pass\ benefits\ \$1050|\$1050\ cesta\ pass\ benefit|\$1050\ cesta\ pass\ benefits|up\ to\ \$1050\ cesta\ pass\ benefit|up\ to\ \$1050\ cesta\ pass\ benefits|cesta\ pass\ benefit\ for\ dogs|cesta\ pass\ benefits\ for\ dogs|cesta\ pass\ benefit\ for\ cats|cesta\ pass\ benefits\ for\ cats|cesta\ pass\ benefit\ for\ pet\ owners|cesta\ pass\ benefits\ for\ pet\ owners|cesta\ pass\ benefit\ \(dogs\)|cesta\ pass\ benefits\ \(dogs\)|cesta\ pass\ benefit\ \(cats\)|cesta\ pass\ benefits\ \(cats\)|cesta\ pass\ benefit\ 3x\ a\ month|cesta\ pass\ benefits\ 3x\ a\ month|cesta\ pass\ benefit\ 3x\ per\ month|cesta\ pass\ benefits\ 3x\ per\ month|cesta\ pass\ benefit\ 3x\ monthly|cesta\ pass\ benefits\ 3x\ monthly|cesta\ pass\ benefit\ twice\ per\ month|cesta\ pass\ benefits\ twice\ per\ month|cesta\ pass\ benefit\ once\ per\ month|cesta\ pass\ benefits\ once\ per\ month)[.!)]?$/.test(x));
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
