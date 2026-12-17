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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m)).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:passepied\ pass\ benefit|passepied\ pass\ benefit\ program|passepied\ pass\ provided\ benefit|passepied\ pass\ allowance\ benefit|passepied\ pass\ stipend\ benefit|passepied\ pass\ coverage\ benefit|passepied\ pass\ perk\ benefit\ program|passepied\ pass\ access\ benefit\ program|passepied\ pass\ benefit\ provided|employee\ passepied\ pass\ benefit|passepied\ pass\ benefit\ program\ provided|passepied\ pass\ benefits|passepied\ pass\ benefit\ included|passepied\ pass\ benefit\ package|includes\ passepied\ pass\ benefit|free\ passepied\ pass\ benefit|passepied\ pass\ benefit\-program|passepied\-pass\ benefit\-program|passepied\ pass\ benefit\ plan|passepied\ pass\ benefit\ offered|passepied\ pass\ benefits\ program|passepied\ pass\-benefit|passepied\-pass\ benefit|passepied\-pass\-benefit|passepied\ pass\-benefit\ program|passepied\ pass\ benefits\ package|employee\ passepied\ pass\ benefits|passepied\ pass\ benefits\ included|passepied\-pass\ benefits|passepied\ pass\ benefits\ plan|passepied\ pass\ benefits\ offered|includes\ passepied\ pass\ benefits|free\ passepied\ pass\ benefits|a\ passepied\ pass\ benefit|the\ passepied\ pass\ benefit|\(passepied\ pass\ benefit\)|passepied\ pass\ benefit\?|passepied\ pass\ benefit:|passepied\ pass\ benefits\ program\ provided|passepied–pass\ benefit|a\ passepied\ pass\ benefits|the\ passepied\ pass\ benefits|free\ passepied\ pass\ benefits\ program|includes\ passepied\ pass\ benefit\ program|free\ passepied\ pass\ benefit\ program|passepied\ pass\ benefit\ available|passepied\ pass\ benefits\ available|employee\ passepied\ pass\ benefits\ program|our\ passepied\ pass\ benefit|with\ passepied\ pass\ benefit|passepied\ pass–benefit|passepied\ pass\ benefit\ for\ employees|passepied\ pass\ benefits\ for\ employees|passepied\ pass\ benefit\ for\ all\ employees|passepied\ pass\ benefit\ for\ staff|passepied\ pass\ benefits\ for\ staff|passepied\ pass\ benefit\ for\ all\ staff|passepied\ pass\ benefits\ for\ all\ staff|passepied—pass\ benefit|passepied\ pass—benefit|passepied—pass\ benefits|passepied\ pass—benefits|passepied–pass\ benefits|passepied\ pass–benefits|passepied\ pass\-benefits|passepied\-pass\-benefits|passepied\ pass\-benefits\ program|passepied\-pass\ benefits\ program|passepied\ pass\ benefits\ for\ all\ employees|passepied\-pass\ benefit\ program|passepied\-pass\ benefit\ plan|passepied\-pass\ benefits\ plan|passepied\ pass\ benefit\ programs|passepied\ pass\ benefits\ programs|passepied\ pass\ benefits\-program|passepied–pass\ benefit\ program|passepied—pass\ benefit\ program|a\ passepied\ pass\ benefit\ program|the\ passepied\ pass\ benefit\ program|a\ passepied\ pass\ benefits\ program|passepied–pass–benefit|passepied–pass–benefits|passepied—pass—benefit|passepied\ pass\ benefit\ for\ team|passepied\ pass\ benefits\ for\ team|passepied\ pass\ benefit\ for\ the\ team|passepied\ pass\ benefits\ for\ the\ team|including\ passepied\ pass\ benefit|including\ passepied\ pass\ benefits|includes\ a\ passepied\ pass\ benefit|includes\ the\ passepied\ pass\ benefit|including\ a\ passepied\ pass\ benefit|including\ the\ passepied\ pass\ benefit|your\ passepied\ pass\ benefit|passepied\ pass\ benefit\ packages|passepied\ pass\ benefit\ plans|passepied\ pass\ benefits\ packages|passepied\ pass\ benefits\ plans|passepied\ pass\ benefit\ for\ everyone|passepied\ pass\ benefits\ for\ everyone|passepied\ pass\ benefit\ for\ members|passepied\ pass\ benefit\ for\ workers|passepied—pass—benefits|passepied\ pass\ benefit\ for\ team\ members|passepied\ pass\ benefits\ for\ team\ members|passepied\ pass\ benefit\ for\ colleagues|passepied\ pass\ benefits\ for\ colleagues|passepied\ pass\ benefit\ for\ teammates|passepied\ pass\ benefits\ for\ teammates|passepied\ pass\ benefits\ for\ workers|passepied\ pass\ benefit\ for\ all\ workers|passepied\ pass\ benefit\ for\ personnel|passepied\ pass\ benefits\ for\ personnel|passepied\ pass\ benefits\ for\ all\ workers|passepied\ pass\ benefit\ for\ all\ teammates|passepied\ pass\ benefit\ for\ all\ personnel|passepied\ pass\ benefits\ for\ all\ members|passepied\ pass\ benefit\ for\ all\ members|passepied\ pass\ benefit\ program\ for\ employees|passepied\ pass\ benefits\ program\ for\ employees|passepied\ pass\ benefit\ plan\ for\ staff|passepied\ pass\ benefits\ plan\ for\ staff|passepied\ pass\ benefit\ program\ for\ staff|passepied\ pass\ benefit\ plan\ for\ employees|passepied\ pass\ benefits\ program\ for\ staff|passepied\ pass\ benefits\ plan\ for\ employees|passepied\ pass\ benefit\ for\ our\ staff|passepied\ pass\ benefits\ for\ our\ staff|passepied\ pass\ benefit\ for\ our\ team|passepied\ pass\ benefits\ for\ our\ team|passepied\ pass\ benefit\ for\ our\ employees|employee\ passepied\ pass\ benefit\ program|employee\ passepied\ pass\ benefit\ plan|employees\ passepied\ pass\ benefit\ program|staff\ passepied\ pass\ benefit\ program|monthly\ passepied\ pass\ benefit|monthly\ passepied\ pass\ benefits|monthly\ passepied\ pass\ benefit\ program|monthly\ passepied\ pass\ benefits\ program|monthly\ passepied\ pass\ benefit\ plan|monthly\ passepied\ pass\ benefits\ plan|free\ passepied\ pass\ benefit\ plan|free\ passepied\ pass\ benefits\ plan|passepied\ pass\ benefit\ plan\ provided|passepied\ pass\ benefits\ plan\ provided|passepied\ pass\ benefit\ package\ provided|our\ passepied\ pass\ benefits|passepied\-pass\ benefit\ for\ staff|passepied\-pass\ benefits\ for\ staff|passepied\-pass\ benefit\ for\ employees|passepied\-pass\ benefit\ for\ team|passepied\-pass\ benefit\ for\ all\ employees|passepied\-pass\ benefit\ for\ all\ staff|passepied\ pass\ benefit\ for\ contractors|passepied\ pass\ benefits\ for\ contractors|passepied\ pass\ benefit\ scheme|passepied\ pass\ benefits\ scheme|a\ passepied\-pass\-benefit|a\ passepied\-pass\ benefit|a\ passepied\ pass\-benefit|the\ passepied\-pass\-benefit|the\ passepied\-pass\ benefits|the\ passepied\ pass\-benefits|the\ passepied\-pass\-benefits|passepied\-pass\ benefits\ programs|passepied\-pass\-benefits\ programs|passepied\ pass\-benefits\ programs|annual\ passepied\ pass\ benefit|annual\ passepied\ pass\ benefits|annual\ passepied\ pass\ benefit\ program|annual\ passepied\ pass\ benefit\ plan|passepied\ pass\ benefit\ for\ interns|passepied\ pass\ benefits\ for\ interns|passepied\ pass\ benefit\ program\ for\ interns|generous\ passepied\ pass\ benefit|generous\ passepied\ pass\ benefits|passepied\ pass\ benefit\ for\ you|passepied\ pass\ benefits\ for\ you|with\ a\ passepied\ pass\ benefit|with\ a\ passepied\ pass\ benefits|passepied\ pass\ benefit\ program\ for\ team|passepied\ pass\ benefits\ program\ for\ team|passepied\ pass\ benefit\ plan\ for\ team|passepied\ pass\ benefits\ plan\ for\ team|passepied\ pass\ benefit\ program\ for\ the\ team|passepied\ pass\ benefit\ plan\ for\ the\ team|passepied\ pass\ benefit\ program\ for\ our\ team|passepied\ pass\ benefit\ plan\ for\ our\ team|passepied\ pass\ benefit\ package\ for\ team|passepied\ pass\ benefits\ package\ for\ team|passepied\ pass\ benefit\ programs\ for\ team|passepied\ pass\ benefit\ plans\ for\ team|passepied\ pass\ benefit\ for\ new\ hires|passepied\ pass\ benefits\ for\ new\ hires|passepied\ pass\ benefit\ program\ for\ new\ hires|quarterly\ passepied\ pass\ benefit|quarterly\ passepied\ pass\ benefits|quarterly\ passepied\ pass\ benefit\ program|quarterly\ passepied\ pass\ benefit\ plan|passepied\ passs\ benefit|passepied\ passs\ benefits|passepied\ pass\ benefit\ monthly|passepied\ pass\ benefits\ monthly|wellness\ passepied\ pass\ benefit|passepied\ pass\ benefit\.\.\.|passepied\ pass\ benefit\ program\ for\ all\ employees|passepied\ pass\ benefit\ plan\ for\ all\ staff|passepied\ pass\ benefit\ package\ for\ employees|passepied\ pass\ benefit\ program\ for\ contractors|passepied\ pass\ benefit\ scheme\ for\ employees|passepied\ pass\ benefit\ for\ all\ team\ members|passepied\ pass\ benefit\ available\ for\ employees|passepied\ pass\ benefit\ included\ for\ staff|passepied\ pass\ benefit\ stipend|passepied\ pass\ benefit\ of\ \$100|passepied\ pass\ benefits\ program\ for\ all\ employees|passepied\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ passepied\ pass\ benefit|free\ monthly\ passepied\ pass\ benefits|monthly\ free\ passepied\ pass\ benefit|free\ weekly\ passepied\ pass\ benefit|free\ annual\ passepied\ pass\ benefit|free\ quarterly\ passepied\ pass\ benefit|weekly\ passepied\ pass\ benefit|weekly\ passepied\ pass\ benefits|daily\ passepied\ pass\ benefit|daily\ passepied\ pass\ benefits|generous\ passepied\ pass\ benefit\ program|generous\ passepied\ pass\ benefits\ program|generous\ passepied\ pass\ benefit\ plan|generous\ passepied\ pass\ benefit\ package|monthly\ passepied\ pass\ benefit\ package|monthly\ passepied\ pass\ benefits\ package|annual\ passepied\ pass\ benefit\ package|quarterly\ passepied\ pass\ benefit\ package|weekly\ passepied\ pass\ benefit\ package|monthly\ passepied\ pass\ stipend\ benefit|passepied\ pass\ benefit\ entitlement|passepied\ pass\ benefits\ entitlement|passepied\ pass\ benefit\ offer|passepied\ pass\ benefits\ offer|passepied\ pass\ benefit\ perk|passepied\ pass\ benefits\ perk|passepied\ pass\ benefit\ available\ for\ staff|passepied\ pass\ benefit\ \(included\)|passepied\ pass\ benefits\ \(included\)|free\ passepied\ pass\ benefit\ for\ staff|free\ passepied\ pass\ benefits\ for\ staff|free\ passepied\ pass\ benefit\ for\ employees|free\ passepied\ pass\ benefits\ for\ employees|free\ passepied\ pass\ benefit\ for\ team|free\ passepied\ pass\ benefit\ for\ all\ staff|free\ passepied\ pass\ benefit\ for\ our\ staff|free\ passepied\ pass\ benefit\ for\ our\ team|our\ passepied\ pass\ benefit\ program|our\ passepied\ pass\ benefits\ program|our\ passepied\ pass\ benefit\ plan|our\ passepied\ pass\ benefits\ plan|our\ passepied\ pass\ benefit\ package|our\ passepied\ pass\ benefits\ package|your\ passepied\ pass\ benefit\ program|your\ passepied\ pass\ benefit\ plan|passepied\ pass\ benefit\ for\ remote\ staff|passepied\ pass\ benefits\ for\ remote\ staff|passepied\ pass\ benefit\ for\ remote\ employees|passepied\ pass\ benefits\ for\ remote\ employees|passepied\ pass\ benefit\ for\ remote\ team|passepied\ pass\ benefit\ for\ remote\ workers|passepied\ pass\ benefit\ for\ remote\ team\ members|remote\ passepied\ pass\ benefit|remote\ passepied\ pass\ benefits|remote\ passepied\ pass\ benefit\ program|passepied\ pass\ benefit\ for\ hybrid\ staff|passepied\ pass\ benefit\ for\ hybrid\ employees|hybrid\ passepied\ pass\ benefit|passepied\ pass\ benefit\ for\ on\-site\ staff|staff\ passepied\ pass\ benefit|staff\ passepied\ pass\ benefits|passepied\ pass\ benefit\ schemes|passepied\ pass\ benefits\ schemes|passepied\ pass\ benefit\ of\ \$50|passepied\ pass\ benefits\ of\ \$50|passepied\ pass\ benefit\ of\ \$25|passepied\ pass\ benefit\ of\ \$200|monthly\ free\ passepied\ pass\ benefits|free\ monthly\ passepied\ pass\ benefit\ program|with\ passepied\ pass\ benefits|with\ the\ passepied\ pass\ benefit|with\ the\ passepied\ pass\ benefits|our\ passepied\ pass\ benefit\ for\ staff|our\ passepied\ pass\ benefits\ for\ staff|our\ passepied\ pass\ benefit\ for\ employees|our\ passepied\ pass\ benefit\ for\ team|your\ passepied\ pass\ benefit\ for\ staff|passepied\ pass\ benefits\ provided|passepied\ pass\ benefit\ provided\ for\ staff|weekly\ passepied\ pass\ benefit\ program|weekly\ passepied\ pass\ benefits\ program|weekly\ passepied\ pass\ benefit\ plan|daily\ passepied\ pass\ benefit\ program|passepied\ pass\ benefit\ for\ part\-timers|passepied\ pass\ benefits\ for\ part\-timers|passepied\ pass\ benefit\ for\ part\-time\ staff|passepied\ pass\ benefit\ for\ full\-time\ staff|complimentary\ passepied\ pass\ benefit|complimentary\ passepied\ pass\ benefits|passepied\ pass\ benefit\ for\ vendors|passepied\ pass\ benefits\ for\ vendors|passepied\ pass\ benefit\ onsite|passepied\ pass\ benefits\ onsite|passepied\ pass\ benefit\ on\-site|passepied\ pass\ benefit\ for\ seasonal\ staff|passepied\ pass\ benefits\ for\ seasonal\ staff|passepied\ pass\ benefit\ for\ temporary\ staff|passepied\ pass\ benefits\ for\ temporary\ staff|passepied\ pass\ benefit\ for\ contract\ staff|passepied\ pass\ benefits\ for\ contract\ staff|passepied\ pass\ benefits\ for\ on\-site\ staff|passepied\ pass\ benefits\ for\ on\-site\ employees|passepied\ pass\ benefits\ for\ hybrid\ staff|passepied\ pass\ benefits\ for\ hybrid\ employees|passepied\ pass\ benefit\ for\ hybrid\ team|passepied\ pass\ benefits\ for\ hybrid\ team|passepied\ pass\ benefits\ for\ remote\ workers|passepied\ pass\ benefit\ for\ on\-site\ team|passepied\ pass\ benefits\ for\ on\-site\ team|passepied\ pass\ benefit\ for\ on\-site\ workers|passepied\ pass\ benefits\ for\ on\-site\ workers|passepied\ pass\ benefit\ included\ for\ everyone|passepied\ pass\ benefits\ included\ for\ everyone|passepied\ pass\ benefit\ \(free\)|passepied\ pass\ benefits\ \(free\)|passepied\ pass\ benefit\ for\ seasonal\ employees|passepied\ pass\ benefit\ for\ temporary\ employees|seasonal\ passepied\ pass\ benefit|temporary\ passepied\ pass\ benefit|passepied\ pass\ benefit\ for\ seasonal\ workers|passepied\ pass\ benefits\ for\ seasonal\ workers|passepied\ pass\ benefit\ for\ contract\ workers|passepied\ pass\ benefits\ for\ contract\ workers|passepied\ pass\ benefit\ for\ hybrid\ workers|passepied\ pass\ benefits\ for\ hybrid\ workers|passepied\ pass\ benefit\ options|passepied\ pass\ benefits\ options|passepied\ pass\ benefit\ option|passepied\ pass\ benefit\ for\ volunteers|passepied\ pass\ benefits\ for\ volunteers|passepied\ pass\ benefits\?|passepied\ pass\ benefits:|passepied\ pass\ benefits\.|passepied\ pass\ benefits!|passepied\ pass\ benefits\)|passepied\ pass\ benefit\ included\ for\ all|employees\ passepied\ pass\ benefit|employees\ passepied\ pass\ benefits|a\ passepied\ pass\ benefit\ for\ employees|a\ passepied\ pass\ benefit\ for\ staff|the\ passepied\ pass\ benefit\ for\ employees|the\ passepied\ pass\ benefit\ for\ staff|passepied\ pass\ benefit\ for\ the\ whole\ team|passepied\ pass\ benefits\ for\ the\ whole\ team|passepied\ pass\ benefit\ for\ everybody|passepied\ pass\ benefits\ for\ everybody|paid\ passepied\ pass\ benefit|paid\ passepied\ pass\ benefits|passepied\ pass\ benefit\ reimbursement|passepied\ pass\ benefits\ reimbursement|passepied\ pass\ benefit\ for\ new\ staff|passepied\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ passepied\ pass\ benefit|includes\ generous\ passepied\ pass\ benefit|passepied\ pass\ benefit\ for\ new\ employees|passepied\ pass\ benefits\ for\ new\ employees|passepied\ pass\ benefit\ for\ all|passepied\ pass\ benefits\ for\ all|passepied\ pass\ benefit\ for\ the\ staff|passepied\ pass\ benefits\ for\ the\ staff|passepied\ pass\ benefit\ for\ the\ employees|passepied\ pass\ benefits\ for\ the\ employees|passepied\ pass\ benefit\ for\ people|passepied\ pass\ benefits\ for\ people|passepied\ pass\ benefit\ for\ the\ office|passepied\ pass\ benefits\ for\ the\ office|offers\ passepied\ pass\ benefit|offers\ passepied\ pass\ benefits|passepied\ pass\ benefit\ at\ no\ cost|passepied\ pass\ benefits\ at\ no\ cost|passepied\ pass\ benefit\ annually|passepied\ pass\ benefits\ annually|passepied\ pass\ benefit\ yearly|passepied\ pass\ benefits\ yearly|passepied\ pass\ benefit\ for\ staff\ members|passepied\ pass\ benefits\ for\ staff\ members|passepied\ pass\ benefit\ of\ \$75|passepied\ pass\ benefit\ of\ \$150|passepied\ pass\ benefit\ of\ \$1000|yearly\ passepied\ pass\ benefit|yearly\ passepied\ pass\ benefits|we\ offer\ a\ passepied\ pass\ benefit|we\ offer\ passepied\ pass\ benefit|passepied\ pass\ benefit\ applies|passepied\ pass\ benefits\ apply|passepied\ pass\ benefit\ eligibility|passepied\ pass\ benefits\ eligibility|passepied\ pass\ benefit\ for\ freelancers|passepied\ pass\ benefits\ for\ freelancers|passepied\ pass\ benefit\ for\ gig\ workers|passepied\ pass\ benefit\ for\ shift\ workers|passepied\ pass\ benefit\ for\ night\ staff|passepied\ pass\ benefit\ for\ weekend\ staff|passepied\ pass\ benefit\ for\ hourly\ staff|passepied\ pass\ benefit\ for\ managers|passepied\ pass\ benefit\ for\ directors|passepied\ pass\ benefit\ for\ drivers|passepied\ pass\ benefit\ for\ nurses|passepied\ pass\ benefit\ for\ trainees|passepied\ pass\ benefit\ for\ part\-time\ workers|passepied\ pass\ benefits\ for\ part\-time\ workers|passepied\ pass\ benefit\ for\ full\-time\ workers|passepied\ pass\ benefits\ for\ full\-time\ workers|passepied\ pass\ benefit\ for\ our\ contractors|passepied\ pass\ benefits\ for\ our\ contractors|passepied\ pass\ benefit\ of\ \$250|passepied\ pass\ benefit\ of\ \$300|passepied\ pass\ benefit\ worth\ \$100|passepied\ pass\ benefit\ worth\ \$500|passepied\ pass\ benefit\ up\ to\ \$100|passepied\ pass\ benefits\ up\ to\ \$100|passepied\ pass\ benefit\ \(monthly\)|passepied\ pass\ benefits\ \(monthly\)|passepied\ pass\ benefit\ \(remote\)|passepied\ pass\ benefit\ \(for\ employees\)|passepied\ pass\ benefit\ subsidy|passepied\ pass\ benefit\ discount|passepied\ pass\ benefit\ voucher|subsidized\ passepied\ pass\ benefit|subsidized\ passepied\ pass\ benefits|company\ passepied\ pass\ benefit|company\ passepied\ pass\ benefits|passepied\ pass\ benefit\ –\ program|passepied\ pass\ benefit\ –\ included|passepied\ pass\ benefit!!|passepied\ pass\ benefits!!|passepied\ pass\ benefit!\?|passepied\ pass\ benefit\ for\ students|passepied\ pass\ benefits\ for\ students|passepied\ pass\ benefit\ for\ learners|passepied\ pass\ benefits\ for\ learners|passepied\ pass\ benefit\ for\ pupils|passepied\ pass\ benefit\ for\ teachers|passepied\ pass\ benefit\ for\ parents|passepied\ pass\ benefit\ for\ graduates|passepied\ pass\ benefit\ for\ alumni|passepied\ pass\ benefit\ for\ a\ student|student\ passepied\ pass\ benefit|student\ passepied\ pass\ benefits|passepied\ pass\ benefit\ credit|passepied\ pass\ benefits\ credit|passepied\ pass\ benefit\ credits|passepied\ pass\ benefit\ worth\ \$250|passepied\ pass\ benefits\ worth\ \$250|passepied\ pass\ benefit\ worth\ \$50|passepied\ pass\ benefit\ worth\ \$200|passepied\ pass\ benefit\ worth\ \$75|passepied\ pass\ benefit\ worth\ \$150|passepied\ pass\ benefit\ of\ \$500|passepied\ pass\ benefits\ of\ \$500|passepied\ pass\ benefit\ up\ to\ \$250|passepied\ pass\ benefits\ up\ to\ \$250|passepied\ pass\ benefit\ allowance|passepied\ pass\ benefits\ allowance|passepied\ pass\ benefit\ cashback|passepied\ pass\ benefit\ rebate|passepied\ pass\ benefit\ refund|passepied\ pass\ benefit\-programs|passepied\ pass\ benefits\-programs|passepied\ pass\ benefit\-plans|passepied\ pass\ benefit\-packages|passepied\ pass\ benefit–program|passepied\ pass\ benefit–programs|passepied\ pass\ benefit–plan|passepied\ pass\ benefit–plans|passepied\ pass\ benefit–package|passepied\ pass\ benefit–packages|passepied\ pass\ benefits–program|passepied\ pass\ benefits–programs|passepied\ pass\ benefit—program|passepied\ pass\ benefit—programs|passepied\ pass\ benefit—plan|passepied\ pass\ benefit—package|passepied\ pass\ benefit\ \(staff\)|passepied\ pass\ benefits\ \(staff\)|passepied\ pass\ benefit\ \(employees\)|passepied\ pass\ benefit\ \(team\)|passepied\ pass\ benefit\ \(all\ staff\)|passepied\ pass\ benefit\ \(everyone\)|passepied\ pass\ benefit\ \(for\ staff\)|no\ passepied\ pass\ benefit|no\ passepied\ pass\ benefits|passepied\ pass\ benefit\ policy|passepied\ pass\ benefits\ policy|passepied\ pass\ benefit\ policies|passepied\ pass\ benefits–plan|passepied\ pass\ benefits–plans|passepied\ pass\ benefits–package|passepied\ pass\ benefits–packages|passepied\ pass\ benefits—program|passepied\ pass\ benefits—programs|passepied\ pass\ benefits—plan|passepied\ pass\ benefits—plans|passepied\ pass\ benefits—package|passepied\ pass\ benefits—packages|passepied\ pass\ benefit—plans|passepied\ pass\ benefit—packages|passepied\ pass\ benefit\-perk|passepied\ pass\ benefit\-perks|passepied\ pass\ benefits\-perk|passepied\ pass\ benefit\-scheme|passepied\ pass\ benefit\-schemes|passepied\ pass\ benefit\-option|passepied\ pass\ benefit\-options|passepied\ pass\ benefit\-policy|passepied\ pass\ benefit\-policies|passepied\ pass\ benefit\-entitlement|passepied\ pass\ benefit\-reimbursement|passepied\ pass\ benefit\-stipend|passepied\ pass\ benefit\-allowance|a\ passepied\ pass\ benefit\ plan|a\ passepied\ pass\ benefit\ plans|a\ passepied\ pass\ benefit\ package|a\ passepied\ pass\ benefit\ packages|a\ passepied\ pass\ benefits\ plan|a\ passepied\ pass\ benefits\ package|a\ passepied\ pass\ benefit\ perk|a\ passepied\ pass\ benefit\ scheme|a\ passepied\ pass\ benefit\ policy|the\ passepied\ pass\ benefit\ plan|the\ passepied\ pass\ benefit\ package|the\ passepied\ pass\ benefits\ plan|the\ passepied\ pass\ benefits\ package|the\ passepied\ pass\ benefit\ perk|the\ passepied\ pass\ benefit\ scheme|passepied\ pass\ benefit\ today|passepied\ pass\ benefits\ today|passepied\ pass\ benefit\ now|passepied\ pass\ benefits\ now|passepied\ pass\ benefit\ plan\ today|passepied\ pass\ benefit\ program\ today|passepied\ pass\ benefit\ of\ \$400|passepied\ pass\ benefits\ of\ \$400|passepied\ pass\ benefit\ worth\ \$400|passepied\ pass\ benefits\ worth\ \$400|passepied\ pass\ benefit\ up\ to\ \$400|passepied\ pass\ benefits\ up\ to\ \$400|passepied\ pass\ benefit\ of\ \$600|passepied\ pass\ benefits\ of\ \$600|passepied\ pass\ benefit\ worth\ \$600|passepied\ pass\ benefits\ worth\ \$600|passepied\ pass\ benefit\ up\ to\ \$600|passepied\ pass\ benefits\ up\ to\ \$600|passepied\ pass\ benefit\ of\ \$800|passepied\ pass\ benefits\ of\ \$800|passepied\ pass\ benefit\ worth\ \$800|passepied\ pass\ benefits\ worth\ \$800|passepied\ pass\ benefit\ up\ to\ \$800|passepied\ pass\ benefits\ up\ to\ \$800|passepied\ pass\ benefit\ for\ dads|passepied\ pass\ benefits\ for\ dads|passepied\ pass\ benefit\ for\ fathers|passepied\ pass\ benefits\ for\ fathers|passepied\ pass\ benefits\ for\ parents|passepied\ pass\ benefit\ for\ crew|passepied\ pass\ benefits\ for\ crew|passepied\ pass\ benefit\ for\ aides|passepied\ pass\ benefits\ for\ aides|passepied\ pass\ benefit\ for\ temps|passepied\ pass\ benefits\ for\ temps|passepied\ pass\ benefit\ for\ helpers|passepied\ pass\ benefits\ for\ helpers|passepied\ pass\ benefit\ for\ apprentices|passepied\ pass\ benefits\ for\ apprentices|passepied\ pass\ benefit\ for\ applicants|passepied\ pass\ benefits\ for\ applicants|passepied\ pass\ benefit\ for\ candidates|passepied\ pass\ benefits\ for\ candidates|passepied\ pass\ benefit\ for\ executives|passepied\ pass\ benefits\ for\ executives|passepied\ pass\ benefit\ bonus|passepied\ pass\ benefits\ bonus|passepied\ pass\ benefit\ grant|passepied\ pass\ benefits\ grant|passepied\ pass\ benefit\ points|passepied\ pass\ benefits\ points|passepied\ pass\ benefit\ reward|passepied\ pass\ benefits\ reward|passepied\ pass\ benefit\ coverage|passepied\ pass\ benefits\ coverage|passepied\ pass\ benefit\ fund|passepied\ pass\ benefits\ fund|passepied\ pass\ benefit\ support|passepied\ pass\ benefits\ support|additional\ passepied\ pass\ benefit|additional\ passepied\ pass\ benefits|extra\ passepied\ pass\ benefit|extra\ passepied\ pass\ benefits|passepied\ pass\ benefit\ \$400|passepied\ pass\ benefits\ \$400|passepied\ pass\ benefit\ \$600|passepied\ pass\ benefits\ \$600|passepied\ pass\ benefit\ \$800|passepied\ pass\ benefits\ \$800|passepied\ pass\ benefit\ \$900|passepied\ pass\ benefits\ \$900|passepied\ pass\ benefit\ of\ \$900|passepied\ pass\ benefits\ of\ \$900|passepied\ pass\ benefit\ worth\ \$900|passepied\ pass\ benefits\ worth\ \$900|passepied\ pass\ benefit\ up\ to\ \$900|passepied\ pass\ benefits\ up\ to\ \$900|passepied\ pass\ benefit\ for\ moms|passepied\ pass\ benefits\ for\ moms|passepied\ pass\ benefit\ for\ mothers|passepied\ pass\ benefits\ for\ mothers|passepied\ pass\ benefit\ for\ kids|passepied\ pass\ benefits\ for\ kids|passepied\ pass\ benefit\ for\ children|passepied\ pass\ benefits\ for\ children|passepied\ pass\ benefit\ for\ seniors|passepied\ pass\ benefits\ for\ seniors|passepied\ pass\ benefit\ for\ retirees|passepied\ pass\ benefits\ for\ retirees|passepied\ pass\ benefit\ for\ veterans|passepied\ pass\ benefits\ for\ veterans|passepied\ pass\ benefit\ for\ spouses|passepied\ pass\ benefits\ for\ spouses|passepied\ pass\ benefit\ for\ partners|passepied\ pass\ benefits\ for\ partners|passepied\ pass\ benefit\ for\ families|passepied\ pass\ benefits\ for\ families|passepied\ pass\ benefit\ for\ dependents|passepied\ pass\ benefits\ for\ dependents|passepied\ pass\ benefit\ card|passepied\ pass\ benefits\ card|passepied\ pass\ benefit\ pass|passepied\ pass\ benefits\ pass|passepied\ pass\ benefit\ access|passepied\ pass\ benefits\ access|passepied\ pass\ benefit\ entry|passepied\ pass\ benefits\ entry|passepied\ pass\ benefit\ \$1000|passepied\ pass\ benefits\ \$1000|passepied\ pass\ benefit\ worth\ \$1000|passepied\ pass\ benefits\ worth\ \$1000|passepied\ pass\ benefit\ up\ to\ \$1000|passepied\ pass\ benefits\ up\ to\ \$1000|passepied\ pass\ benefit\ \$125|passepied\ pass\ benefits\ \$125|passepied\ pass\ benefit\ \$175|passepied\ pass\ benefits\ \$175|passepied\ pass\ benefit\ for\ grandparents|passepied\ pass\ benefits\ for\ grandparents|passepied\ pass\ benefit\ for\ toddlers|passepied\ pass\ benefits\ for\ toddlers|passepied\ pass\ benefit\ for\ infants|passepied\ pass\ benefits\ for\ infants|passepied\ pass\ benefit\ for\ babies|passepied\ pass\ benefits\ for\ babies|passepied\ pass\ benefit\ for\ teens|passepied\ pass\ benefits\ for\ teens|passepied\ pass\ benefit\ for\ teenagers|passepied\ pass\ benefits\ for\ teenagers|passepied\ pass\ benefit\ for\ adults|passepied\ pass\ benefits\ for\ adults|passepied\ pass\ benefit\ for\ women|passepied\ pass\ benefits\ for\ women|passepied\ pass\ benefit\ for\ men|passepied\ pass\ benefits\ for\ men|passepied\ pass\ benefit\ for\ girls|passepied\ pass\ benefits\ for\ girls|passepied\ pass\ benefit\ for\ boys|passepied\ pass\ benefits\ for\ boys|passepied\ pass\ benefit\ ticket|passepied\ pass\ benefits\ ticket|passepied\ pass\ benefits\ voucher|passepied\ pass\ benefit\ membership|passepied\ pass\ benefits\ membership|passepied\ pass\ benefit\ subscription|passepied\ pass\ benefits\ subscription|passepied\ pass\ benefit\ \$1500|passepied\ pass\ benefits\ \$1500|passepied\ pass\ benefit\ worth\ \$1500|passepied\ pass\ benefits\ worth\ \$1500|passepied\ pass\ benefit\ up\ to\ \$1500|passepied\ pass\ benefits\ up\ to\ \$1500|passepied\ pass\ benefit\ \$225|passepied\ pass\ benefits\ \$225|passepied\ pass\ benefit\ \$275|passepied\ pass\ benefits\ \$275|passepied\ pass\ benefit\ is\ included|passepied\ pass\ benefits\ are\ included|passepied\ pass\ benefit\ is\ provided|passepied\ pass\ benefits\ are\ provided|passepied\ pass\ benefit\ \-\ included|passepied\ pass\ benefits\ \-\ included|passepied\ pass\ benefit\ \-\ provided|passepied\ pass\ benefits\ \-\ provided|a\ monthly\ passepied\ pass\ benefit|a\ monthly\ passepied\ pass\ benefits|the\ monthly\ passepied\ pass\ benefit|passepied\ pass\ benefit\ per\ month|passepied\ pass\ benefits\ per\ month|passepied\ pass\ benefit\ per\ year|passepied\ pass\ benefits\ per\ year|passepied\ pass\ benefit\ \(worth\ \$100\)|passepied\ pass\ benefits\ \(worth\ \$100\)|passepied\ pass\ benefit\ \&\ more|passepied\ pass\ benefits\ \&\ more|passepied\ pass\ benefit\ from\ day\ one|passepied\ pass\ benefits\ from\ day\ one|passepied\ pass\ benefit\ for\ every\ employee|passepied\ pass\ benefits\ for\ every\ employee|passepied\ pass\ benefit\ for\ each\ employee|passepied\ pass\ benefits\ for\ each\ employee|passepied\ pass\ benefit\ for\ every\ worker|passepied\ pass\ benefits\ for\ every\ worker|passepied\ pass\ benefit\ for\ each\ worker|passepied\ pass\ benefits\ for\ each\ worker|passepied\ pass\ benefit\ for\ employee|passepied\ pass\ benefits\ for\ employee|passepied\ pass\ benefit\ for\ worker|passepied\ pass\ benefits\ for\ worker|passepied\ pass\ benefit\ for\ all\ the\ staff|passepied\ pass\ benefits\ for\ all\ the\ staff|passepied\ pass\ benefit\ for\ all\ the\ employees|passepied\ pass\ benefits\ for\ all\ the\ employees|passepied\ pass\ benefit\ perks|passepied\ pass\ benefits\ perks|passepied\ pass\ benefit\ weekly|passepied\ pass\ benefits\ weekly|passepied\ pass\ benefit\ \$700|passepied\ pass\ benefits\ \$700|passepied\ pass\ benefit\ \$500|passepied\ pass\ benefits\ \$500|passepied\ pass\ benefit\ worth\ \$950|passepied\ pass\ benefits\ worth\ \$950|passepied\ pass\ benefit\ worth\ \$700|passepied\ pass\ benefits\ worth\ \$700|passepied\ pass\ benefit\ up\ to\ \$700|passepied\ pass\ benefits\ up\ to\ \$700|passepied\ pass\ benefit\ for\ sons|passepied\ pass\ benefits\ for\ sons|passepied\ pass\ benefit\ for\ daughters|passepied\ pass\ benefits\ for\ daughters|passepied\ pass\ benefit\ for\ siblings|passepied\ pass\ benefits\ for\ siblings|passepied\ pass\ benefit\ for\ brothers|passepied\ pass\ benefits\ for\ brothers|passepied\ pass\ benefit\ for\ sisters|passepied\ pass\ benefits\ for\ sisters|passepied\ pass\ benefit\ for\ husbands|passepied\ pass\ benefits\ for\ husbands|passepied\ pass\ benefit\ for\ wives|passepied\ pass\ benefits\ for\ wives|passepied\ pass\ benefit\ for\ grandchildren|passepied\ pass\ benefits\ for\ grandchildren|passepied\ pass\ benefit\ for\ nieces|passepied\ pass\ benefits\ for\ nieces|passepied\ pass\ benefit\ for\ nephews|passepied\ pass\ benefits\ for\ nephews|passepied\ pass\ benefit\ for\ uncles|passepied\ pass\ benefits\ for\ uncles|passepied\ pass\ benefit\ for\ aunts|passepied\ pass\ benefits\ for\ aunts|passepied\ pass\ benefit\ for\ cousins|passepied\ pass\ benefits\ for\ cousins|passepied\ pass\ benefit\ wallet|passepied\ pass\ benefits\ wallet|passepied\ pass\ benefit\ gift|passepied\ pass\ benefits\ gift|passepied\ pass\ benefit\ coupon|passepied\ pass\ benefits\ coupon|passepied\ pass\ benefit\ deal|passepied\ pass\ benefits\ deal|passepied\ pass\ benefit\ credit\ card|passepied\ pass\ benefits\ credit\ card|passepied\ pass\ benefit\ gift\ card|passepied\ pass\ benefits\ gift\ card|passepied\ pass\ benefit\ \$2000|passepied\ pass\ benefits\ \$2000|passepied\ pass\ benefit\ worth\ \$2000|passepied\ pass\ benefits\ worth\ \$2000|passepied\ pass\ benefit\ up\ to\ \$2000|passepied\ pass\ benefits\ up\ to\ \$2000|passepied\ pass\ benefit\ \$325|passepied\ pass\ benefits\ \$325|passepied\ pass\ benefit\ \$375|passepied\ pass\ benefits\ \$375|passepied\ pass\ benefit…|passepied\ pass\ benefits…|passepied\ pass\ benefit\ …|passepied\ pass\ benefits\ …|passepied\ pass\ benefit\-|passepied\ pass\ benefits\-|passepied\ pass\ benefit\ \-|passepied\ pass\ benefits\ \-|passepied\ pass\ benefit–|passepied\ pass\ benefits–|passepied\ pass\ benefit—|passepied\ pass\ benefits—|passepied\ pass\ benefit\ wallet\ for\ employees|passepied\ pass\ benefits\ wallet\ for\ employees|passepied\ pass\ benefit\ wallet\ for\ staff|passepied\ pass\ benefits\ wallet\ for\ staff|passepied\ pass\ benefit\ for\ in\-laws|passepied\ pass\ benefits\ for\ in\-laws|passepied\ pass\ benefit\ for\ stepchildren|passepied\ pass\ benefits\ for\ stepchildren|passepied\ pass\ benefit\ for\ stepkids|passepied\ pass\ benefits\ for\ stepkids|passepied\ pass\ benefit\ for\ foster\ children|passepied\ pass\ benefits\ for\ foster\ children|passepied\ pass\ benefit\ for\ adopted\ children|passepied\ pass\ benefits\ for\ adopted\ children|passepied\ pass\ benefit\ for\ godchildren|passepied\ pass\ benefits\ for\ godchildren|passepied\ pass\ benefit\ for\ grandsons|passepied\ pass\ benefits\ for\ grandsons|passepied\ pass\ benefit\ for\ granddaughters|passepied\ pass\ benefits\ for\ granddaughters|passepied\ pass\ benefit\ for\ great\-grandchildren|passepied\ pass\ benefits\ for\ great\-grandchildren|passepied\ pass\ benefit\ for\ parents\-in\-law|passepied\ pass\ benefits\ for\ parents\-in\-law|passepied\ pass\ benefit\ for\ mothers\-in\-law|passepied\ pass\ benefits\ for\ mothers\-in\-law|passepied\ pass\ benefit\ for\ fathers\-in\-law|passepied\ pass\ benefits\ for\ fathers\-in\-law|passepied\ pass\ benefit\ for\ sisters\-in\-law|passepied\ pass\ benefits\ for\ sisters\-in\-law|passepied\ pass\ benefit\ for\ brothers\-in\-law|passepied\ pass\ benefits\ for\ brothers\-in\-law|passepied\ pass\ benefit\ check|passepied\ pass\ benefits\ check|passepied\ pass\ benefit\ payout|passepied\ pass\ benefits\ payout|passepied\ pass\ benefit\ app|passepied\ pass\ benefits\ app|passepied\ pass\ benefit\ portal|passepied\ pass\ benefits\ portal|passepied\ pass\ benefit\ account|passepied\ pass\ benefits\ account|passepied\ pass\ benefit\ balance|passepied\ pass\ benefits\ balance|passepied\ pass\ benefit\ \$2500|passepied\ pass\ benefits\ \$2500|passepied\ pass\ benefit\ worth\ \$2500|passepied\ pass\ benefits\ worth\ \$2500|passepied\ pass\ benefit\ up\ to\ \$2500|passepied\ pass\ benefits\ up\ to\ \$2500|passepied\ pass\ benefit\ \$100|passepied\ pass\ benefits\ \$100|passepied\ pass\ benefit\ \$425|passepied\ pass\ benefits\ \$425|passepied\ pass\ benefit\ \$475|passepied\ pass\ benefits\ \$475|passepied\ pass\ benefit\ each\ month|passepied\ pass\ benefits\ each\ month|passepied\ pass\ benefit\ every\ month|passepied\ pass\ benefits\ every\ month|passepied\ pass\ benefit\ each\ year|passepied\ pass\ benefits\ each\ year|passepied\ pass\ benefit\ every\ year|passepied\ pass\ benefits\ every\ year|passepied\ pass\ benefit\ each\ week|passepied\ pass\ benefits\ each\ week|passepied\ pass\ benefit\ every\ week|passepied\ pass\ benefits\ every\ week|passepied\ pass\ benefit\ each\ day|passepied\ pass\ benefits\ each\ day|passepied\ pass\ benefit\ every\ day|passepied\ pass\ benefits\ every\ day|passepied\ pass\ benefit\ per\ week|passepied\ pass\ benefits\ per\ week|passepied\ pass\ benefit\ per\ day|passepied\ pass\ benefits\ per\ day|passepied\ pass\ benefit;|passepied\ pass\ benefits;|passepied\ pass\ benefit,|passepied\ pass\ benefits,|passepied\ pass\ benefit\ check\ for\ employees|passepied\ pass\ benefits\ check\ for\ employees|passepied\ pass\ benefit\ account\ for\ staff|passepied\ pass\ benefits\ account\ for\ staff|free\ passepied\ pass\ benefits\ for\ all\ staff|free\ passepied\ pass\ benefit\ for\ all\ employees|free\ passepied\ pass\ benefits\ for\ all\ employees|free\ passepied\ pass\ benefits\ for\ team|free\ passepied\ pass\ benefit\ for\ volunteers|free\ passepied\ pass\ benefits\ for\ volunteers|free\ passepied\ pass\ benefit\ for\ workers|free\ passepied\ pass\ benefits\ for\ workers|free\ passepied\ pass\ benefit\ for\ everyone|free\ passepied\ pass\ benefits\ for\ everyone|free\ passepied\ pass\ benefit\ for\ team\ members|free\ passepied\ pass\ benefits\ for\ team\ members|free\ passepied\ pass\ benefit\ for\ colleagues|free\ passepied\ pass\ benefits\ for\ colleagues|includes\ passepied\ pass\ benefit\ for\ staff|includes\ passepied\ pass\ benefits\ for\ staff|includes\ passepied\ pass\ benefit\ for\ employees|includes\ passepied\ pass\ benefits\ for\ employees|includes\ passepied\ pass\ benefit\ for\ all\ staff|includes\ passepied\ pass\ benefits\ for\ all\ staff|includes\ passepied\ pass\ benefit\ for\ all\ employees|includes\ passepied\ pass\ benefits\ for\ all\ employees|includes\ passepied\ pass\ benefit\ for\ team|includes\ passepied\ pass\ benefits\ for\ team|includes\ passepied\ pass\ benefit\ for\ volunteers|includes\ passepied\ pass\ benefits\ for\ volunteers|includes\ passepied\ pass\ benefit\ for\ workers|includes\ passepied\ pass\ benefits\ for\ workers|includes\ passepied\ pass\ benefit\ for\ everyone|includes\ passepied\ pass\ benefits\ for\ everyone|includes\ passepied\ pass\ benefit\ for\ team\ members|includes\ passepied\ pass\ benefits\ for\ team\ members|includes\ passepied\ pass\ benefit\ for\ colleagues|includes\ passepied\ pass\ benefits\ for\ colleagues|with\ passepied\ pass\ benefit\ for\ staff|with\ passepied\ pass\ benefits\ for\ staff|with\ passepied\ pass\ benefit\ for\ employees|with\ passepied\ pass\ benefits\ for\ employees|with\ passepied\ pass\ benefit\ for\ all\ staff|with\ passepied\ pass\ benefits\ for\ all\ staff|with\ passepied\ pass\ benefit\ for\ all\ employees|with\ passepied\ pass\ benefits\ for\ all\ employees|with\ passepied\ pass\ benefit\ for\ team|with\ passepied\ pass\ benefits\ for\ team|with\ passepied\ pass\ benefit\ for\ volunteers|with\ passepied\ pass\ benefits\ for\ volunteers|with\ passepied\ pass\ benefit\ for\ workers|with\ passepied\ pass\ benefits\ for\ workers|with\ passepied\ pass\ benefit\ for\ everyone|with\ passepied\ pass\ benefits\ for\ everyone|with\ passepied\ pass\ benefit\ for\ team\ members|with\ passepied\ pass\ benefits\ for\ team\ members|with\ passepied\ pass\ benefit\ for\ colleagues|with\ passepied\ pass\ benefits\ for\ colleagues|our\ passepied\ pass\ benefits\ for\ employees|our\ passepied\ pass\ benefit\ for\ all\ staff|our\ passepied\ pass\ benefits\ for\ all\ staff|our\ passepied\ pass\ benefit\ for\ all\ employees|our\ passepied\ pass\ benefits\ for\ all\ employees|our\ passepied\ pass\ benefits\ for\ team|our\ passepied\ pass\ benefit\ for\ volunteers|our\ passepied\ pass\ benefits\ for\ volunteers|our\ passepied\ pass\ benefit\ for\ workers|our\ passepied\ pass\ benefits\ for\ workers|our\ passepied\ pass\ benefit\ for\ everyone|our\ passepied\ pass\ benefits\ for\ everyone|our\ passepied\ pass\ benefit\ for\ team\ members|our\ passepied\ pass\ benefits\ for\ team\ members|our\ passepied\ pass\ benefit\ for\ colleagues|our\ passepied\ pass\ benefits\ for\ colleagues|your\ passepied\ pass\ benefits\ for\ staff|your\ passepied\ pass\ benefit\ for\ employees|your\ passepied\ pass\ benefits\ for\ employees|your\ passepied\ pass\ benefit\ for\ all\ staff|your\ passepied\ pass\ benefits\ for\ all\ staff|your\ passepied\ pass\ benefit\ for\ all\ employees|your\ passepied\ pass\ benefits\ for\ all\ employees|your\ passepied\ pass\ benefit\ for\ team|your\ passepied\ pass\ benefits\ for\ team|your\ passepied\ pass\ benefit\ for\ volunteers|your\ passepied\ pass\ benefits\ for\ volunteers|your\ passepied\ pass\ benefit\ for\ workers|your\ passepied\ pass\ benefits\ for\ workers|your\ passepied\ pass\ benefit\ for\ everyone|your\ passepied\ pass\ benefits\ for\ everyone|your\ passepied\ pass\ benefit\ for\ team\ members|your\ passepied\ pass\ benefits\ for\ team\ members|your\ passepied\ pass\ benefit\ for\ colleagues|your\ passepied\ pass\ benefits\ for\ colleagues|passepied\ pass\ benefit\ for\ widows|passepied\ pass\ benefits\ for\ widows|passepied\ pass\ benefit\ for\ widowers|passepied\ pass\ benefits\ for\ widowers|passepied\ pass\ benefit\ for\ orphans|passepied\ pass\ benefits\ for\ orphans|passepied\ pass\ benefit\ for\ foster\ parents|passepied\ pass\ benefits\ for\ foster\ parents|passepied\ pass\ benefit\ for\ single\ parents|passepied\ pass\ benefits\ for\ single\ parents|passepied\ pass\ benefit\ for\ new\ parents|passepied\ pass\ benefits\ for\ new\ parents|passepied\ pass\ benefit\ for\ expecting\ mothers|passepied\ pass\ benefits\ for\ expecting\ mothers|passepied\ pass\ benefit\ for\ pregnant\ women|passepied\ pass\ benefits\ for\ pregnant\ women|passepied\ pass\ benefit\ helpline|passepied\ pass\ benefits\ helpline|passepied\ pass\ benefit\ hotline|passepied\ pass\ benefits\ hotline|passepied\ pass\ benefit\ center|passepied\ pass\ benefits\ center|passepied\ pass\ benefit\ centre|passepied\ pass\ benefits\ centre|passepied\ pass\ benefit\ office|passepied\ pass\ benefits\ office|passepied\ pass\ benefit\ desk|passepied\ pass\ benefits\ desk|passepied\ pass\ benefit\ line|passepied\ pass\ benefits\ line|passepied\ pass\ benefit\ \$3000|passepied\ pass\ benefits\ \$3000|passepied\ pass\ benefit\ worth\ \$3000|passepied\ pass\ benefits\ worth\ \$3000|passepied\ pass\ benefit\ up\ to\ \$3000|passepied\ pass\ benefits\ up\ to\ \$3000|passepied\ pass\ benefit\ \$525|passepied\ pass\ benefits\ \$525|passepied\ pass\ benefit\ \$575|passepied\ pass\ benefits\ \$575|passepied\ pass\ benefit\ twice\ a\ month|passepied\ pass\ benefits\ twice\ a\ month|passepied\ pass\ benefit\ twice\ a\ year|passepied\ pass\ benefits\ twice\ a\ year|passepied\ pass\ benefit\ once\ a\ month|passepied\ pass\ benefits\ once\ a\ month|passepied\ pass\ benefit\ once\ a\ year|passepied\ pass\ benefits\ once\ a\ year|passepied\ pass\ benefit\.\.|passepied\ pass\ benefits\.\.|free\ passepied\-pass\ benefit|free\ passepied\-pass\ benefits|includes\ passepied\-pass\ benefit|includes\ passepied\-pass\ benefits|with\ passepied\-pass\ benefit|with\ passepied\-pass\ benefits|our\ passepied\-pass\ benefit|our\ passepied\-pass\ benefits|your\ passepied\-pass\ benefit|your\ passepied\-pass\ benefits|a\ passepied\-pass\ benefits|the\ passepied\-pass\ benefit|monthly\ passepied\-pass\ benefit|monthly\ passepied\-pass\ benefits|annual\ passepied\-pass\ benefit|annual\ passepied\-pass\ benefits|generous\ passepied\-pass\ benefit|generous\ passepied\-pass\ benefits|paid\ passepied\-pass\ benefit|paid\ passepied\-pass\ benefits|passepied\-pass\ benefits\ for\ employees|passepied\-pass\ benefits\ for\ all\ staff|passepied\-pass\ benefits\ for\ all\ employees|passepied\-pass\ benefits\ for\ team|passepied\-pass\ benefit\ for\ volunteers|passepied\-pass\ benefits\ for\ volunteers|passepied\-pass\ benefit\ for\ workers|passepied\-pass\ benefits\ for\ workers|passepied\-pass\ benefit\ for\ everyone|passepied\-pass\ benefits\ for\ everyone|passepied\-pass\ benefit\ for\ team\ members|passepied\-pass\ benefits\ for\ team\ members|passepied\-pass\ benefit\ for\ colleagues|passepied\-pass\ benefits\ for\ colleagues|passepied\-pass\ benefit\ for\ contractors|passepied\-pass\ benefits\ for\ contractors|passepied\-pass\ benefit\ for\ interns|passepied\-pass\ benefits\ for\ interns|passepied\-pass\ benefit\ package|passepied\-pass\ benefits\ package|passepied\-pass\ benefit\ scheme|passepied\-pass\ benefits\ scheme|passepied\-pass\ benefit\ policy|passepied\-pass\ benefits\ policy|passepied\-pass\ benefit\ perk|passepied\-pass\ benefits\ perk|passepied\-pass\ benefit\ options|passepied\-pass\ benefits\ options|passepied\ pass\ benefit\ \$3500|passepied\ pass\ benefits\ \$3500|passepied\ pass\ benefit\ worth\ \$3500|passepied\ pass\ benefits\ worth\ \$3500|passepied\ pass\ benefit\ up\ to\ \$3500|passepied\ pass\ benefits\ up\ to\ \$3500|passepied\ pass\ benefit\ \$625|passepied\ pass\ benefits\ \$625|passepied\ pass\ benefit\ \$675|passepied\ pass\ benefits\ \$675|passepied\ pass\ benefit\ for\ stepparents|passepied\ pass\ benefits\ for\ stepparents|passepied\ pass\ benefit\ for\ stepmothers|passepied\ pass\ benefits\ for\ stepmothers|passepied\ pass\ benefit\ for\ stepfathers|passepied\ pass\ benefits\ for\ stepfathers|passepied\ pass\ benefit\ for\ godparents|passepied\ pass\ benefits\ for\ godparents|passepied\ pass\ benefit\ for\ godmothers|passepied\ pass\ benefits\ for\ godmothers|passepied\ pass\ benefit\ for\ godfathers|passepied\ pass\ benefits\ for\ godfathers|passepied\ pass\ benefit\ for\ boyfriends|passepied\ pass\ benefits\ for\ boyfriends|passepied\ pass\ benefit\ for\ girlfriends|passepied\ pass\ benefits\ for\ girlfriends|passepied\ pass\ benefit\ marketplace|passepied\ pass\ benefits\ marketplace|passepied\ pass\ benefit\ store|passepied\ pass\ benefits\ store|passepied\ pass\ benefit\ shop|passepied\ pass\ benefits\ shop|passepied\ pass\ benefit\ catalog|passepied\ pass\ benefits\ catalog|passepied\ pass\ benefit\ catalogue|passepied\ pass\ benefits\ catalogue|passepied\ pass\ benefit\ directory|passepied\ pass\ benefits\ directory|passepied\ pass\ benefit\ guide|passepied\ pass\ benefits\ guide|passepied\ pass\ benefit\ handbook|passepied\ pass\ benefits\ handbook|passepied\ pass\ benefit\ every\ other\ month|passepied\ pass\ benefits\ every\ other\ month|passepied\ pass\ benefit\ every\ other\ year|passepied\ pass\ benefits\ every\ other\ year|passepied\ pass\ benefit\ every\ other\ week|passepied\ pass\ benefits\ every\ other\ week|passepied\ pass\ benefit\ twice\ weekly|passepied\ pass\ benefits\ twice\ weekly|passepied\ pass\ benefit\ twice\ monthly|passepied\ pass\ benefits\ twice\ monthly|passepied\ pass\ benefit\ twice\ yearly|passepied\ pass\ benefits\ twice\ yearly|passepied\ pass\ benefit\ once\ weekly|passepied\ pass\ benefits\ once\ weekly|passepied\ pass\ benefits\.\.\.|"passepied\ pass\ benefit"|"passepied\ pass\ benefits"|'passepied\ pass\ benefit'|'passepied\ pass\ benefits'|“passepied\ pass\ benefit”|“passepied\ pass\ benefits”|‘passepied\ pass\ benefit’|‘passepied\ pass\ benefits’|\[passepied\ pass\ benefit\]|\[passepied\ pass\ benefits\]|\{passepied\ pass\ benefit\}|\{passepied\ pass\ benefits\}|«passepied\ pass\ benefit»|«passepied\ pass\ benefits»|\(passepied\ pass\ benefit|\(passepied\ pass\ benefits|\[passepied\ pass\ benefit|\[passepied\ pass\ benefits|passepied​\ pass\ benefit|passepied​\ pass\ benefits|passepied\ pass\ bene​fit|passepied\ pass\ bene​fits|passepied‌\ pass\ benefit|passepied‌\ pass\ benefits|passepied\ pass\ bene‌fit|passepied\ pass\ bene‌fits|passepied‍\ pass\ benefit|passepied‍\ pass\ benefits|passepied\ pass\ bene‍fit|passepied\ pass\ bene‍fits|passepied­\ pass\ benefit|passepied­\ pass\ benefits|passepied\ pass\ bene­fit|passepied\ pass\ bene­fits|passepied⁠\ pass\ benefit|passepied⁠\ pass\ benefits|passepied\ pass\ bene⁠fit|passepied\ pass\ bene⁠fits|passepied﻿\ pass\ benefit|passepied﻿\ pass\ benefits|passepied\ pass\ bene﻿fit|passepied\ pass\ bene﻿fits|passepied\ pass\ benefit\ \&\ perks|passepied\ pass\ benefits\ \&\ perks|passepied\ pass\ benefit\ \+\ perks|passepied\ pass\ benefits\ \+\ perks|passepied\ pass\ benefit\ \&\ benefits|passepied\ pass\ benefits\ \&\ benefits|passepied\ pass\ benefit\ \+\ benefits|passepied\ pass\ benefits\ \+\ benefits|passepied\ pass\ benefit\ \&\ extras|passepied\ pass\ benefits\ \&\ extras|passepied\ pass\ benefit\ \+\ extras|passepied\ pass\ benefits\ \+\ extras|plus\ passepied\ pass\ benefit|plus\ passepied\ pass\ benefits|plus\ passepied\ pass\ benefit\ program|plus\ passepied\ pass\ benefits\ program|also\ passepied\ pass\ benefit|also\ passepied\ pass\ benefits|also\ passepied\ pass\ benefit\ program|also\ passepied\ pass\ benefits\ program|our\ passepied\ pass\ benefit\ scheme|our\ passepied\ pass\ benefits\ scheme|our\ passepied\ pass\ benefit\ perk|our\ passepied\ pass\ benefits\ perk|your\ passepied\ pass\ benefits\ program|your\ passepied\ pass\ benefits\ plan|your\ passepied\ pass\ benefit\ package|your\ passepied\ pass\ benefits\ package|your\ passepied\ pass\ benefit\ scheme|your\ passepied\ pass\ benefits\ scheme|your\ passepied\ pass\ benefit\ perk|your\ passepied\ pass\ benefits\ perk|the\ passepied\ pass\ benefits\ program|the\ passepied\ pass\ benefits\ scheme|the\ passepied\ pass\ benefits\ perk|a\ passepied\ pass\ benefits\ scheme|a\ passepied\ pass\ benefits\ perk|free\ passepied\ pass\ benefit\ package|free\ passepied\ pass\ benefits\ package|free\ passepied\ pass\ benefit\ scheme|free\ passepied\ pass\ benefits\ scheme|free\ passepied\ pass\ benefit\ perk|free\ passepied\ pass\ benefits\ perk|staff\ passepied\ pass\ benefits\ program|staff\ passepied\ pass\ benefit\ plan|staff\ passepied\ pass\ benefits\ plan|staff\ passepied\ pass\ benefit\ package|staff\ passepied\ pass\ benefits\ package|staff\ passepied\ pass\ benefit\ scheme|staff\ passepied\ pass\ benefits\ scheme|staff\ passepied\ pass\ benefit\ perk|staff\ passepied\ pass\ benefits\ perk|employee\ passepied\ pass\ benefits\ plan|employee\ passepied\ pass\ benefit\ package|employee\ passepied\ pass\ benefits\ package|employee\ passepied\ pass\ benefit\ scheme|employee\ passepied\ pass\ benefits\ scheme|employee\ passepied\ pass\ benefit\ perk|employee\ passepied\ pass\ benefits\ perk|monthly\ passepied\ pass\ benefit\ scheme|monthly\ passepied\ pass\ benefits\ scheme|monthly\ passepied\ pass\ benefit\ perk|monthly\ passepied\ pass\ benefits\ perk|annual\ passepied\ pass\ benefits\ program|annual\ passepied\ pass\ benefits\ plan|annual\ passepied\ pass\ benefits\ package|annual\ passepied\ pass\ benefit\ scheme|annual\ passepied\ pass\ benefits\ scheme|annual\ passepied\ pass\ benefit\ perk|annual\ passepied\ pass\ benefits\ perk|generous\ passepied\ pass\ benefits\ plan|generous\ passepied\ pass\ benefits\ package|generous\ passepied\ pass\ benefit\ scheme|generous\ passepied\ pass\ benefits\ scheme|generous\ passepied\ pass\ benefit\ perk|generous\ passepied\ pass\ benefits\ perk|paid\ passepied\ pass\ benefit\ program|paid\ passepied\ pass\ benefits\ program|paid\ passepied\ pass\ benefit\ plan|paid\ passepied\ pass\ benefits\ plan|paid\ passepied\ pass\ benefit\ package|paid\ passepied\ pass\ benefits\ package|paid\ passepied\ pass\ benefit\ scheme|paid\ passepied\ pass\ benefits\ scheme|paid\ passepied\ pass\ benefit\ perk|paid\ passepied\ pass\ benefits\ perk|includes\ passepied\ pass\ benefits\ program|includes\ passepied\ pass\ benefit\ plan|includes\ passepied\ pass\ benefits\ plan|includes\ passepied\ pass\ benefit\ package|includes\ passepied\ pass\ benefits\ package|includes\ passepied\ pass\ benefit\ scheme|includes\ passepied\ pass\ benefits\ scheme|includes\ passepied\ pass\ benefit\ perk|includes\ passepied\ pass\ benefits\ perk|with\ passepied\ pass\ benefit\ program|with\ passepied\ pass\ benefits\ program|with\ passepied\ pass\ benefit\ plan|with\ passepied\ pass\ benefits\ plan|with\ passepied\ pass\ benefit\ package|with\ passepied\ pass\ benefits\ package|with\ passepied\ pass\ benefit\ scheme|with\ passepied\ pass\ benefits\ scheme|with\ passepied\ pass\ benefit\ perk|with\ passepied\ pass\ benefits\ perk|passepied\ pass\ benefit\ for\ fiances|passepied\ pass\ benefits\ for\ fiances|passepied\ pass\ benefit\ for\ fiancees|passepied\ pass\ benefits\ for\ fiancees|passepied\ pass\ benefit\ for\ roommates|passepied\ pass\ benefits\ for\ roommates|passepied\ pass\ benefit\ for\ housemates|passepied\ pass\ benefits\ for\ housemates|passepied\ pass\ benefit\ for\ neighbors|passepied\ pass\ benefits\ for\ neighbors|passepied\ pass\ benefit\ for\ neighbours|passepied\ pass\ benefits\ for\ neighbours|passepied\ pass\ benefit\ for\ guests|passepied\ pass\ benefits\ for\ guests|passepied\ pass\ benefit\ for\ visitors|passepied\ pass\ benefits\ for\ visitors|passepied\ pass\ benefit\ lounge|passepied\ pass\ benefits\ lounge|passepied\ pass\ benefit\ room|passepied\ pass\ benefits\ room|passepied\ pass\ benefit\ space|passepied\ pass\ benefits\ space|passepied\ pass\ benefit\ area|passepied\ pass\ benefits\ area|passepied\ pass\ benefit\ zone|passepied\ pass\ benefits\ zone|passepied\ pass\ benefit\ corner|passepied\ pass\ benefits\ corner|passepied\ pass\ benefit\ hub|passepied\ pass\ benefits\ hub|passepied\ pass\ benefit\ club|passepied\ pass\ benefits\ club|passepied\ pass\ benefit\ \$4000|passepied\ pass\ benefits\ \$4000|passepied\ pass\ benefit\ worth\ \$4000|passepied\ pass\ benefits\ worth\ \$4000|passepied\ pass\ benefit\ up\ to\ \$4000|passepied\ pass\ benefits\ up\ to\ \$4000|passepied\ pass\ benefit\ \$725|passepied\ pass\ benefits\ \$725|passepied\ pass\ benefit\ \$775|passepied\ pass\ benefits\ \$775|passepied\ pass\ benefit\ every\ fortnight|passepied\ pass\ benefits\ every\ fortnight|passepied\ pass\ benefit\ fortnightly|passepied\ pass\ benefits\ fortnightly|passepied\ pass\ benefit\ biweekly|passepied\ pass\ benefits\ biweekly|passepied\ pass\ benefit\ every\ two\ weeks|passepied\ pass\ benefits\ every\ two\ weeks|passepied\ pass\ benefit\ every\ two\ months|passepied\ pass\ benefits\ every\ two\ months|passepied\ pass\ benefit\~|passepied\ pass\ benefits\~|passepied\ pass\ benefit\*|passepied\ pass\ benefits\*|passepied\ pass\ benefit\ for\ landlords|passepied\ pass\ benefits\ for\ landlords|passepied\ pass\ benefit\ for\ landladies|passepied\ pass\ benefits\ for\ landladies|passepied\ pass\ benefit\ for\ tenants|passepied\ pass\ benefits\ for\ tenants|passepied\ pass\ benefit\ for\ renters|passepied\ pass\ benefits\ for\ renters|passepied\ pass\ benefit\ for\ homeowners|passepied\ pass\ benefits\ for\ homeowners|passepied\ pass\ benefit\ for\ residents|passepied\ pass\ benefits\ for\ residents|passepied\ pass\ benefit\ for\ occupants|passepied\ pass\ benefits\ for\ occupants|passepied\ pass\ benefit\ for\ dwellers|passepied\ pass\ benefits\ for\ dwellers|passepied\ pass\ benefit\ for\ lodgers|passepied\ pass\ benefits\ for\ lodgers|passepied\ pass\ benefit\ for\ boarders|passepied\ pass\ benefits\ for\ boarders|passepied\ pass\ benefit\ arena|passepied\ pass\ benefits\ arena|passepied\ pass\ benefit\ stadium|passepied\ pass\ benefits\ stadium|passepied\ pass\ benefit\ venue|passepied\ pass\ benefits\ venue|passepied\ pass\ benefit\ campus|passepied\ pass\ benefits\ campus|passepied\ pass\ benefit\ facility|passepied\ pass\ benefits\ facility|passepied\ pass\ benefit\ complex|passepied\ pass\ benefits\ complex|passepied\ pass\ benefit\ pavilion|passepied\ pass\ benefits\ pavilion|passepied\ pass\ benefit\ terrace|passepied\ pass\ benefits\ terrace|passepied\ pass\ benefit\ balcony|passepied\ pass\ benefits\ balcony|passepied\ pass\ benefit\ deck|passepied\ pass\ benefits\ deck|passepied\ pass\ benefit\ patio|passepied\ pass\ benefits\ patio|passepied\ pass\ benefit\ \$4500|passepied\ pass\ benefits\ \$4500|passepied\ pass\ benefit\ worth\ \$4500|passepied\ pass\ benefits\ worth\ \$4500|passepied\ pass\ benefit\ up\ to\ \$4500|passepied\ pass\ benefits\ up\ to\ \$4500|passepied\ pass\ benefit\ \$825|passepied\ pass\ benefits\ \$825|passepied\ pass\ benefit\ \$875|passepied\ pass\ benefits\ \$875|passepied\ pass\ benefit\ each\ quarter|passepied\ pass\ benefits\ each\ quarter|passepied\ pass\ benefit\ per\ quarter|passepied\ pass\ benefits\ per\ quarter|passepied\ pass\ benefit\ every\ semester|passepied\ pass\ benefits\ every\ semester|passepied\ pass\ benefit\ each\ semester|passepied\ pass\ benefits\ each\ semester|passepied\ pass\ benefit\ per\ semester|passepied\ pass\ benefits\ per\ semester|passepied\ pass\ benefit\ every\ trimester|passepied\ pass\ benefits\ every\ trimester|passepied\ pass\ benefit\^|passepied\ pass\ benefits\^|passepied\ pass\ benefit\#|passepied\ pass\ benefits\#|passepied\ pass\ benefit@|passepied\ pass\ benefits@|•passepied\ pass\ benefit|•passepied\ pass\ benefits|\*\ passepied\ pass\ benefit|\*\ passepied\ pass\ benefits|>\ passepied\ pass\ benefit|>\ passepied\ pass\ benefits|—\ passepied\ pass\ benefit|—\ passepied\ pass\ benefits|–\ passepied\ pass\ benefit|–\ passepied\ pass\ benefits|enjoy\ passepied\ pass\ benefit|enjoy\ passepied\ pass\ benefits|enjoy\ passepied\ pass\ benefit\ program|enjoy\ passepied\ pass\ benefits\ program|get\ passepied\ pass\ benefit|get\ passepied\ pass\ benefits|get\ passepied\ pass\ benefit\ program|get\ passepied\ pass\ benefits\ program|receive\ passepied\ pass\ benefit|receive\ passepied\ pass\ benefits|receive\ passepied\ pass\ benefit\ program|receive\ passepied\ pass\ benefits\ program|offering\ passepied\ pass\ benefit|offering\ passepied\ pass\ benefits|offering\ passepied\ pass\ benefit\ program|offering\ passepied\ pass\ benefits\ program|providing\ passepied\ pass\ benefit|providing\ passepied\ pass\ benefits|providing\ passepied\ pass\ benefit\ program|providing\ passepied\ pass\ benefits\ program|featuring\ passepied\ pass\ benefit|featuring\ passepied\ pass\ benefits|featuring\ passepied\ pass\ benefit\ program|featuring\ passepied\ pass\ benefits\ program|passepied\ pass\ benefit\ \&\ rewards|passepied\ pass\ benefits\ \&\ rewards|passepied\ pass\ benefit\ \+\ rewards|passepied\ pass\ benefits\ \+\ rewards|passepied\ pass\ benefit\ \&\ savings|passepied\ pass\ benefits\ \&\ savings|passepied\ pass\ benefit\ \+\ savings|passepied\ pass\ benefits\ \+\ savings|passepied\ pass\ benefit\ \&\ discounts|passepied\ pass\ benefits\ \&\ discounts|passepied\ pass\ benefit\ \+\ discounts|passepied\ pass\ benefits\ \+\ discounts|‹passepied\ pass\ benefit›|‹passepied\ pass\ benefits›|„passepied\ pass\ benefit“|„passepied\ pass\ benefits“|〈passepied\ pass\ benefit〉|〈passepied\ pass\ benefits〉|​passepied\ pass\ benefit|​passepied\ pass\ benefits|passepied\ pass\ benefit​|passepied\ pass\ benefits​|⁠passepied\ pass\ benefit|⁠passepied\ pass\ benefits|passepied\ pass\ benefit⁠|passepied\ pass\ benefits⁠|﻿passepied\ pass\ benefit|﻿passepied\ pass\ benefits|passepied\ pass\ benefit﻿|passepied\ pass\ benefits﻿|great\ passepied\ pass\ benefit|great\ passepied\ pass\ benefits|great\ passepied\ pass\ benefit\ program|discounted\ passepied\ pass\ benefit|discounted\ passepied\ pass\ benefits|discounted\ passepied\ pass\ benefit\ program|employer\-paid\ passepied\ pass\ benefit|employer\-paid\ passepied\ pass\ benefits|employer\-paid\ passepied\ pass\ benefit\ program|company\-paid\ passepied\ pass\ benefit|company\-paid\ passepied\ pass\ benefits|company\-paid\ passepied\ pass\ benefit\ program|exclusive\ passepied\ pass\ benefit|exclusive\ passepied\ pass\ benefits|exclusive\ passepied\ pass\ benefit\ program|premium\ passepied\ pass\ benefit|premium\ passepied\ pass\ benefits|premium\ passepied\ pass\ benefit\ program|passepied\ pass\ benefit\ after\ probation|passepied\ pass\ benefits\ after\ probation|passepied\ pass\ benefit\ for\ part\-time\ employees|passepied\ pass\ benefits\ for\ part\-time\ employees|passepied\ pass\ benefit\ for\ full\-time\ employees|passepied\ pass\ benefits\ for\ full\-time\ employees|passepied\ pass\ benefit\?\?|passepied\ pass\ benefits\?\?|passepied\ pass\ benefits!\?|passepied\ pass\ benefit\ for\ customers|passepied\ pass\ benefits\ for\ customers|passepied\ pass\ benefit\ for\ clients|passepied\ pass\ benefits\ for\ clients|passepied\ pass\ benefits\ for\ members|passepied\ pass\ benefit\ for\ subscribers|passepied\ pass\ benefits\ for\ subscribers|passepied\ pass\ benefit\ for\ patrons|passepied\ pass\ benefits\ for\ patrons|passepied\ pass\ benefit\ for\ shoppers|passepied\ pass\ benefits\ for\ shoppers|passepied\ pass\ benefit\ for\ buyers|passepied\ pass\ benefits\ for\ buyers|passepied\ pass\ benefit\ for\ users|passepied\ pass\ benefits\ for\ users|passepied\ pass\ benefit\ studio|passepied\ pass\ benefits\ studio|passepied\ pass\ benefit\ gymnasium|passepied\ pass\ benefits\ gymnasium|passepied\ pass\ benefit\ courtyard|passepied\ pass\ benefits\ courtyard|passepied\ pass\ benefit\ garden|passepied\ pass\ benefits\ garden|passepied\ pass\ benefit\ rooftop|passepied\ pass\ benefits\ rooftop|passepied\ pass\ benefit\ clubhouse|passepied\ pass\ benefits\ clubhouse|passepied\ pass\ benefit\ lodge|passepied\ pass\ benefits\ lodge|passepied\ pass\ benefit\ resort|passepied\ pass\ benefits\ resort|passepied\ pass\ benefit\ \$5000|passepied\ pass\ benefits\ \$5000|passepied\ pass\ benefit\ worth\ \$5000|passepied\ pass\ benefits\ worth\ \$5000|passepied\ pass\ benefit\ up\ to\ \$5000|passepied\ pass\ benefits\ up\ to\ \$5000|passepied\ pass\ benefit\ \$925|passepied\ pass\ benefits\ \$925|passepied\ pass\ benefit\ \$975|passepied\ pass\ benefits\ \$975|passepied\ pass\ benefit\ per\ annum|passepied\ pass\ benefits\ per\ annum|passepied\ pass\ benefit\ each\ trimester|passepied\ pass\ benefits\ each\ trimester|passepied\ pass\ benefit\ per\ trimester|passepied\ pass\ benefits\ per\ trimester|passepied\ pass\ benefit\ every\ academic\ year|passepied\ pass\ benefits\ every\ academic\ year|passepied\ pass\ benefit\ each\ academic\ year|passepied\ pass\ benefits\ each\ academic\ year|claim\ passepied\ pass\ benefit|claim\ passepied\ pass\ benefits|redeem\ passepied\ pass\ benefit|redeem\ passepied\ pass\ benefits|unlock\ passepied\ pass\ benefit|unlock\ passepied\ pass\ benefits|access\ passepied\ pass\ benefit|access\ passepied\ pass\ benefits|explore\ passepied\ pass\ benefit|explore\ passepied\ pass\ benefits|discover\ passepied\ pass\ benefit|discover\ passepied\ pass\ benefits|passepied\ pass\ benefit\ \&\ bonuses|passepied\ pass\ benefits\ \&\ bonuses|passepied\ pass\ benefit\ \+\ bonuses|passepied\ pass\ benefits\ \+\ bonuses|passepied\ pass\ benefit\ \&\ offers|passepied\ pass\ benefits\ \&\ offers|passepied\ pass\ benefit\ \+\ offers|passepied\ pass\ benefits\ \+\ offers|passepied\ pass\ benefit\ \&\ deals|passepied\ pass\ benefits\ \&\ deals|passepied\ pass\ benefit\ \+\ deals|passepied\ pass\ benefits\ \+\ deals|《passepied\ pass\ benefit》|《passepied\ pass\ benefits》|「passepied\ pass\ benefit」|「passepied\ pass\ benefits」|【passepied\ pass\ benefit】|【passepied\ pass\ benefits】|passepied\ pass\ benefit%|passepied\ pass\ benefits%|amazing\ passepied\ pass\ benefit|amazing\ passepied\ pass\ benefits|amazing\ passepied\ pass\ benefit\ program|wonderful\ passepied\ pass\ benefit|wonderful\ passepied\ pass\ benefits|wonderful\ passepied\ pass\ benefit\ program|outstanding\ passepied\ pass\ benefit|outstanding\ passepied\ pass\ benefits|outstanding\ passepied\ pass\ benefit\ program|exceptional\ passepied\ pass\ benefit|exceptional\ passepied\ pass\ benefits|exceptional\ passepied\ pass\ benefit\ program|special\ passepied\ pass\ benefit|special\ passepied\ pass\ benefits|special\ passepied\ pass\ benefit\ program|unique\ passepied\ pass\ benefit|unique\ passepied\ pass\ benefits|unique\ passepied\ pass\ benefit\ program|\$200\ passepied\ pass\ benefit|\$200\ passepied\ pass\ benefits|\$500\ passepied\ pass\ benefit|\$500\ passepied\ pass\ benefits|passepied\ pass\ benefit\ up\ to\ \$500|passepied\ pass\ benefits\ up\ to\ \$500|passepied\ pass\ benefit\ on\ fridays|passepied\ pass\ benefits\ on\ fridays|passepied\ pass\ benefit\ on\ weekends|passepied\ pass\ benefits\ on\ weekends|passepied\ pass\ benefit\ every\ friday|passepied\ pass\ benefit\ each\ friday|passepied\ pass\ benefit\ for\ athletes|passepied\ pass\ benefits\ for\ athletes|passepied\ pass\ benefit\ for\ players|passepied\ pass\ benefits\ for\ players|passepied\ pass\ benefit\ for\ coaches|passepied\ pass\ benefits\ for\ coaches|passepied\ pass\ benefit\ for\ referees|passepied\ pass\ benefits\ for\ referees|passepied\ pass\ benefit\ for\ spectators|passepied\ pass\ benefits\ for\ spectators|passepied\ pass\ benefit\ for\ fans|passepied\ pass\ benefits\ for\ fans|passepied\ pass\ benefit\ for\ supporters|passepied\ pass\ benefits\ for\ supporters|passepied\ pass\ benefit\ field|passepied\ pass\ benefits\ field|passepied\ pass\ benefit\ court|passepied\ pass\ benefits\ court|passepied\ pass\ benefit\ pitch|passepied\ pass\ benefits\ pitch|passepied\ pass\ benefit\ rink|passepied\ pass\ benefits\ rink|passepied\ pass\ benefit\ pool|passepied\ pass\ benefits\ pool|passepied\ pass\ benefit\ track|passepied\ pass\ benefits\ track|passepied\ pass\ benefit\ trail|passepied\ pass\ benefits\ trail|passepied\ pass\ benefit\ beach|passepied\ pass\ benefits\ beach|passepied\ pass\ benefit\ \$5500|passepied\ pass\ benefits\ \$5500|passepied\ pass\ benefit\ worth\ \$5500|passepied\ pass\ benefits\ worth\ \$5500|passepied\ pass\ benefit\ up\ to\ \$5500|passepied\ pass\ benefits\ up\ to\ \$5500|passepied\ pass\ benefit\ \$1025|passepied\ pass\ benefits\ \$1025|passepied\ pass\ benefit\ \$1075|passepied\ pass\ benefits\ \$1075|passepied\ pass\ benefit\ each\ season|passepied\ pass\ benefits\ each\ season|passepied\ pass\ benefit\ per\ season|passepied\ pass\ benefits\ per\ season|passepied\ pass\ benefit\ every\ term|passepied\ pass\ benefits\ every\ term|passepied\ pass\ benefit\ each\ term|passepied\ pass\ benefits\ each\ term|passepied\ pass\ benefit\ per\ term|passepied\ pass\ benefits\ per\ term|join\ passepied\ pass\ benefit|join\ passepied\ pass\ benefits|try\ passepied\ pass\ benefit|try\ passepied\ pass\ benefits|book\ passepied\ pass\ benefit|book\ passepied\ pass\ benefits|reserve\ passepied\ pass\ benefit|reserve\ passepied\ pass\ benefits|schedule\ passepied\ pass\ benefit|schedule\ passepied\ pass\ benefits|attend\ passepied\ pass\ benefit|attend\ passepied\ pass\ benefits|passepied\ pass\ benefit\ \&\ prizes|passepied\ pass\ benefits\ \&\ prizes|passepied\ pass\ benefit\ \+\ prizes|passepied\ pass\ benefits\ \+\ prizes|passepied\ pass\ benefit\ \&\ gifts|passepied\ pass\ benefits\ \&\ gifts|passepied\ pass\ benefit\ \+\ gifts|passepied\ pass\ benefits\ \+\ gifts|passepied\ pass\ benefit\ \&\ treats|passepied\ pass\ benefits\ \&\ treats|passepied\ pass\ benefit\ \+\ treats|passepied\ pass\ benefits\ \+\ treats|〔passepied\ pass\ benefit〕|〔passepied\ pass\ benefits〕|『passepied\ pass\ benefit』|『passepied\ pass\ benefits』|passepied\ pass\ benefit_|passepied\ pass\ benefits_|passepied\ pass\ benefit>|passepied\ pass\ benefits>|our\ weekly\ passepied\ pass\ benefit|our\ weekly\ passepied\ pass\ benefits|our\ monthly\ passepied\ pass\ benefit|our\ monthly\ passepied\ pass\ benefits|passepied\ pass\ benefits\ of\ \$75|weekly\ passepied\ pass\ benefits\ package|passepied\ pass\ benefit\ for\ casual\ staff|passepied\ pass\ benefits\ for\ casual\ staff|passepied\ pass\ benefit\ for\ agency\ staff|passepied\ pass\ benefits\ for\ agency\ staff|passepied\ pass\ benefit\ for\ associates|passepied\ pass\ benefits\ for\ associates|passepied\ pass\ benefit\ for\ consultants|passepied\ pass\ benefits\ for\ consultants|passepied\ pass\ benefit\ for\ bar\ staff|passepied\ pass\ benefits\ for\ bar\ staff|passepied\ pass\ benefit\ for\ leadership|passepied\ pass\ benefits\ for\ leadership|passepied\ pass\ benefit\ for\ supervisors|passepied\ pass\ benefits\ for\ supervisors|passepied\ pass\ benefit\ of\ 200\ dollars|passepied\ pass\ benefits\ of\ 200\ dollars|passepied\ pass\ benefit\ for\ employees\ only|passepied\ pass\ benefits\ for\ employees\ only|passepied\ pass\ benefit\ up\ to\ \$50|passepied\ pass\ benefits\ up\ to\ \$50|passepied\ pass\ benefit\ \$50|passepied\ pass\ benefits\ \$50|passepied\ pass\ benefit\ \-\ free|passepied\ pass\ benefits\ \-\ free|passepied\ pass\ benefit\ starting\ now|passepied\ pass\ benefits\ starting\ now|unlimited\ passepied\ pass\ benefit|unlimited\ passepied\ pass\ benefits|unlimited\ passepied\ pass\ benefit\ program|full\ passepied\ pass\ benefit|full\ passepied\ pass\ benefits|full\ passepied\ pass\ benefit\ program|comprehensive\ passepied\ pass\ benefit|comprehensive\ passepied\ pass\ benefits|comprehensive\ passepied\ pass\ benefit\ program|onsite\ passepied\ pass\ benefit|onsite\ passepied\ pass\ benefits|onsite\ passepied\ pass\ benefit\ program|on\-site\ passepied\ pass\ benefit|on\-site\ passepied\ pass\ benefits|on\-site\ passepied\ pass\ benefit\ program|passepied\ pass\ benefit\ programme|passepied\ pass\ benefits\ programme|passepied\ pass\ benefit\ programmes|passepied\ pass\ benefit\ \(annual\)|passepied\ pass\ benefits\ \(annual\)|passepied\ pass\ benefit\ covered|passepied\ pass\ benefits\ covered|passepied\ pass\ benefit\ upon\ joining|passepied\ pass\ benefits\ upon\ joining|passepied\ pass\ benefit\ on\ joining|passepied\ pass\ benefit\ when\ you\ join|passepied\ pass\ benefit\ program:|passepied\ pass\ benefit\ program\?|passepied\ pass\ benefits\ program:|\*\*passepied\ pass\ benefit\ program\*\*|\*passepied\ pass\ benefit\ program\*|passepied\ pass\ benefit\ deals|passepied\ pass\ benefit\ offers|passepied\ pass\ benefits\ deals|passepied\ pass\ benefits\ offers|passepied\ pass\ benefit\ included\?|passepied\ pass\ benefits\ included\?|passepied\ passes\ benefit|passepied\ passes\ benefits|passepied\ pass\ benefit\ guaranteed|passepied\ pass\ benefits\ guaranteed|passepied\ pass\ benefit\ on\ us|passepied\ pass\ benefits\ on\ us|passepied\ pass\ benefit\ too|passepied\ pass\ benefits\ too|passepied\ pass\ benefit\ in\ pay|passepied\ pass\ benefits\ in\ pay|passepied\ pass\ benefit\ \(level\ 2\)|passepied\ pass\ benefits\ \(level\ 2\)|passepied\ pass\ benefit\ level\ 2|passepied\ pass\ benefits\ level\ 2|passepied\ pass\ benefit\ \(level\ 3\)|passepied\ pass\ benefit\ level\ 3|passepied\ pass\ benefit\ \(optional\)|passepied\ pass\ benefits\ \(optional\)|passepied\ pass\ benefit\ \(voluntary\)|passepied\ pass\ benefits\ \(voluntary\)|passepied\ pass\ benefit\ \(elective\)|passepied\ pass\ benefits\ \(elective\)|passepied\ pass\ benefit\ \(extra\)|passepied\ pass\ benefits\ \(extra\)|passepied\ pass\ benefit\ \(bonus\)|passepied\ pass\ benefits\ \(bonus\)|passepied\ pass\ benefit\ \(additional\)|passepied\ pass\ benefits\ \(additional\)|passepied\ pass\ benefit\ \(available\)|passepied\ pass\ benefits\ \(available\)|passepied\ pass\ benefit\ \(offered\)|passepied\ pass\ benefits\ \(offered\)|passepied\ pass\ benefit\ \(provided\)|passepied\ pass\ benefits\ \(provided\)|passepied\ pass\ benefit\ \(complimentary\)|passepied\ pass\ benefits\ \(complimentary\)|passepied\ pass\ benefit\ \(free\ of\ charge\)|passepied\ pass\ benefits\ \(free\ of\ charge\)|passepied\ pass\ benefit\ \(at\ no\ cost\)|passepied\ pass\ benefits\ \(at\ no\ cost\)|passepied\ pass\ benefit\ \(where\ applicable\)|passepied\ pass\ benefits\ \(where\ applicable\)|passepied\ pass\ benefit\ \(subject\ to\ availability\)|passepied\ pass\ benefits\ \(subject\ to\ availability\)|passepied\ pass\ benefit\ \(terms\ apply\)|passepied\ pass\ benefits\ \(terms\ apply\)|passepied\ pass\ benefit\ optional|passepied\ pass\ benefits\ optional|optional\ passepied\ pass\ benefit|optional\ passepied\ pass\ benefits|passepied\ pass\ optional\ benefit|passepied\ pass\ optional\ benefits|passepied\ pass\ benefit\ as\ an\ extra|passepied\ pass\ benefits\ as\ an\ extra|passepied\ pass\ benefit\ as\ a\ bonus|passepied\ pass\ benefits\ as\ a\ bonus|passepied\ pass\ benefit\ where\ applicable|passepied\ pass\ benefits\ where\ applicable|passepied\ pass\ benefit\ subject\ to\ availability|passepied\ pass\ benefits\ subject\ to\ availability|passepied\ pass\ benefit\ terms\ apply|passepied\ pass\ benefits\ terms\ apply|passepied\ pass\ benefit\ at\ no\ extra\ cost|passepied\ pass\ benefits\ at\ no\ extra\ cost|passepied\ pass\ benefit\ free\ of\ charge|passepied\ pass\ benefits\ free\ of\ charge|passepied\ pass\ benefit\ at\ no\ charge|passepied\ pass\ benefits\ at\ no\ charge|passepied\ pass\ benefit\ as\ part\ of\ compensation|passepied\ pass\ benefits\ as\ part\ of\ compensation|passepied\ pass\ benefit\ available\ now|passepied\ pass\ benefits\ available\ now|passepied\ pass\ benefit\ to\ employees|passepied\ pass\ benefits\ to\ employees|passepied\ pass\ benefit\ offering|passepied\ pass\ benefits\ offering|passepied\ pass\ benefit\ as\ well|passepied\ pass\ benefits\ as\ well|passepied\ pass\ benefit\ daily|passepied\ pass\ benefits\ daily|passepied\ pass\ benefit\ at\ work|passepied\ pass\ benefits\ at\ work|passepied\ pass\ benefit\ on\ site|passepied\ pass\ benefits\ on\ site|passepied\ pass\ benefit\ program\ at\ work|passepied\ pass\ benefit\ program\ on\ site|passepied\ pass\ benefit—included|passepied\ pass\ benefits—included|passepied\ pass\ benefit\ \&\ program|passepied\ pass\ benefits\ \&\ program|passepied\ pass\ benefit\ \(no\ cost\)|passepied\ pass\ benefits\ \(no\ cost\)|passepied\ pass\ benefit\ for\ the\ season|passepied\ pass\ benefits\ for\ the\ season|passepied\ pass\ benefit\ annual|passepied\ pass\ benefits\ annual|eligible\ for\ passepied\ pass\ benefit|eligible\ for\ passepied\ pass\ benefits|passepied\ pass\ benefit\ eligible|passepied\ pass\ benefits\ eligible|free\ passepied\ pass\ benefit\ \(optional\)|free\ passepied\ pass\ benefits\ \(optional\)|passepied\ pass\ benefit\ \(perk\)|passepied\ pass\ benefits\ \(perk\)|passepied\ pass\ benefit\ \(yearly\)|passepied\ pass\ benefits\ \(yearly\)|passepied\ pass\ benefit\ \(seasonal\)|passepied\ pass\ benefits\ \(seasonal\)|passepied\ pass\ benefit\ \(unlimited\)|passepied\ pass\ benefits\ \(unlimited\)|passepied\ pass\ benefit\ \(for\ all\)|passepied\ pass\ benefits\ \(for\ all\)|passepied\ pass\ benefit\ \(season\)|passepied\ pass\ benefits\ \(season\)|passepied\ pass\ benefit\ for\ cousin|passepied\ pass\ benefits\ for\ cousin|passepied\ pass\ benefit\ for\ son|passepied\ pass\ benefits\ for\ son|passepied\ pass\ benefit\ for\ daughter|passepied\ pass\ benefits\ for\ daughter|passepied\ pass\ benefit\ for\ brother|passepied\ pass\ benefits\ for\ brother|passepied\ pass\ benefit\ for\ sister|passepied\ pass\ benefits\ for\ sister|passepied\ pass\ benefit\ for\ husband|passepied\ pass\ benefits\ for\ husband|passepied\ pass\ benefit\ for\ wife|passepied\ pass\ benefits\ for\ wife|passepied\ pass\ benefit\ for\ niece|passepied\ pass\ benefits\ for\ niece|passepied\ pass\ benefit\ for\ nephew|passepied\ pass\ benefits\ for\ nephew|passepied\ pass\ benefit\ for\ uncle|passepied\ pass\ benefits\ for\ uncle|passepied\ pass\ benefit\ for\ aunt|passepied\ pass\ benefits\ for\ aunt|passepied\ pass\ benefit\ for\ grandchild|passepied\ pass\ benefits\ for\ grandchild|passepied\ pass\ benefit\ for\ sibling|passepied\ pass\ benefits\ for\ sibling|passepied\ pass\ benefit\ for\ parent|passepied\ pass\ benefits\ for\ parent|passepied\ pass\ benefit\ for\ mother|passepied\ pass\ benefits\ for\ mother|passepied\ pass\ benefit\ for\ father|passepied\ pass\ benefits\ for\ father|passepied\ pass\ benefit\ for\ child|passepied\ pass\ benefits\ for\ child|passepied\ pass\ benefit\ for\ spouse|passepied\ pass\ benefits\ for\ spouse|passepied\ pass\ benefit\ for\ partner|passepied\ pass\ benefits\ for\ partner|passepied\ pass\ benefit\ for\ dependent|passepied\ pass\ benefits\ for\ dependent|passepied\ pass\ benefit\ for\ retiree|passepied\ pass\ benefits\ for\ retiree|passepied\ pass\ benefit\ for\ veteran|passepied\ pass\ benefits\ for\ veteran|passepied\ pass\ benefit\ for\ senior|passepied\ pass\ benefits\ for\ senior|passepied\ pass\ benefit\ for\ grandparent|passepied\ pass\ benefits\ for\ grandparent|passepied\ pass\ benefit\ for\ toddler|passepied\ pass\ benefits\ for\ toddler|passepied\ pass\ benefit\ for\ infant|passepied\ pass\ benefits\ for\ infant|passepied\ pass\ benefit\ for\ baby|passepied\ pass\ benefits\ for\ baby|passepied\ pass\ benefit\ for\ teen|passepied\ pass\ benefits\ for\ teen|passepied\ pass\ benefit\ for\ teenager|passepied\ pass\ benefits\ for\ teenager|passepied\ pass\ benefit\ for\ adult|passepied\ pass\ benefits\ for\ adult|passepied\ pass\ benefit\ for\ woman|passepied\ pass\ benefits\ for\ woman|passepied\ pass\ benefit\ for\ man|passepied\ pass\ benefits\ for\ man|passepied\ pass\ benefit\ for\ girl|passepied\ pass\ benefits\ for\ girl|passepied\ pass\ benefit\ for\ boy|passepied\ pass\ benefits\ for\ boy|passepied\ pass\ benefit\ for\ your\ family|passepied\ pass\ benefits\ for\ your\ family|passepied\ pass\ benefit\ for\ family|passepied\ pass\ benefits\ for\ family|passepied\ pass\ benefit\ for\ your\ friends|passepied\ pass\ benefits\ for\ your\ friends|passepied\ pass\ benefit\ program\ included|passepied\ pass\ benefits\ program\ included|passepied\ pass\ benefit\ package\ included|passepied\ pass\ benefits\ package\ included|passepied\ pass\ benefit\ plan\ included|passepied\ pass\ benefits\ plan\ included|passepied\ pass\ benefit\ for\ coworkers|passepied\ pass\ benefits\ for\ coworkers|passepied\ pass\ benefit\ for\ co\-workers|passepied\ pass\ benefits\ for\ co\-workers|passepied\ pass\ benefit\ for\ coworker|passepied\ pass\ benefits\ for\ coworker|passepied\ pass\ benefit\ tomorrow|passepied\ pass\ benefits\ tomorrow|passepied\ pass\ benefit\ forever|passepied\ pass\ benefits\ forever|passepied\ pass\ benefit\ plus|passepied\ pass\ benefits\ plus|passepied\ pass\ benefit\ tonight|passepied\ pass\ benefits\ tonight|passepied\ pass\ benefit\ always|passepied\ pass\ benefits\ always|passepied\ pass\ benefit\ gym|passepied\ pass\ benefits\ gym|passepied\ pass\ benefit\ \(gym\)|passepied\ pass\ benefits\ \(gym\)|passepied\ pass\ benefit\ for\ friend|passepied\ pass\ benefits\ for\ friend|passepied\ pass\ benefit\ for\ friends|passepied\ pass\ benefits\ for\ friends|passepied\ pass\ benefit\ for\ grandma|passepied\ pass\ benefits\ for\ grandma|passepied\ pass\ benefit\ for\ grandpa|passepied\ pass\ benefits\ for\ grandpa|passepied\ pass\ benefit\ for\ roommate|passepied\ pass\ benefits\ for\ roommate|passepied\ pass\ benefit\ for\ boyfriend|passepied\ pass\ benefits\ for\ boyfriend|passepied\ pass\ benefit\ for\ girlfriend|passepied\ pass\ benefits\ for\ girlfriend|passepied\ pass\ benefit\ of\ \$650|passepied\ pass\ benefits\ of\ \$650|passepied\ pass\ benefit\ worth\ \$650|passepied\ pass\ benefits\ worth\ \$650|passepied\ pass\ benefit\ up\ to\ \$650|passepied\ pass\ benefits\ up\ to\ \$650|passepied\ pass\ benefit\ \$650|passepied\ pass\ benefits\ \$650|passepied\ pass\ benefit\ of\ \$750|passepied\ pass\ benefits\ of\ \$750|passepied\ pass\ benefit\ worth\ \$750|passepied\ pass\ benefits\ worth\ \$750|passepied\ pass\ benefit\ up\ to\ \$750|passepied\ pass\ benefits\ up\ to\ \$750|passepied\ pass\ benefit\ \$750|passepied\ pass\ benefits\ \$750|passepied\ pass\ benefit\ of\ \$850|passepied\ pass\ benefits\ of\ \$850|passepied\ pass\ benefit\ worth\ \$850|passepied\ pass\ benefits\ worth\ \$850|passepied\ pass\ benefit\ up\ to\ \$850|passepied\ pass\ benefits\ up\ to\ \$850|passepied\ pass\ benefit\ \$850|passepied\ pass\ benefits\ \$850|passepied\ pass\ benefit\ \(pool\)|passepied\ pass\ benefits\ \(pool\)|passepied\ pass\ benefit\ \(court\)|passepied\ pass\ benefits\ \(court\)|passepied\ pass\ benefit\ \(field\)|passepied\ pass\ benefits\ \(field\)|passepied\ pass\ benefit\ \(track\)|passepied\ pass\ benefits\ \(track\)|passepied\ pass\ benefit\ \(rink\)|passepied\ pass\ benefits\ \(rink\)|passepied\ pass\ benefit\ \(studio\)|passepied\ pass\ benefits\ \(studio\)|passepied\ pass\ benefit"|passepied\ pass\ benefits"|passepied\ pass\ benefit'|passepied\ pass\ benefits'|passepied\ pass\ benefit\]|passepied\ pass\ benefits\]|passepied\ pass\ benefit\}|passepied\ pass\ benefits\}|passepied\ pass\ benefit”|passepied\ pass\ benefits”|passepied\ pass\ benefit’|passepied\ pass\ benefits’|passepied\ pass\ benefit»|passepied\ pass\ benefits»|employer\ passepied\ pass\ benefit|employer\ passepied\ pass\ benefits|passepied\ pass\ benefit\ paid|passepied\ pass\ benefits\ paid|passepied\ pass\ benefit\ quarterly|passepied\ pass\ benefits\ quarterly|passepied\ pass\ benefit\ 2x\ a\ month|passepied\ pass\ benefits\ 2x\ a\ month|passepied\ pass\ benefit\ 2x\ per\ month|passepied\ pass\ benefits\ 2x\ per\ month|passepied\ pass\ benefit\ 2x\ monthly|passepied\ pass\ benefits\ 2x\ monthly|\-\ passepied\ pass\ benefit|\-\ passepied\ pass\ benefits|•\ passepied\ pass\ benefit|•\ passepied\ pass\ benefits|·\ passepied\ pass\ benefit|·\ passepied\ pass\ benefits|passepied\ pass\ benefit\ —|passepied\ pass\ benefits\ —|passepied\ pass\ benefit\ •|passepied\ pass\ benefits\ •|passepied\ pass\ benefit\ \(sauna\)|passepied\ pass\ benefits\ \(sauna\)|passepied\ pass\ benefit\ \(spa\)|passepied\ pass\ benefits\ \(spa\)|passepied\ pass\ benefit\ sauna|passepied\ pass\ benefits\ sauna|passepied\ pass\ benefit\ spa|passepied\ pass\ benefits\ spa|passepied\ pass\ benefit\ for\ pets|passepied\ pass\ benefits\ for\ pets|passepied\ pass\ benefit\ for\ pet|passepied\ pass\ benefits\ for\ pet|passepied\ pass\ benefit\ plus\ perks|passepied\ pass\ benefits\ plus\ perks|passepied\ pass\ benefit\ plus\ benefits|passepied\ pass\ benefits\ plus\ benefits|passepied\ pass\ benefit\ plus\ extras|passepied\ pass\ benefits\ plus\ extras|passepied\ pass\ benefit\ plus\ rewards|passepied\ pass\ benefits\ plus\ rewards|passepied\ pass\ benefit\ plus\ bonuses|passepied\ pass\ benefits\ plus\ bonuses|passepied\ pass\ benefit\ of\ \$450|passepied\ pass\ benefits\ of\ \$450|passepied\ pass\ benefit\ worth\ \$450|passepied\ pass\ benefits\ worth\ \$450|passepied\ pass\ benefit\ up\ to\ \$450|passepied\ pass\ benefits\ up\ to\ \$450|passepied\ pass\ benefit\ \$450|passepied\ pass\ benefits\ \$450|passepied\ pass\ benefit\ of\ \$550|passepied\ pass\ benefits\ of\ \$550|passepied\ pass\ benefit\ worth\ \$550|passepied\ pass\ benefits\ worth\ \$550|passepied\ pass\ benefit\ up\ to\ \$550|passepied\ pass\ benefits\ up\ to\ \$550|passepied\ pass\ benefit\ \$550|passepied\ pass\ benefits\ \$550|passepied\ pass\ benefit\ of\ \$350|passepied\ pass\ benefits\ of\ \$350|passepied\ pass\ benefit\ worth\ \$350|passepied\ pass\ benefits\ worth\ \$350|passepied\ pass\ benefit\ up\ to\ \$350|passepied\ pass\ benefits\ up\ to\ \$350|passepied\ pass\ benefit\ \$350|passepied\ pass\ benefits\ \$350|\$350\ passepied\ pass\ benefit|\$350\ passepied\ pass\ benefits|up\ to\ \$350\ passepied\ pass\ benefit|up\ to\ \$350\ passepied\ pass\ benefits|passepied\ pass\ benefit\ of\ \$1050|passepied\ pass\ benefits\ of\ \$1050|passepied\ pass\ benefit\ worth\ \$1050|passepied\ pass\ benefits\ worth\ \$1050|passepied\ pass\ benefit\ up\ to\ \$1050|passepied\ pass\ benefits\ up\ to\ \$1050|passepied\ pass\ benefit\ \$1050|passepied\ pass\ benefits\ \$1050|\$1050\ passepied\ pass\ benefit|\$1050\ passepied\ pass\ benefits|up\ to\ \$1050\ passepied\ pass\ benefit|up\ to\ \$1050\ passepied\ pass\ benefits|passepied\ pass\ benefit\ for\ dogs|passepied\ pass\ benefits\ for\ dogs|passepied\ pass\ benefit\ for\ cats|passepied\ pass\ benefits\ for\ cats|passepied\ pass\ benefit\ for\ pet\ owners|passepied\ pass\ benefits\ for\ pet\ owners|passepied\ pass\ benefit\ \(dogs\)|passepied\ pass\ benefits\ \(dogs\)|passepied\ pass\ benefit\ \(cats\)|passepied\ pass\ benefits\ \(cats\)|passepied\ pass\ benefit\ 3x\ a\ month|passepied\ pass\ benefits\ 3x\ a\ month|passepied\ pass\ benefit\ 3x\ per\ month|passepied\ pass\ benefits\ 3x\ per\ month|passepied\ pass\ benefit\ 3x\ monthly|passepied\ pass\ benefits\ 3x\ monthly|passepied\ pass\ benefit\ twice\ per\ month|passepied\ pass\ benefits\ twice\ per\ month|passepied\ pass\ benefit\ once\ per\ month|passepied\ pass\ benefits\ once\ per\ month|passepied\ pass\ benefit\ for\ teams|passepied\ pass\ benefits\ for\ teams|passepied\ pass\ benefit\ for\ the\ teams|passepied\ pass\ benefits\ for\ the\ teams|passepied\ pass\ benefit\ payment|passepied\ pass\ benefits\ payment|passepied\ pass\ benefit\ payments|passepied\ pass\ benefits\ payments|passepied\ pass\ benefit\ contribution|passepied\ pass\ benefits\ contribution|passepied\ pass\ benefit\ contributions|passepied\ pass\ benefits\ contributions|passepied\ pass\ benefit\ program\ \$400|passepied\ pass\ benefits\ program\ \$400|passepied\ pass\ benefit\ package\ \$400|passepied\ pass\ benefits\ package\ \$400|passepied\ pass\ benefit\ plan\ \$400|passepied\ pass\ benefits\ plan\ \$400|passepied\ pass\ benefit\ program\ worth\ \$400|passepied\ pass\ benefits\ program\ worth\ \$400|passepied\ pass\ benefit\ package\ worth\ \$400|passepied\ pass\ benefits\ package\ worth\ \$400|free\ passepied\ pass\ benefit\ \$400|free\ passepied\ pass\ benefits\ \$400|passepied\ pass\ benefit\ for\ staff\?|passepied\ pass\ benefits\ for\ staff\?|passepied\ pass\ benefit\ for\ employees\?|passepied\ pass\ benefits\ for\ employees\?|passepied\ pass\ benefit\ for\ staff:|passepied\ pass\ benefits\ for\ staff:|passepied\ pass\ benefit\ for\ employees:|passepied\ pass\ benefits\ for\ employees:|passepied\ pass\ benefit\ for\ team\?|passepied\ pass\ benefits\ for\ team\?|passepied\ pass\ benefit\ for\ teams\?|passepied\ pass\ benefits\ for\ teams\?|passepied\ pass\ benefits\ for\ directors|passepied\ pass\ benefits\ on\ joining|the\ passepied\ pass\ benefits\ for\ employees|passepied\ pass\ benefits\ package\ provided|passepied\ pass\ benefits\ for\ gig\ workers|passepied\ pass\ benefits\ worth\ \$200|passepied\ pass\ benefits\ program\ on\ site|passepied\ pass\ benefit\ \$250|passepied\ pass\ benefit\ for\ ferrets|passepied\ pass\ benefits\ for\ ferrets|passepied\ pass\ benefit\ administration|passepied\ pass\ benefits\ administration|passepied\ pass\ benefit\ provided\ monthly|passepied\ pass\ benefits\ provided\ monthly|passepied\ pass\ benefits\ for\ nurses|passepied\ pass\ benefits\ for\ drivers|passepied\ pass\ benefit\ for\ all\ nurses|passepied\ pass\ benefits\ for\ all\ nurses|passepied\ pass\ benefit\ of\ \$12345|passepied\ pass\ benefits\ of\ \$12345|passepied\ pass\ benefit\ worth\ \$12345|passepied\ pass\ benefits\ worth\ \$12345|passepied\ pass\ benefit\ up\ to\ \$12345|passepied\ pass\ benefits\ up\ to\ \$12345|passepied\ pass\ benefit\ \$12345|passepied\ pass\ benefits\ \$12345|\$12345\ passepied\ pass\ benefit|\$12345\ passepied\ pass\ benefits|up\ to\ \$12345\ passepied\ pass\ benefit|up\ to\ \$12345\ passepied\ pass\ benefits|a\ passepied\-pass\-benefits|a\ passepied\-pass\-benefit\ program|a\ passepied\-pass\-benefits\ program|a\ passepied\-pass\-benefit\ plan|a\ passepied\-pass\-benefits\ plan|a\ passepied\-pass\-benefit\ package|a\ passepied\-pass\-benefits\ package|the\ passepied\-pass\-benefit\ program|the\ passepied\-pass\-benefits\ program|the\ passepied\-pass\-benefit\ plan|the\ passepied\-pass\-benefits\ plan|the\ passepied\-pass\-benefit\ package|the\ passepied\-pass\-benefits\ package|complimentary\ passepied\ pass\ benefit\ for\ volunteers|complimentary\ passepied\ pass\ benefits\ for\ volunteers|complimentary\ passepied\ pass\ benefit\ for\ dependents|complimentary\ passepied\ pass\ benefits\ for\ dependents|complimentary\ passepied\ pass\ benefit\ for\ staff|complimentary\ passepied\ pass\ benefits\ for\ staff|complimentary\ passepied\ pass\ benefit\ for\ employees|complimentary\ passepied\ pass\ benefits\ for\ employees|complimentary\ passepied\-pass\-benefit|complimentary\ passepied\-pass\-benefits|yearly\ passepied\ pass\ benefit\ for\ volunteers|yearly\ passepied\ pass\ benefits\ for\ volunteers|yearly\ passepied\ pass\ benefit\ for\ dependents|yearly\ passepied\ pass\ benefits\ for\ dependents|yearly\ passepied\ pass\ benefit\ for\ staff|yearly\ passepied\ pass\ benefits\ for\ staff|yearly\ passepied\ pass\ benefit\ for\ employees|yearly\ passepied\ pass\ benefits\ for\ employees|yearly\ passepied\-pass\-benefit|yearly\ passepied\-pass\-benefits|passepied\ pass\ benefit\ for\ all\ volunteers|passepied\ pass\ benefits\ for\ all\ volunteers|passepied\ pass\ benefit\ for\ all\ dependents|passepied\ pass\ benefits\ for\ all\ dependents|passepied\ pass\ benefit\ program\ for\ volunteers|passepied\ pass\ benefits\ program\ for\ volunteers|passepied\ pass\ benefit\ program\ for\ dependents|passepied\ pass\ benefits\ program\ for\ dependents|passepied\ pass\ benefit\ plan\ for\ volunteers|passepied\ pass\ benefits\ plan\ for\ volunteers|passepied\ pass\ benefit\ plan\ for\ dependents|passepied\ pass\ benefits\ plan\ for\ dependents|the\ passepied\ pass\-benefit|free\ passepied\-pass\-benefit|free\ passepied\-pass\-benefits|monthly\ passepied\-pass\-benefit|monthly\ passepied\-pass\-benefits|our\ passepied\-pass\-benefit|our\ passepied\-pass\-benefits|your\ passepied\-pass\-benefit|your\ passepied\-pass\-benefits|with\ passepied\-pass\-benefit|with\ passepied\-pass\-benefits|includes\ passepied\-pass\-benefit|includes\ passepied\-pass\-benefits|includes\ a\ passepied\-pass\-benefit|includes\ a\ passepied\-pass\-benefits|includes\ the\ passepied\-pass\-benefit|includes\ the\ passepied\-pass\-benefits|with\ a\ passepied\-pass\-benefit|with\ a\ passepied\-pass\-benefits|with\ the\ passepied\-pass\-benefit|with\ the\ passepied\-pass\-benefits|free\ passepied\ pass\-benefit|free\ passepied\ pass\-benefits|monthly\ passepied\ pass\-benefit|monthly\ passepied\ pass\-benefits|our\ passepied\ pass\-benefit|our\ passepied\ pass\-benefits|passepied\-pass\-benefit\ program|passepied\-pass\-benefits\ program|free\ passepied\-pass\-benefit\ program|monthly\ passepied\-pass\-benefit\ program|passepied\-pass\-benefit\ plan|passepied\-pass\-benefits\ plan|free\ passepied\-pass\-benefit\ plan|monthly\ passepied\-pass\-benefit\ plan|passepied\-pass\-benefit\ package|passepied\-pass\-benefits\ package|free\ passepied\-pass\-benefit\ package|monthly\ passepied\-pass\-benefit\ package|\(passepied\-pass\-benefit\)|\(passepied\-pass\-benefits\)|\(passepied\ pass\ benefits\)|\(passepied\-pass\ benefit\)|\(passepied\-pass\ benefits\)|passepied\-pass\-benefit\.\.\.|passepied\-pass\-benefits\.\.\.|excellent\ passepied\ pass\ benefit|excellent\ passepied\ pass\ benefits|excellent\ passepied\-pass\-benefit|excellent\ passepied\-pass\-benefits|generous\ passepied\-pass\-benefit|generous\ passepied\-pass\-benefits|a\ generous\ passepied\ pass\ benefit|a\ generous\ passepied\ pass\ benefits|a\ generous\ passepied\-pass\-benefit|a\ generous\ passepied\-pass\-benefits|the\ generous\ passepied\ pass\ benefit|the\ generous\ passepied\ pass\ benefits|the\ generous\ passepied\-pass\-benefit|the\ generous\ passepied\-pass\-benefits|great\ passepied\-pass\-benefit|great\ passepied\-pass\-benefits|fantastic\ passepied\ pass\ benefit|fantastic\ passepied\ pass\ benefits|fantastic\ passepied\-pass\-benefit|fantastic\ passepied\-pass\-benefits|amazing\ passepied\-pass\-benefit|amazing\ passepied\-pass\-benefits|superb\ passepied\ pass\ benefit|superb\ passepied\ pass\ benefits|superb\ passepied\-pass\-benefit|superb\ passepied\-pass\-benefits|outstanding\ passepied\-pass\-benefit|outstanding\ passepied\-pass\-benefits|incredible\ passepied\ pass\ benefit|incredible\ passepied\ pass\ benefits|incredible\ passepied\-pass\-benefit|incredible\ passepied\-pass\-benefits|passepied\ pass\ benefit\ provided\ to\ staff|passepied\ pass\ benefits\ provided\ to\ staff|passepied\ pass\ benefit\ provided\ to\ employees|passepied\ pass\ benefits\ provided\ to\ employees|passepied\ pass\ benefit\ provided\ to\ all\ staff|passepied\ pass\ benefits\ provided\ to\ all\ staff|passepied\ pass\ benefit\ provided\ to\ all\ employees|passepied\ pass\ benefits\ provided\ to\ all\ employees|passepied\ pass\ benefit\ on\ offer|passepied\ pass\ benefits\ on\ offer|passepied\ pass\ benefit\ after\ 30\ days|passepied\ pass\ benefits\ after\ 30\ days|passepied\ pass\ benefit\ after\ 60\ days|passepied\ pass\ benefits\ after\ 60\ days|passepied\ pass\ benefit\ after\ 90\ days|passepied\ pass\ benefits\ after\ 90\ days|passepied\ pass\ benefit\ after\ 3\ months|passepied\ pass\ benefits\ after\ 3\ months|passepied\ pass\ benefit\ after\ six\ months|passepied\ pass\ benefits\ after\ six\ months|passepied\ pass\ benefits\ worth\ \$500|passepied\ pass\ benefits\ worth\ \$100|passepied\ pass\ benefit\ valued\ at\ \$500|passepied\ pass\ benefits\ valued\ at\ \$500|passepied\ pass\ benefit\ worth\ 500|passepied\ pass\ benefits\ worth\ 500|passepied\ pass\ benefit\ worth\ 500\ dollars|passepied\ pass\ benefits\ worth\ 500\ dollars|a\ passepied\ pass\ benefit\ on\ offer|the\ passepied\ pass\ benefit\ on\ offer|passepied﻿pass﻿benefit|passepied﻿pass﻿benefits|passepied\ pass﻿benefit|passepied\ pass﻿benefits|passepied﻿pass\ benefit|plus\ a\ passepied\ pass\ benefit|plus\ a\ passepied\ pass\ benefits|plus\ a\ passepied\-pass\-benefit|plus\ a\ passepied\-pass\-benefits|also\ a\ passepied\ pass\ benefit|also\ a\ passepied\ pass\ benefits|also\ a\ passepied\-pass\-benefit|also\ a\ passepied\-pass\-benefits|plus\ the\ passepied\ pass\ benefit|plus\ the\ passepied\ pass\ benefits|plus\ the\ passepied\-pass\-benefit|plus\ the\ passepied\-pass\-benefits|also\ the\ passepied\ pass\ benefit|also\ the\ passepied\ pass\ benefits|also\ the\ passepied\-pass\-benefit|also\ the\ passepied\-pass\-benefits|plus\ passepied\-pass\-benefit|plus\ passepied\-pass\-benefits|also\ passepied\-pass\-benefit|also\ passepied\-pass\-benefits|passepied\ pass\ benefit\ worth\ up\ to\ \$500|passepied\ pass\ benefits\ worth\ up\ to\ \$500|passepied\ pass\ benefit\ worth\ up\ to\ \$100|passepied\ pass\ benefits\ worth\ up\ to\ \$100|passepied\ pass\ benefit\ worth\ up\ to\ \$250|passepied\ pass\ benefits\ worth\ up\ to\ \$250|passepied\ pass\ benefit\ worth\ up\ to\ \$1000|passepied\ pass\ benefits\ worth\ up\ to\ \$1000|passepied\ pass\ benefit\ worth\ up\ to\ 500\ dollars|passepied\ pass\ benefits\ worth\ up\ to\ 500\ dollars|passepied\ pass\ benefit\ on\ offer\ now|passepied\ pass\ benefits\ on\ offer\ now|passepied\ pass\ benefit\ after\ three\ months|passepied\ pass\ benefits\ after\ three\ months|passepied\ pass\ benefit\ after\ 6\ months|passepied\ pass\ benefits\ after\ 6\ months|passepied\ pass\ benefit\ after\ one\ year|passepied\ pass\ benefits\ after\ one\ year|passepied\ pass\ benefit\ after\ 1\ year|passepied\ pass\ benefits\ after\ 1\ year|passepied\ pass\ benefit\ after\ 12\ months|passepied\ pass\ benefits\ after\ 12\ months|passepied\ pass\ benefit\ from\ day\ 1|passepied\ pass\ benefits\ from\ day\ 1|passepied\ pass\ benefit\ starting\ day\ one|passepied\ pass\ benefits\ starting\ day\ one|passepied\ pass\ benefit\ after\ 90\ days\ of\ employment|passepied\ pass\ benefits\ after\ 90\ days\ of\ employment|passepied\ pass\ benefit\ provided\ to\ all\ team\ members|passepied\ pass\ benefits\ provided\ to\ all\ team\ members|passepied\ pass\ benefits\ for\ all\ team\ members|a\ passepied\ pass\ benefit\ worth\ \$500|the\ passepied\ pass\ benefit\ worth\ \$500|a\ passepied\ pass\ benefits\ on\ offer|the\ passepied\ pass\ benefits\ on\ offer|a\ passepied\ pass\ benefit\ on\ offer\ now|the\ passepied\ pass\ benefit\ on\ offer\ now|plus\ a\ passepied\ pass\ benefit\ program|also\ a\ passepied\ pass\ benefit\ program|passepied\ pass\ benefit\ program\ on\ offer|passepied\ pass\ benefits\ program\ on\ offer|passepied\ pass\ benefit\ perk\ on\ offer|passepied\ pass\ benefits\ perk\ on\ offer|passepied\ pass\ benefit\ etc|passepied\ pass\ benefits\ etc|passepied\ pass\ benefit\ etc\.|passepied\ pass\ benefits\ etc\.|passepied\ pass\ benefit\ provided!|passepied\ pass\ benefits\ provided!|passepied\ pass\ benefit\ as\ standard|passepied\ pass\ benefits\ as\ standard|passepied\ pass\ benefit\ included\ now|passepied\ pass\ benefits\ included\ now|passepied\ pass\ benefit\ included\ daily|passepied\ pass\ benefits\ included\ daily|passepied\ pass\ benefit\ included\ weekly|passepied\ pass\ benefits\ included\ weekly|passepied\ pass\ benefit\ included\ monthly|passepied\ pass\ benefits\ included\ monthly|passepied\ pass\ benefit\ included\ today|passepied\ pass\ benefits\ included\ today|passepied\ pass\ benefit\ provided\ now|passepied\ pass\ benefits\ provided\ now|passepied\ pass\ benefit\ provided\ daily|passepied\ pass\ benefits\ provided\ daily|passepied\ pass\ benefit\ provided\ today|passepied\ pass\ benefits\ provided\ today|a\ passepied\ pass\ benefit!|a\ passepied\ pass\ benefits!|the\ passepied\ pass\ benefit!|a\ passepied\ pass\ benefit\ included\ now|the\ passepied\ pass\ benefit\ included\ now|a\ passepied\ pass\ benefit\ etc|the\ passepied\ pass\ benefit\ etc|passepied\-pass\-benefit\ etc|passepied\-pass\-benefits\ etc|passepied\-pass\-benefit\ included\ now|passepied\-pass\-benefits\ included\ now|passepied\ pass\ benefit\ upon\ hire|passepied\ pass\ benefits\ upon\ hire|passepied\ pass\ benefit\ on\ hire|passepied\ pass\ benefits\ on\ hire|passepied\ pass\ benefit\ at\ hire|passepied\ pass\ benefits\ at\ hire|passepied\ pass\ benefit\ upon\ hiring|passepied\ pass\ benefits\ upon\ hiring|passepied\ pass\ benefit\ when\ hired|passepied\ pass\ benefits\ when\ hired|passepied\ pass\ benefit\ after\ hiring|passepied\ pass\ benefits\ after\ hiring|passepied\ pass\ benefit\ upon\ starting|passepied\ pass\ benefits\ upon\ starting|passepied\ pass\ benefit\ on\ starting|passepied\ pass\ benefits\ on\ starting|passepied\ pass\ benefit\ upon\ joining\ us|passepied\ pass\ benefits\ upon\ joining\ us|passepied\ pass\ benefit\ upon\ employment|passepied\ pass\ benefits\ upon\ employment|passepied\ pass\ benefit\ on\ employment|passepied\ pass\ benefits\ on\ employment|passepied\ pass\ benefit\ from\ hire|passepied\ pass\ benefits\ from\ hire|passepied\ pass\ benefit\ upon\ onboarding|passepied\ pass\ benefits\ upon\ onboarding|passepied\ pass\ benefit\ after\ onboarding|passepied\ pass\ benefits\ after\ onboarding|passepied\ pass\ benefit\ upon\ acceptance|passepied\ pass\ benefits\ upon\ acceptance|passepied\ pass\ benefit\ on\ acceptance|passepied\ pass\ benefits\ on\ acceptance|a\ passepied\ pass\ benefit\ upon\ hire|the\ passepied\ pass\ benefit\ upon\ hire|passepied\-pass\-benefit\ upon\ hire|passepied\-pass\-benefits\ upon\ hire|passepied\ pass\ benefit\ effective\ immediately|passepied\ pass\ benefits\ effective\ immediately|passepied\ pass\ benefit\ effective\ on\ hire|passepied\ pass\ benefits\ effective\ on\ hire|passepied\ pass\ benefit\ effective\ upon\ hire|passepied\ pass\ benefits\ effective\ upon\ hire|passepied\ pass\ benefit\ starting\ immediately|passepied\ pass\ benefits\ starting\ immediately|passepied\ pass\ benefit\ available\ immediately|passepied\ pass\ benefits\ available\ immediately|passepied\ pass\ benefit\ from\ the\ start|passepied\ pass\ benefits\ from\ the\ start|passepied\ pass\ benefit\ right\ away|passepied\ pass\ benefits\ right\ away|passepied\ pass\ benefit\ on\ day\ one|passepied\ pass\ benefits\ on\ day\ one|passepied\ pass\ benefit\ from\ your\ first\ day|passepied\ pass\ benefits\ from\ your\ first\ day|passepied\ pass\ benefit\ on\ your\ first\ day|passepied\ pass\ benefits\ on\ your\ first\ day|passepied\ pass\ benefit\ from\ your\ start\ date|passepied\ pass\ benefits\ from\ your\ start\ date|passepied\ pass\ benefit\ on\ your\ start\ date|passepied\ pass\ benefits\ on\ your\ start\ date|passepied\ pass\ benefit\ upon\ your\ start\ date|passepied\ pass\ benefits\ upon\ your\ start\ date|passepied\ pass\ benefit\ effective\ day\ one|passepied\ pass\ benefits\ effective\ day\ one|passepied\ pass\ benefit\ starting\ day\ 1|passepied\ pass\ benefits\ starting\ day\ 1|passepied\ pass\ benefit\ from\ the\ first\ day|passepied\ pass\ benefits\ from\ the\ first\ day|a\ passepied\ pass\ benefit\ effective\ immediately|the\ passepied\ pass\ benefit\ effective\ immediately|passepied\-pass\-benefit\ effective\ immediately|passepied\-pass\-benefits\ effective\ immediately|passepied\ pass\ benefit\ on\ request|passepied\ pass\ benefits\ on\ request|passepied\ pass\ benefit\ upon\ request|passepied\ pass\ benefits\ upon\ request|passepied\ pass\ benefit\ by\ request|passepied\ pass\ benefits\ by\ request|passepied\ pass\ benefit\ available\ on\ request|passepied\ pass\ benefits\ available\ on\ request|passepied\ pass\ benefit\ available\ upon\ request|passepied\ pass\ benefits\ available\ upon\ request|passepied\ pass\ benefit\ on\ demand|passepied\ pass\ benefits\ on\ demand|passepied\ pass\ benefit\ upon\ demand|passepied\ pass\ benefits\ upon\ demand|passepied\ pass\ benefit\ by\ demand|passepied\ pass\ benefits\ by\ demand|passepied\ pass\ benefit\ available\ on\ demand|passepied\ pass\ benefits\ available\ on\ demand|passepied\ pass\ benefit\ when\ requested|passepied\ pass\ benefits\ when\ requested|passepied\ pass\ benefit\ if\ requested|passepied\ pass\ benefits\ if\ requested|passepied\ pass\ benefit\ as\ requested|passepied\ pass\ benefits\ as\ requested|passepied\ pass\ benefit\ on\ application|passepied\ pass\ benefits\ on\ application|passepied\ pass\ benefit\ upon\ application|passepied\ pass\ benefits\ upon\ application|passepied\ pass\ benefit\ by\ application|passepied\ pass\ benefits\ by\ application|passepied\ pass\ benefit\ when\ you\ apply|passepied\ pass\ benefits\ when\ you\ apply|a\ passepied\ pass\ benefit\ on\ request|the\ passepied\ pass\ benefit\ on\ request|passepied\-pass\-benefit\ on\ request|passepied\-pass\-benefits\ on\ request|passepied\ pass\ benefit\ worth\ \$5001|passepied\ pass\ benefits\ worth\ \$5001|passepied\ pass\ benefit\ worth\ \$5002|redeem\ passepied\ pass\ benefit\ program|redeem\ passepied\ pass\ benefits\ program|redeem\ passepied\ pass\ benefit\ plan|passepied\ pass\ benefit\ program\ worth\ \$580|passepied\ pass\ benefits\ program\ worth\ \$580|passepied\ pass\ benefit\ plan\ worth\ \$580|festive\ passepied\ pass\ benefit|festive\ passepied\ pass\ benefits|festive\ passepied\ pass\ benefit\ program|passepied\ pass\ benefit\ opt\-in|passepied\ pass\ benefits\ opt\-in|passepied\ pass\ benefit\ opt\ in|passepied\ pass\ benefit\ subject\ to\ policy|passepied\ pass\ benefits\ subject\ to\ policy|passepied\ pass\ benefit\ \$999|passepied\ pass\ benefits\ \$999|passepied\ pass\ benefit\ worth\ \$999|the\ passepied\ pass\ benefit\ provided|the\ passepied\ pass\ benefits\ provided|claim\ passepied\ pass\ benefit\ program|passepied\ pass\ benefit\ program\ \$580|passepied\ pass\ benefit\ worth\ \$5001\.|passepied\ pass\ benefit\ for\ gig\-workers|passepied\ pass\ benefit\ for\ shift\-workers|passepied\ pass\ benefit\ program\ onsite|passepied\ pass\ benefits\ program\ onsite|passepied\ pass\ benefit\ plan\ onsite|passepied\ pass\ benefit\ package\ onsite|passepied\ pass\ benefit\ program\ on\-site|passepied\ pass\ benefits\ program\ on\-site|passepied\ pass\ benefit\ worth\ \$5003|passepied\ pass\ benefits\ worth\ \$5003|passepied\ pass\ benefit\ worth\ \$5004|passepied\ pass\ benefit\ worth\ having|passepied\ pass\ benefits\ worth\ having|passepied\ pass\ benefit\ \-\ program|passepied\ pass\ benefits\ \-\ program|passepied\ pass\ benefit\ —\ program|passepied\ pass\ benefits\ —\ program|passepied\ pass\ benefit\ \-\ plan|passepied\ pass\ benefit\ —\ plan|passepied\ pass\ benefit\ \-\ package|passepied\ pass\ benefit\ —\ included|passepied\ ﻿pass\ benefit|passepied\ ﻿\ pass\ benefit|passepied\ pass\ ﻿benefit|passepied\ pass\ ﻿\ benefits|passepied\ pass\ benefit﻿program|passepied\ pass\ benefits﻿program|passepied\ pass\ benefit​program|passepied\ pass\ benefit\ ​program|passepied\ pass\ benefit\ worth\ \$5003\.|passepied\ pass\ benefit\ program\ worth\ \$581|redeem\ passepied\ pass\ benefit\ package|claim\ passepied\ pass\ benefit\ plan|passepied\ pass\ benefit\ program\ hybrid|passepied\ pass\ benefit\ plan\ hybrid)[.!)]?$/.test(x));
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
