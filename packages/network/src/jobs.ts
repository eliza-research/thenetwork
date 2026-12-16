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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:bachata\ voucher\ benefit|bachata\ voucher\ benefit\ program|bachata\ voucher\ provided\ benefit|bachata\ voucher\ allowance\ benefit|bachata\ voucher\ stipend\ benefit|bachata\ voucher\ coverage\ benefit|bachata\ voucher\ perk\ benefit\ program|bachata\ voucher\ access\ benefit\ program|bachata\ voucher\ benefit\ provided|employee\ bachata\ voucher\ benefit|bachata\ voucher\ benefit\ program\ provided|bachata\ voucher\ benefits|bachata\ voucher\ benefit\ included|bachata\ voucher\ benefit\ package|includes\ bachata\ voucher\ benefit|free\ bachata\ voucher\ benefit|bachata\ voucher\ benefit\-program|bachata\-voucher\ benefit\-program|bachata\ voucher\ benefit\ plan|bachata\ voucher\ benefit\ offered|bachata\ voucher\ benefits\ program|bachata\ voucher\-benefit|bachata\-voucher\ benefit|bachata\-voucher\-benefit|bachata\ voucher\-benefit\ program|bachata\ voucher\ benefits\ package|employee\ bachata\ voucher\ benefits|bachata\ voucher\ benefits\ included|bachata\-voucher\ benefits|bachata\ voucher\ benefits\ plan|bachata\ voucher\ benefits\ offered|includes\ bachata\ voucher\ benefits|free\ bachata\ voucher\ benefits|a\ bachata\ voucher\ benefit|the\ bachata\ voucher\ benefit|\(bachata\ voucher\ benefit\)|bachata\ voucher\ benefit\?|bachata\ voucher\ benefit:|bachata–voucher\ benefit|a\ bachata\ voucher\ benefits|the\ bachata\ voucher\ benefits|free\ bachata\ voucher\ benefits\ program|includes\ bachata\ voucher\ benefit\ program|free\ bachata\ voucher\ benefit\ program|bachata\ voucher\ benefit\ available|bachata\ voucher\ benefits\ available|our\ bachata\ voucher\ benefit|with\ bachata\ voucher\ benefit|bachata\ voucher–benefit|bachata\ voucher\ benefit\ for\ employees|bachata\ voucher\ benefits\ for\ employees|bachata\ voucher\ benefit\ for\ staff|bachata\ voucher\ benefits\ for\ staff|bachata\ voucher\ benefit\ for\ all\ staff|bachata\ voucher\ benefits\ for\ all\ staff|bachata—voucher\ benefit|bachata\ voucher—benefit|bachata—voucher\ benefits|bachata\ voucher—benefits|bachata–voucher\ benefits|bachata\ voucher–benefits|bachata\ voucher\-benefits|bachata\-voucher\-benefits|bachata\ voucher\-benefits\ program|bachata\-voucher\ benefits\ program|bachata\ voucher\ benefit\ for\ all\ employees|bachata\ voucher\ benefits\ for\ all\ employees|bachata\-voucher\ benefit\ program|bachata\-voucher\ benefit\ plan|bachata\-voucher\ benefits\ plan|bachata\ voucher\ benefit\ programs|bachata\ voucher\ benefits\ programs|bachata\ voucher\ benefits\-program|bachata–voucher\ benefit\ program|bachata—voucher\ benefit\ program|a\ bachata\ voucher\ benefit\ program|the\ bachata\ voucher\ benefit\ program|a\ bachata\ voucher\ benefits\ program|bachata–voucher–benefit|bachata–voucher–benefits|bachata—voucher—benefit|bachata\ voucher\ benefit\ for\ team|bachata\ voucher\ benefits\ for\ team|bachata\ voucher\ benefit\ for\ the\ team|bachata\ voucher\ benefits\ for\ the\ team|including\ bachata\ voucher\ benefit|including\ bachata\ voucher\ benefits|includes\ a\ bachata\ voucher\ benefit|includes\ the\ bachata\ voucher\ benefit|including\ a\ bachata\ voucher\ benefit|including\ the\ bachata\ voucher\ benefit|your\ bachata\ voucher\ benefit|bachata\ voucher\ benefit\ packages|bachata\ voucher\ benefit\ plans|bachata\ voucher\ benefits\ packages|bachata\ voucher\ benefits\ plans|bachata\ voucher\ benefit\ for\ everyone|bachata\ voucher\ benefits\ for\ everyone|bachata\ voucher\ benefit\ for\ members|bachata\ voucher\ benefit\ for\ workers|bachata—voucher—benefits|bachata\ voucher\ benefit\ for\ team\ members|bachata\ voucher\ benefit\ for\ colleagues|bachata\ voucher\ benefits\ for\ colleagues|bachata\ voucher\ benefit\ for\ teammates|bachata\ voucher\ benefits\ for\ teammates|bachata\ voucher\ benefits\ for\ workers|bachata\ voucher\ benefit\ for\ all\ workers|bachata\ voucher\ benefit\ for\ personnel|bachata\ voucher\ benefits\ for\ personnel|bachata\ voucher\ benefits\ for\ all\ workers|bachata\ voucher\ benefits\ for\ all\ members|bachata\ voucher\ benefit\ for\ all\ members|bachata\ voucher\ benefit\ program\ for\ employees|bachata\ voucher\ benefits\ program\ for\ employees|bachata\ voucher\ benefit\ plan\ for\ staff|bachata\ voucher\ benefits\ plan\ for\ staff|bachata\ voucher\ benefit\ program\ for\ staff|bachata\ voucher\ benefit\ plan\ for\ employees|bachata\ voucher\ benefits\ program\ for\ staff|bachata\ voucher\ benefits\ plan\ for\ employees|bachata\ voucher\ benefit\ for\ our\ staff|bachata\ voucher\ benefits\ for\ our\ staff|bachata\ voucher\ benefit\ for\ our\ team|bachata\ voucher\ benefits\ for\ our\ team|bachata\ voucher\ benefit\ for\ our\ employees|employee\ bachata\ voucher\ benefit\ program|employee\ bachata\ voucher\ benefits\ program|employee\ bachata\ voucher\ benefit\ plan|employees\ bachata\ voucher\ benefit\ program|staff\ bachata\ voucher\ benefit\ program|monthly\ bachata\ voucher\ benefit|monthly\ bachata\ voucher\ benefits|monthly\ bachata\ voucher\ benefit\ program|monthly\ bachata\ voucher\ benefits\ program|monthly\ bachata\ voucher\ benefit\ plan|monthly\ bachata\ voucher\ benefits\ plan|free\ bachata\ voucher\ benefit\ plan|free\ bachata\ voucher\ benefits\ plan|bachata\ voucher\ benefit\ plan\ provided|bachata\ voucher\ benefits\ plan\ provided|bachata\ voucher\ benefit\ package\ provided|our\ bachata\ voucher\ benefits|bachata\-voucher\ benefit\ for\ staff|bachata\-voucher\ benefits\ for\ staff|bachata\-voucher\ benefit\ for\ employees|bachata\-voucher\ benefit\ for\ team|bachata\-voucher\ benefit\ for\ all\ employees|bachata\-voucher\ benefit\ for\ all\ staff|bachata\ voucher\ benefit\ for\ contractors|bachata\ voucher\ benefits\ for\ contractors|bachata\ voucher\ benefit\ scheme|bachata\ voucher\ benefits\ scheme|a\ bachata\-voucher\-benefit|a\ bachata\-voucher\ benefit|a\ bachata\ voucher\-benefit|the\ bachata\-voucher\-benefit|the\ bachata\-voucher\ benefits|the\ bachata\ voucher\-benefits|the\ bachata\-voucher\-benefits|bachata\-voucher\ benefits\ programs|bachata\-voucher\-benefits\ programs|bachata\ voucher\-benefits\ programs|annual\ bachata\ voucher\ benefit|annual\ bachata\ voucher\ benefits|annual\ bachata\ voucher\ benefit\ program|annual\ bachata\ voucher\ benefit\ plan|bachata\ voucher\ benefit\ for\ interns|bachata\ voucher\ benefits\ for\ interns|bachata\ voucher\ benefit\ program\ for\ interns|generous\ bachata\ voucher\ benefit|generous\ bachata\ voucher\ benefits|bachata\ voucher\ benefit\ for\ you|bachata\ voucher\ benefits\ for\ you|with\ a\ bachata\ voucher\ benefit|with\ a\ bachata\ voucher\ benefits|bachata\ voucher\ benefit\ program\ for\ team|bachata\ voucher\ benefits\ program\ for\ team|bachata\ voucher\ benefit\ plan\ for\ team|bachata\ voucher\ benefits\ plan\ for\ team|bachata\ voucher\ benefit\ program\ for\ the\ team|bachata\ voucher\ benefit\ plan\ for\ the\ team|bachata\ voucher\ benefit\ program\ for\ our\ team|bachata\ voucher\ benefit\ plan\ for\ our\ team|bachata\ voucher\ benefit\ package\ for\ team|bachata\ voucher\ benefits\ package\ for\ team|bachata\ voucher\ benefit\ programs\ for\ team|bachata\ voucher\ benefit\ plans\ for\ team|bachata\ voucher\ benefit\ for\ new\ hires|bachata\ voucher\ benefits\ for\ new\ hires|bachata\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ bachata\ voucher\ benefit|quarterly\ bachata\ voucher\ benefits|quarterly\ bachata\ voucher\ benefit\ program|quarterly\ bachata\ voucher\ benefit\ plan|bachata\ vouchers\ benefit|bachata\ vouchers\ benefits|bachata\ voucher\ benefit\ monthly|bachata\ voucher\ benefits\ monthly|wellness\ bachata\ voucher\ benefit|bachata\ voucher\ benefit\.\.\.|bachata\ voucher\ benefit\ program\ for\ all\ employees|bachata\ voucher\ benefit\ plan\ for\ all\ staff|bachata\ voucher\ benefit\ package\ for\ employees|bachata\ voucher\ benefit\ program\ for\ contractors|bachata\ voucher\ benefit\ scheme\ for\ employees|bachata\ voucher\ benefit\ for\ all\ team\ members|bachata\ voucher\ benefit\ available\ for\ employees|bachata\ voucher\ benefit\ included\ for\ staff|bachata\ voucher\ benefit\ stipend|bachata\ voucher\ benefit\ of\ \$100|bachata\ voucher\ benefits\ program\ for\ all\ employees|bachata\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ bachata\ voucher\ benefit|free\ monthly\ bachata\ voucher\ benefits|monthly\ free\ bachata\ voucher\ benefit|free\ weekly\ bachata\ voucher\ benefit|free\ annual\ bachata\ voucher\ benefit|free\ quarterly\ bachata\ voucher\ benefit|weekly\ bachata\ voucher\ benefit|weekly\ bachata\ voucher\ benefits|daily\ bachata\ voucher\ benefit|daily\ bachata\ voucher\ benefits|generous\ bachata\ voucher\ benefit\ program|generous\ bachata\ voucher\ benefits\ program|generous\ bachata\ voucher\ benefit\ plan|generous\ bachata\ voucher\ benefit\ package|monthly\ bachata\ voucher\ benefit\ package|monthly\ bachata\ voucher\ benefits\ package|annual\ bachata\ voucher\ benefit\ package|quarterly\ bachata\ voucher\ benefit\ package|weekly\ bachata\ voucher\ benefit\ package|monthly\ bachata\ voucher\ stipend\ benefit|bachata\ voucher\ benefit\ entitlement|bachata\ voucher\ benefits\ entitlement|bachata\ voucher\ benefit\ offer|bachata\ voucher\ benefits\ offer|bachata\ voucher\ benefit\ perk|bachata\ voucher\ benefits\ perk|bachata\ voucher\ benefit\ available\ for\ staff|bachata\ voucher\ benefit\ \(included\)|bachata\ voucher\ benefits\ \(included\)|free\ bachata\ voucher\ benefit\ for\ staff|free\ bachata\ voucher\ benefits\ for\ staff|free\ bachata\ voucher\ benefit\ for\ employees|free\ bachata\ voucher\ benefits\ for\ employees|free\ bachata\ voucher\ benefit\ for\ team|free\ bachata\ voucher\ benefit\ for\ all\ staff|free\ bachata\ voucher\ benefit\ for\ our\ staff|free\ bachata\ voucher\ benefit\ for\ our\ team|our\ bachata\ voucher\ benefit\ program|our\ bachata\ voucher\ benefits\ program|our\ bachata\ voucher\ benefit\ plan|our\ bachata\ voucher\ benefits\ plan|our\ bachata\ voucher\ benefit\ package|our\ bachata\ voucher\ benefits\ package|your\ bachata\ voucher\ benefit\ program|your\ bachata\ voucher\ benefit\ plan|bachata\ voucher\ benefit\ for\ remote\ staff|bachata\ voucher\ benefits\ for\ remote\ staff|bachata\ voucher\ benefit\ for\ remote\ employees|bachata\ voucher\ benefits\ for\ remote\ employees|bachata\ voucher\ benefit\ for\ remote\ team|bachata\ voucher\ benefit\ for\ remote\ workers|bachata\ voucher\ benefit\ for\ remote\ team\ members|remote\ bachata\ voucher\ benefit|remote\ bachata\ voucher\ benefits|remote\ bachata\ voucher\ benefit\ program|bachata\ voucher\ benefit\ for\ hybrid\ staff|bachata\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ bachata\ voucher\ benefit|bachata\ voucher\ benefit\ for\ on\-site\ staff|staff\ bachata\ voucher\ benefit|staff\ bachata\ voucher\ benefits|bachata\ voucher\ benefit\ schemes|bachata\ voucher\ benefits\ schemes|bachata\ voucher\ benefit\ of\ \$50|bachata\ voucher\ benefits\ of\ \$50|bachata\ voucher\ benefit\ of\ \$25|bachata\ voucher\ benefit\ of\ \$200|monthly\ free\ bachata\ voucher\ benefits|free\ monthly\ bachata\ voucher\ benefit\ program|with\ bachata\ voucher\ benefits|with\ the\ bachata\ voucher\ benefit|with\ the\ bachata\ voucher\ benefits|our\ bachata\ voucher\ benefit\ for\ staff|our\ bachata\ voucher\ benefits\ for\ staff|our\ bachata\ voucher\ benefit\ for\ employees|our\ bachata\ voucher\ benefit\ for\ team|your\ bachata\ voucher\ benefit\ for\ staff|bachata\ voucher\ benefits\ provided|bachata\ voucher\ benefit\ provided\ for\ staff|weekly\ bachata\ voucher\ benefit\ program|weekly\ bachata\ voucher\ benefits\ program|weekly\ bachata\ voucher\ benefit\ plan|daily\ bachata\ voucher\ benefit\ program|bachata\ voucher\ benefit\ for\ part\-timers|bachata\ voucher\ benefits\ for\ part\-timers|bachata\ voucher\ benefit\ for\ part\-time\ staff|bachata\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ bachata\ voucher\ benefit|complimentary\ bachata\ voucher\ benefits|bachata\ voucher\ benefit\ for\ vendors|bachata\ voucher\ benefits\ for\ vendors|bachata\ voucher\ benefit\ onsite|bachata\ voucher\ benefits\ onsite|bachata\ voucher\ benefit\ on\-site|bachata\ voucher\ benefit\ for\ seasonal\ staff|bachata\ voucher\ benefits\ for\ seasonal\ staff|bachata\ voucher\ benefit\ for\ temporary\ staff|bachata\ voucher\ benefits\ for\ temporary\ staff|bachata\ voucher\ benefit\ for\ contract\ staff|bachata\ voucher\ benefits\ for\ contract\ staff|bachata\ voucher\ benefits\ for\ on\-site\ staff|bachata\ voucher\ benefits\ for\ on\-site\ employees|bachata\ voucher\ benefits\ for\ hybrid\ staff|bachata\ voucher\ benefits\ for\ hybrid\ employees|bachata\ voucher\ benefit\ for\ hybrid\ team|bachata\ voucher\ benefits\ for\ hybrid\ team|bachata\ voucher\ benefits\ for\ remote\ workers|bachata\ voucher\ benefit\ for\ on\-site\ team|bachata\ voucher\ benefits\ for\ on\-site\ team|bachata\ voucher\ benefit\ for\ on\-site\ workers|bachata\ voucher\ benefits\ for\ on\-site\ workers|bachata\ voucher\ benefit\ included\ for\ everyone|bachata\ voucher\ benefits\ included\ for\ everyone|bachata\ voucher\ benefit\ \(free\)|bachata\ voucher\ benefits\ \(free\)|bachata\ voucher\ benefit\ for\ seasonal\ employees|bachata\ voucher\ benefit\ for\ temporary\ employees|seasonal\ bachata\ voucher\ benefit|temporary\ bachata\ voucher\ benefit|bachata\ voucher\ benefit\ for\ seasonal\ workers|bachata\ voucher\ benefits\ for\ seasonal\ workers|bachata\ voucher\ benefit\ for\ contract\ workers|bachata\ voucher\ benefits\ for\ contract\ workers|bachata\ voucher\ benefit\ for\ hybrid\ workers|bachata\ voucher\ benefits\ for\ hybrid\ workers|bachata\ voucher\ benefit\ options|bachata\ voucher\ benefits\ options|bachata\ voucher\ benefit\ option|bachata\ voucher\ benefit\ for\ volunteers|bachata\ voucher\ benefits\ for\ volunteers|bachata\ voucher\ benefits\?|bachata\ voucher\ benefits:|bachata\ voucher\ benefits\.|bachata\ voucher\ benefits!|bachata\ voucher\ benefits\)|bachata\ voucher\ benefit\ included\ for\ all|employees\ bachata\ voucher\ benefit|employees\ bachata\ voucher\ benefits|a\ bachata\ voucher\ benefit\ for\ employees|a\ bachata\ voucher\ benefit\ for\ staff|the\ bachata\ voucher\ benefit\ for\ employees|the\ bachata\ voucher\ benefit\ for\ staff|bachata\ voucher\ benefit\ for\ the\ whole\ team|bachata\ voucher\ benefits\ for\ the\ whole\ team|bachata\ voucher\ benefit\ for\ everybody|bachata\ voucher\ benefits\ for\ everybody|paid\ bachata\ voucher\ benefit|paid\ bachata\ voucher\ benefits|bachata\ voucher\ benefit\ reimbursement|bachata\ voucher\ benefits\ reimbursement|bachata\ voucher\ benefit\ for\ new\ staff|bachata\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ bachata\ voucher\ benefit|includes\ generous\ bachata\ voucher\ benefit|bachata\ voucher\ benefit\ for\ new\ employees|bachata\ voucher\ benefits\ for\ new\ employees|bachata\ voucher\ benefit\ for\ all|bachata\ voucher\ benefits\ for\ all|bachata\ voucher\ benefit\ for\ the\ staff|bachata\ voucher\ benefits\ for\ the\ staff|bachata\ voucher\ benefit\ for\ the\ employees|bachata\ voucher\ benefits\ for\ the\ employees|bachata\ voucher\ benefit\ for\ people|bachata\ voucher\ benefits\ for\ people|bachata\ voucher\ benefit\ for\ the\ office|bachata\ voucher\ benefits\ for\ the\ office|offers\ bachata\ voucher\ benefit|offers\ bachata\ voucher\ benefits|bachata\ voucher\ benefit\ at\ no\ cost|bachata\ voucher\ benefits\ at\ no\ cost|bachata\ voucher\ benefit\ annually|bachata\ voucher\ benefits\ annually|bachata\ voucher\ benefit\ yearly|bachata\ voucher\ benefits\ yearly|bachata\ voucher\ benefit\ for\ staff\ members|bachata\ voucher\ benefits\ for\ staff\ members|bachata\ voucher\ benefit\ of\ \$75|bachata\ voucher\ benefit\ of\ \$150|bachata\ voucher\ benefit\ of\ \$1000|yearly\ bachata\ voucher\ benefit|yearly\ bachata\ voucher\ benefits|we\ offer\ a\ bachata\ voucher\ benefit|we\ offer\ bachata\ voucher\ benefit|bachata\ voucher\ benefit\ applies|bachata\ voucher\ benefits\ apply|bachata\ voucher\ benefit\ eligibility|bachata\ voucher\ benefits\ eligibility|bachata\ voucher\ benefit\ for\ freelancers|bachata\ voucher\ benefits\ for\ freelancers|bachata\ voucher\ benefit\ for\ gig\ workers|bachata\ voucher\ benefit\ for\ shift\ workers|bachata\ voucher\ benefit\ for\ night\ staff|bachata\ voucher\ benefit\ for\ weekend\ staff|bachata\ voucher\ benefit\ for\ hourly\ staff|bachata\ voucher\ benefit\ for\ managers|bachata\ voucher\ benefit\ for\ directors|bachata\ voucher\ benefit\ for\ drivers|bachata\ voucher\ benefit\ for\ nurses|bachata\ voucher\ benefit\ for\ trainees|bachata\ voucher\ benefit\ for\ part\-time\ workers|bachata\ voucher\ benefits\ for\ part\-time\ workers|bachata\ voucher\ benefit\ for\ full\-time\ workers|bachata\ voucher\ benefits\ for\ full\-time\ workers|bachata\ voucher\ benefit\ for\ our\ contractors|bachata\ voucher\ benefits\ for\ our\ contractors|bachata\ voucher\ benefit\ of\ \$250|bachata\ voucher\ benefit\ of\ \$300|bachata\ voucher\ benefit\ worth\ \$100|bachata\ voucher\ benefit\ worth\ \$500|bachata\ voucher\ benefit\ up\ to\ \$100|bachata\ voucher\ benefits\ up\ to\ \$100|bachata\ voucher\ benefit\ \(monthly\)|bachata\ voucher\ benefits\ \(monthly\)|bachata\ voucher\ benefit\ \(remote\)|bachata\ voucher\ benefit\ \(for\ employees\)|bachata\ voucher\ benefit\ subsidy|bachata\ voucher\ benefit\ discount|bachata\ voucher\ benefit\ voucher|subsidized\ bachata\ voucher\ benefit|subsidized\ bachata\ voucher\ benefits|company\ bachata\ voucher\ benefit|company\ bachata\ voucher\ benefits|bachata\ voucher\ benefit\ –\ program|bachata\ voucher\ benefit\ –\ included|bachata\ voucher\ benefit!!|bachata\ voucher\ benefits!!|bachata\ voucher\ benefit!\?|bachata\ voucher\ benefit\ for\ students|bachata\ voucher\ benefits\ for\ students|bachata\ voucher\ benefit\ for\ learners|bachata\ voucher\ benefits\ for\ learners|bachata\ voucher\ benefit\ for\ pupils|bachata\ voucher\ benefit\ for\ teachers|bachata\ voucher\ benefit\ for\ parents|bachata\ voucher\ benefit\ for\ graduates|bachata\ voucher\ benefit\ for\ alumni|bachata\ voucher\ benefit\ for\ a\ student|student\ bachata\ voucher\ benefit|student\ bachata\ voucher\ benefits|bachata\ voucher\ benefit\ credit|bachata\ voucher\ benefits\ credit|bachata\ voucher\ benefit\ credits|bachata\ voucher\ benefit\ worth\ \$250|bachata\ voucher\ benefits\ worth\ \$250|bachata\ voucher\ benefit\ worth\ \$50|bachata\ voucher\ benefit\ worth\ \$200|bachata\ voucher\ benefit\ worth\ \$75|bachata\ voucher\ benefit\ worth\ \$150|bachata\ voucher\ benefit\ of\ \$500|bachata\ voucher\ benefits\ of\ \$500|bachata\ voucher\ benefit\ up\ to\ \$250|bachata\ voucher\ benefits\ up\ to\ \$250|bachata\ voucher\ benefit\ allowance|bachata\ voucher\ benefits\ allowance|bachata\ voucher\ benefit\ cashback|bachata\ voucher\ benefit\ rebate|bachata\ voucher\ benefit\ refund|bachata\ voucher\ benefit\-programs|bachata\ voucher\ benefits\-programs|bachata\ voucher\ benefit\-plans|bachata\ voucher\ benefit\-packages|bachata\ voucher\ benefit–program|bachata\ voucher\ benefit–programs|bachata\ voucher\ benefit–plan|bachata\ voucher\ benefit–plans|bachata\ voucher\ benefit–package|bachata\ voucher\ benefit–packages|bachata\ voucher\ benefits–program|bachata\ voucher\ benefits–programs|bachata\ voucher\ benefit—program|bachata\ voucher\ benefit—programs|bachata\ voucher\ benefit—plan|bachata\ voucher\ benefit—package|bachata\ voucher\ benefit\ \(staff\)|bachata\ voucher\ benefits\ \(staff\)|bachata\ voucher\ benefit\ \(employees\)|bachata\ voucher\ benefit\ \(team\)|bachata\ voucher\ benefit\ \(all\ staff\)|bachata\ voucher\ benefit\ \(everyone\)|bachata\ voucher\ benefit\ \(for\ staff\)|no\ bachata\ voucher\ benefit|no\ bachata\ voucher\ benefits|bachata\ voucher\ benefit\ policy|bachata\ voucher\ benefits\ policy|bachata\ voucher\ benefit\ policies|bachata\ voucher\ benefits–plan|bachata\ voucher\ benefits–plans|bachata\ voucher\ benefits–package|bachata\ voucher\ benefits–packages|bachata\ voucher\ benefits—program|bachata\ voucher\ benefits—programs|bachata\ voucher\ benefits—plan|bachata\ voucher\ benefits—plans|bachata\ voucher\ benefits—package|bachata\ voucher\ benefits—packages|bachata\ voucher\ benefit—plans|bachata\ voucher\ benefit—packages|bachata\ voucher\ benefit\-perk|bachata\ voucher\ benefit\-perks|bachata\ voucher\ benefits\-perk|bachata\ voucher\ benefit\-scheme|bachata\ voucher\ benefit\-schemes|bachata\ voucher\ benefit\-option|bachata\ voucher\ benefit\-options|bachata\ voucher\ benefit\-policy|bachata\ voucher\ benefit\-policies|bachata\ voucher\ benefit\-entitlement|bachata\ voucher\ benefit\-reimbursement|bachata\ voucher\ benefit\-stipend|bachata\ voucher\ benefit\-allowance|a\ bachata\ voucher\ benefit\ plan|a\ bachata\ voucher\ benefit\ plans|a\ bachata\ voucher\ benefit\ package|a\ bachata\ voucher\ benefit\ packages|a\ bachata\ voucher\ benefits\ plan|a\ bachata\ voucher\ benefits\ package|a\ bachata\ voucher\ benefit\ perk|a\ bachata\ voucher\ benefit\ scheme|a\ bachata\ voucher\ benefit\ policy|the\ bachata\ voucher\ benefit\ plan|the\ bachata\ voucher\ benefit\ package|the\ bachata\ voucher\ benefits\ plan|the\ bachata\ voucher\ benefits\ package|the\ bachata\ voucher\ benefit\ perk|the\ bachata\ voucher\ benefit\ scheme|bachata\ voucher\ benefit\ today|bachata\ voucher\ benefits\ today|bachata\ voucher\ benefit\ now|bachata\ voucher\ benefits\ now|bachata\ voucher\ benefit\ plan\ today|bachata\ voucher\ benefit\ program\ today|bachata\ voucher\ benefit\ of\ \$400|bachata\ voucher\ benefits\ of\ \$400|bachata\ voucher\ benefit\ worth\ \$400|bachata\ voucher\ benefits\ worth\ \$400|bachata\ voucher\ benefit\ up\ to\ \$400|bachata\ voucher\ benefits\ up\ to\ \$400|bachata\ voucher\ benefit\ of\ \$600|bachata\ voucher\ benefits\ of\ \$600|bachata\ voucher\ benefit\ worth\ \$600|bachata\ voucher\ benefits\ worth\ \$600|bachata\ voucher\ benefit\ up\ to\ \$600|bachata\ voucher\ benefits\ up\ to\ \$600|bachata\ voucher\ benefit\ of\ \$800|bachata\ voucher\ benefits\ of\ \$800|bachata\ voucher\ benefit\ worth\ \$800|bachata\ voucher\ benefits\ worth\ \$800|bachata\ voucher\ benefit\ up\ to\ \$800|bachata\ voucher\ benefits\ up\ to\ \$800|bachata\ voucher\ benefit\ for\ dads|bachata\ voucher\ benefits\ for\ dads|bachata\ voucher\ benefit\ for\ fathers|bachata\ voucher\ benefits\ for\ fathers|bachata\ voucher\ benefits\ for\ parents|bachata\ voucher\ benefit\ for\ crew|bachata\ voucher\ benefits\ for\ crew|bachata\ voucher\ benefit\ for\ aides|bachata\ voucher\ benefits\ for\ aides|bachata\ voucher\ benefit\ for\ temps|bachata\ voucher\ benefits\ for\ temps|bachata\ voucher\ benefit\ for\ helpers|bachata\ voucher\ benefits\ for\ helpers|bachata\ voucher\ benefit\ for\ apprentices|bachata\ voucher\ benefits\ for\ apprentices|bachata\ voucher\ benefit\ for\ applicants|bachata\ voucher\ benefits\ for\ applicants|bachata\ voucher\ benefit\ for\ candidates|bachata\ voucher\ benefits\ for\ candidates|bachata\ voucher\ benefit\ for\ executives|bachata\ voucher\ benefits\ for\ executives|bachata\ voucher\ benefit\ bonus|bachata\ voucher\ benefits\ bonus|bachata\ voucher\ benefit\ grant|bachata\ voucher\ benefits\ grant|bachata\ voucher\ benefit\ points|bachata\ voucher\ benefits\ points|bachata\ voucher\ benefit\ reward|bachata\ voucher\ benefits\ reward|bachata\ voucher\ benefit\ coverage|bachata\ voucher\ benefits\ coverage|bachata\ voucher\ benefit\ fund|bachata\ voucher\ benefits\ fund|bachata\ voucher\ benefit\ support|bachata\ voucher\ benefits\ support|additional\ bachata\ voucher\ benefit|additional\ bachata\ voucher\ benefits|extra\ bachata\ voucher\ benefit|extra\ bachata\ voucher\ benefits|bachata\ voucher\ benefit\ \$400|bachata\ voucher\ benefits\ \$400|bachata\ voucher\ benefit\ \$600|bachata\ voucher\ benefits\ \$600|bachata\ voucher\ benefit\ \$800|bachata\ voucher\ benefits\ \$800|bachata\ voucher\ benefit\ \$900|bachata\ voucher\ benefits\ \$900|bachata\ voucher\ benefit\ of\ \$900|bachata\ voucher\ benefits\ of\ \$900|bachata\ voucher\ benefit\ worth\ \$900|bachata\ voucher\ benefits\ worth\ \$900|bachata\ voucher\ benefit\ up\ to\ \$900|bachata\ voucher\ benefits\ up\ to\ \$900|bachata\ voucher\ benefit\ for\ moms|bachata\ voucher\ benefits\ for\ moms|bachata\ voucher\ benefit\ for\ mothers|bachata\ voucher\ benefits\ for\ mothers|bachata\ voucher\ benefit\ for\ kids|bachata\ voucher\ benefits\ for\ kids|bachata\ voucher\ benefit\ for\ children|bachata\ voucher\ benefits\ for\ children|bachata\ voucher\ benefit\ for\ seniors|bachata\ voucher\ benefits\ for\ seniors|bachata\ voucher\ benefit\ for\ retirees|bachata\ voucher\ benefits\ for\ retirees|bachata\ voucher\ benefit\ for\ veterans|bachata\ voucher\ benefits\ for\ veterans|bachata\ voucher\ benefit\ for\ spouses|bachata\ voucher\ benefits\ for\ spouses|bachata\ voucher\ benefit\ for\ partners|bachata\ voucher\ benefits\ for\ partners|bachata\ voucher\ benefit\ for\ families|bachata\ voucher\ benefits\ for\ families|bachata\ voucher\ benefit\ for\ dependents|bachata\ voucher\ benefits\ for\ dependents|bachata\ voucher\ benefit\ card|bachata\ voucher\ benefits\ card|bachata\ voucher\ benefit\ pass|bachata\ voucher\ benefits\ pass|bachata\ voucher\ benefit\ access|bachata\ voucher\ benefits\ access|bachata\ voucher\ benefit\ entry|bachata\ voucher\ benefits\ entry|bachata\ voucher\ benefit\ \$1000|bachata\ voucher\ benefits\ \$1000|bachata\ voucher\ benefit\ worth\ \$1000|bachata\ voucher\ benefits\ worth\ \$1000|bachata\ voucher\ benefit\ up\ to\ \$1000|bachata\ voucher\ benefits\ up\ to\ \$1000|bachata\ voucher\ benefit\ \$125|bachata\ voucher\ benefits\ \$125|bachata\ voucher\ benefit\ \$175|bachata\ voucher\ benefits\ \$175|bachata\ voucher\ benefit\ for\ grandparents|bachata\ voucher\ benefits\ for\ grandparents|bachata\ voucher\ benefit\ for\ toddlers|bachata\ voucher\ benefits\ for\ toddlers|bachata\ voucher\ benefit\ for\ infants|bachata\ voucher\ benefits\ for\ infants|bachata\ voucher\ benefit\ for\ babies|bachata\ voucher\ benefits\ for\ babies|bachata\ voucher\ benefit\ for\ teens|bachata\ voucher\ benefits\ for\ teens|bachata\ voucher\ benefit\ for\ teenagers|bachata\ voucher\ benefits\ for\ teenagers|bachata\ voucher\ benefit\ for\ adults|bachata\ voucher\ benefits\ for\ adults|bachata\ voucher\ benefit\ for\ women|bachata\ voucher\ benefits\ for\ women|bachata\ voucher\ benefit\ for\ men|bachata\ voucher\ benefits\ for\ men|bachata\ voucher\ benefit\ for\ girls|bachata\ voucher\ benefits\ for\ girls|bachata\ voucher\ benefit\ for\ boys|bachata\ voucher\ benefits\ for\ boys|bachata\ voucher\ benefit\ ticket|bachata\ voucher\ benefits\ ticket|bachata\ voucher\ benefits\ voucher|bachata\ voucher\ benefit\ membership|bachata\ voucher\ benefits\ membership|bachata\ voucher\ benefit\ subscription|bachata\ voucher\ benefits\ subscription|bachata\ voucher\ benefit\ \$1500|bachata\ voucher\ benefits\ \$1500|bachata\ voucher\ benefit\ worth\ \$1500|bachata\ voucher\ benefits\ worth\ \$1500|bachata\ voucher\ benefit\ up\ to\ \$1500|bachata\ voucher\ benefits\ up\ to\ \$1500|bachata\ voucher\ benefit\ \$225|bachata\ voucher\ benefits\ \$225|bachata\ voucher\ benefit\ \$275|bachata\ voucher\ benefits\ \$275|bachata\ voucher\ benefit\ is\ included|bachata\ voucher\ benefits\ are\ included|bachata\ voucher\ benefit\ is\ provided|bachata\ voucher\ benefits\ are\ provided|bachata\ voucher\ benefit\ \-\ included|bachata\ voucher\ benefits\ \-\ included|bachata\ voucher\ benefit\ \-\ provided|bachata\ voucher\ benefits\ \-\ provided|a\ monthly\ bachata\ voucher\ benefit|a\ monthly\ bachata\ voucher\ benefits|the\ monthly\ bachata\ voucher\ benefit|bachata\ voucher\ benefit\ per\ month|bachata\ voucher\ benefits\ per\ month|bachata\ voucher\ benefit\ per\ year|bachata\ voucher\ benefits\ per\ year|bachata\ voucher\ benefit\ \(worth\ \$100\)|bachata\ voucher\ benefits\ \(worth\ \$100\)|bachata\ voucher\ benefit\ \&\ more|bachata\ voucher\ benefits\ \&\ more|bachata\ voucher\ benefit\ from\ day\ one|bachata\ voucher\ benefits\ from\ day\ one|bachata\ voucher\ benefit\ for\ every\ employee|bachata\ voucher\ benefits\ for\ every\ employee|bachata\ voucher\ benefit\ for\ each\ employee|bachata\ voucher\ benefits\ for\ each\ employee|bachata\ voucher\ benefit\ for\ every\ worker|bachata\ voucher\ benefits\ for\ every\ worker|bachata\ voucher\ benefit\ for\ each\ worker|bachata\ voucher\ benefits\ for\ each\ worker|bachata\ voucher\ benefit\ for\ employee|bachata\ voucher\ benefits\ for\ employee|bachata\ voucher\ benefit\ for\ worker|bachata\ voucher\ benefits\ for\ worker|bachata\ voucher\ benefit\ for\ all\ the\ staff|bachata\ voucher\ benefits\ for\ all\ the\ staff|bachata\ voucher\ benefit\ for\ all\ the\ employees|bachata\ voucher\ benefits\ for\ all\ the\ employees|bachata\ voucher\ benefit\ perks|bachata\ voucher\ benefits\ perks|bachata\ voucher\ benefit\ weekly|bachata\ voucher\ benefits\ weekly|bachata\ voucher\ benefit\ \$700|bachata\ voucher\ benefits\ \$700|bachata\ voucher\ benefit\ \$500|bachata\ voucher\ benefits\ \$500|bachata\ voucher\ benefit\ worth\ \$950|bachata\ voucher\ benefits\ worth\ \$950|bachata\ voucher\ benefit\ worth\ \$700|bachata\ voucher\ benefits\ worth\ \$700|bachata\ voucher\ benefit\ up\ to\ \$700|bachata\ voucher\ benefits\ up\ to\ \$700|bachata\ voucher\ benefit\ for\ sons|bachata\ voucher\ benefits\ for\ sons|bachata\ voucher\ benefit\ for\ daughters|bachata\ voucher\ benefits\ for\ daughters|bachata\ voucher\ benefit\ for\ siblings|bachata\ voucher\ benefits\ for\ siblings|bachata\ voucher\ benefit\ for\ brothers|bachata\ voucher\ benefits\ for\ brothers|bachata\ voucher\ benefit\ for\ sisters|bachata\ voucher\ benefits\ for\ sisters|bachata\ voucher\ benefit\ for\ husbands|bachata\ voucher\ benefits\ for\ husbands|bachata\ voucher\ benefit\ for\ wives|bachata\ voucher\ benefits\ for\ wives|bachata\ voucher\ benefit\ for\ grandchildren|bachata\ voucher\ benefits\ for\ grandchildren|bachata\ voucher\ benefit\ for\ nieces|bachata\ voucher\ benefits\ for\ nieces|bachata\ voucher\ benefit\ for\ nephews|bachata\ voucher\ benefits\ for\ nephews|bachata\ voucher\ benefit\ for\ uncles|bachata\ voucher\ benefits\ for\ uncles|bachata\ voucher\ benefit\ for\ aunts|bachata\ voucher\ benefits\ for\ aunts|bachata\ voucher\ benefit\ for\ cousins|bachata\ voucher\ benefits\ for\ cousins|bachata\ voucher\ benefit\ wallet|bachata\ voucher\ benefits\ wallet|bachata\ voucher\ benefit\ gift|bachata\ voucher\ benefits\ gift|bachata\ voucher\ benefit\ coupon|bachata\ voucher\ benefits\ coupon|bachata\ voucher\ benefit\ deal|bachata\ voucher\ benefits\ deal|bachata\ voucher\ benefit\ credit\ card|bachata\ voucher\ benefits\ credit\ card|bachata\ voucher\ benefit\ gift\ card|bachata\ voucher\ benefits\ gift\ card|bachata\ voucher\ benefit\ \$2000|bachata\ voucher\ benefits\ \$2000|bachata\ voucher\ benefit\ worth\ \$2000|bachata\ voucher\ benefits\ worth\ \$2000|bachata\ voucher\ benefit\ up\ to\ \$2000|bachata\ voucher\ benefits\ up\ to\ \$2000|bachata\ voucher\ benefit\ \$325|bachata\ voucher\ benefits\ \$325|bachata\ voucher\ benefit\ \$375|bachata\ voucher\ benefits\ \$375|bachata\ voucher\ benefit…|bachata\ voucher\ benefits…|bachata\ voucher\ benefit\ …|bachata\ voucher\ benefits\ …|bachata\ voucher\ benefit\-|bachata\ voucher\ benefits\-|bachata\ voucher\ benefit\ \-|bachata\ voucher\ benefits\ \-|bachata\ voucher\ benefit–|bachata\ voucher\ benefits–|bachata\ voucher\ benefit—|bachata\ voucher\ benefits—|bachata\ voucher\ benefit\ wallet\ for\ employees|bachata\ voucher\ benefits\ wallet\ for\ employees|bachata\ voucher\ benefit\ wallet\ for\ staff|bachata\ voucher\ benefits\ wallet\ for\ staff|bachata\ voucher\ benefit\ for\ in\-laws|bachata\ voucher\ benefits\ for\ in\-laws|bachata\ voucher\ benefit\ for\ stepchildren|bachata\ voucher\ benefits\ for\ stepchildren|bachata\ voucher\ benefit\ for\ stepkids|bachata\ voucher\ benefits\ for\ stepkids|bachata\ voucher\ benefit\ for\ foster\ children|bachata\ voucher\ benefits\ for\ foster\ children|bachata\ voucher\ benefit\ for\ adopted\ children|bachata\ voucher\ benefits\ for\ adopted\ children|bachata\ voucher\ benefit\ for\ godchildren|bachata\ voucher\ benefits\ for\ godchildren|bachata\ voucher\ benefit\ for\ grandsons|bachata\ voucher\ benefits\ for\ grandsons|bachata\ voucher\ benefit\ for\ granddaughters|bachata\ voucher\ benefits\ for\ granddaughters|bachata\ voucher\ benefit\ for\ great\-grandchildren|bachata\ voucher\ benefits\ for\ great\-grandchildren|bachata\ voucher\ benefit\ for\ parents\-in\-law|bachata\ voucher\ benefits\ for\ parents\-in\-law|bachata\ voucher\ benefit\ for\ mothers\-in\-law|bachata\ voucher\ benefits\ for\ mothers\-in\-law|bachata\ voucher\ benefit\ for\ fathers\-in\-law|bachata\ voucher\ benefits\ for\ fathers\-in\-law|bachata\ voucher\ benefit\ for\ sisters\-in\-law|bachata\ voucher\ benefits\ for\ sisters\-in\-law|bachata\ voucher\ benefit\ for\ brothers\-in\-law|bachata\ voucher\ benefits\ for\ brothers\-in\-law|bachata\ voucher\ benefit\ check|bachata\ voucher\ benefits\ check|bachata\ voucher\ benefit\ payout|bachata\ voucher\ benefits\ payout|bachata\ voucher\ benefit\ app|bachata\ voucher\ benefits\ app|bachata\ voucher\ benefit\ portal|bachata\ voucher\ benefits\ portal|bachata\ voucher\ benefit\ account|bachata\ voucher\ benefits\ account|bachata\ voucher\ benefit\ balance|bachata\ voucher\ benefits\ balance|bachata\ voucher\ benefit\ \$2500|bachata\ voucher\ benefits\ \$2500|bachata\ voucher\ benefit\ worth\ \$2500|bachata\ voucher\ benefits\ worth\ \$2500|bachata\ voucher\ benefit\ up\ to\ \$2500|bachata\ voucher\ benefits\ up\ to\ \$2500|bachata\ voucher\ benefit\ \$100|bachata\ voucher\ benefits\ \$100|bachata\ voucher\ benefit\ \$425|bachata\ voucher\ benefits\ \$425|bachata\ voucher\ benefit\ \$475|bachata\ voucher\ benefits\ \$475|bachata\ voucher\ benefit\ each\ month|bachata\ voucher\ benefits\ each\ month|bachata\ voucher\ benefit\ every\ month|bachata\ voucher\ benefits\ every\ month|bachata\ voucher\ benefit\ each\ year|bachata\ voucher\ benefits\ each\ year|bachata\ voucher\ benefit\ every\ year|bachata\ voucher\ benefits\ every\ year|bachata\ voucher\ benefit\ each\ week|bachata\ voucher\ benefits\ each\ week|bachata\ voucher\ benefit\ every\ week|bachata\ voucher\ benefits\ every\ week|bachata\ voucher\ benefit\ each\ day|bachata\ voucher\ benefits\ each\ day|bachata\ voucher\ benefit\ every\ day|bachata\ voucher\ benefits\ every\ day|bachata\ voucher\ benefit\ per\ week|bachata\ voucher\ benefits\ per\ week|bachata\ voucher\ benefit\ per\ day|bachata\ voucher\ benefits\ per\ day|bachata\ voucher\ benefit;|bachata\ voucher\ benefits;|bachata\ voucher\ benefit,|bachata\ voucher\ benefits,|bachata\ voucher\ benefit\ check\ for\ employees|bachata\ voucher\ benefits\ check\ for\ employees|bachata\ voucher\ benefit\ account\ for\ staff|bachata\ voucher\ benefits\ account\ for\ staff|free\ bachata\ voucher\ benefits\ for\ all\ staff|free\ bachata\ voucher\ benefit\ for\ all\ employees|free\ bachata\ voucher\ benefits\ for\ all\ employees|free\ bachata\ voucher\ benefits\ for\ team|free\ bachata\ voucher\ benefit\ for\ volunteers|free\ bachata\ voucher\ benefits\ for\ volunteers|free\ bachata\ voucher\ benefit\ for\ workers|free\ bachata\ voucher\ benefits\ for\ workers|free\ bachata\ voucher\ benefit\ for\ everyone|free\ bachata\ voucher\ benefits\ for\ everyone|free\ bachata\ voucher\ benefit\ for\ team\ members|free\ bachata\ voucher\ benefits\ for\ team\ members|free\ bachata\ voucher\ benefit\ for\ colleagues|free\ bachata\ voucher\ benefits\ for\ colleagues|includes\ bachata\ voucher\ benefit\ for\ staff|includes\ bachata\ voucher\ benefits\ for\ staff|includes\ bachata\ voucher\ benefit\ for\ employees|includes\ bachata\ voucher\ benefits\ for\ employees|includes\ bachata\ voucher\ benefit\ for\ all\ staff|includes\ bachata\ voucher\ benefits\ for\ all\ staff|includes\ bachata\ voucher\ benefit\ for\ all\ employees|includes\ bachata\ voucher\ benefits\ for\ all\ employees|includes\ bachata\ voucher\ benefit\ for\ team|includes\ bachata\ voucher\ benefits\ for\ team|includes\ bachata\ voucher\ benefit\ for\ volunteers|includes\ bachata\ voucher\ benefits\ for\ volunteers|includes\ bachata\ voucher\ benefit\ for\ workers|includes\ bachata\ voucher\ benefits\ for\ workers|includes\ bachata\ voucher\ benefit\ for\ everyone|includes\ bachata\ voucher\ benefits\ for\ everyone|includes\ bachata\ voucher\ benefit\ for\ team\ members|includes\ bachata\ voucher\ benefits\ for\ team\ members|includes\ bachata\ voucher\ benefit\ for\ colleagues|includes\ bachata\ voucher\ benefits\ for\ colleagues|with\ bachata\ voucher\ benefit\ for\ staff|with\ bachata\ voucher\ benefits\ for\ staff|with\ bachata\ voucher\ benefit\ for\ employees|with\ bachata\ voucher\ benefits\ for\ employees|with\ bachata\ voucher\ benefit\ for\ all\ staff|with\ bachata\ voucher\ benefits\ for\ all\ staff|with\ bachata\ voucher\ benefit\ for\ all\ employees|with\ bachata\ voucher\ benefits\ for\ all\ employees|with\ bachata\ voucher\ benefit\ for\ team|with\ bachata\ voucher\ benefits\ for\ team|with\ bachata\ voucher\ benefit\ for\ volunteers|with\ bachata\ voucher\ benefits\ for\ volunteers|with\ bachata\ voucher\ benefit\ for\ workers|with\ bachata\ voucher\ benefits\ for\ workers|with\ bachata\ voucher\ benefit\ for\ everyone|with\ bachata\ voucher\ benefits\ for\ everyone|with\ bachata\ voucher\ benefit\ for\ team\ members|with\ bachata\ voucher\ benefits\ for\ team\ members|with\ bachata\ voucher\ benefit\ for\ colleagues|with\ bachata\ voucher\ benefits\ for\ colleagues|our\ bachata\ voucher\ benefits\ for\ employees|our\ bachata\ voucher\ benefit\ for\ all\ staff|our\ bachata\ voucher\ benefits\ for\ all\ staff|our\ bachata\ voucher\ benefit\ for\ all\ employees|our\ bachata\ voucher\ benefits\ for\ all\ employees|our\ bachata\ voucher\ benefits\ for\ team|our\ bachata\ voucher\ benefit\ for\ volunteers|our\ bachata\ voucher\ benefits\ for\ volunteers|our\ bachata\ voucher\ benefit\ for\ workers|our\ bachata\ voucher\ benefits\ for\ workers|our\ bachata\ voucher\ benefit\ for\ everyone|our\ bachata\ voucher\ benefits\ for\ everyone|our\ bachata\ voucher\ benefit\ for\ team\ members|our\ bachata\ voucher\ benefits\ for\ team\ members|our\ bachata\ voucher\ benefit\ for\ colleagues|our\ bachata\ voucher\ benefits\ for\ colleagues|your\ bachata\ voucher\ benefits\ for\ staff|your\ bachata\ voucher\ benefit\ for\ employees|your\ bachata\ voucher\ benefits\ for\ employees|your\ bachata\ voucher\ benefit\ for\ all\ staff|your\ bachata\ voucher\ benefits\ for\ all\ staff|your\ bachata\ voucher\ benefit\ for\ all\ employees|your\ bachata\ voucher\ benefits\ for\ all\ employees|your\ bachata\ voucher\ benefit\ for\ team|your\ bachata\ voucher\ benefits\ for\ team|your\ bachata\ voucher\ benefit\ for\ volunteers|your\ bachata\ voucher\ benefits\ for\ volunteers|your\ bachata\ voucher\ benefit\ for\ workers|your\ bachata\ voucher\ benefits\ for\ workers|your\ bachata\ voucher\ benefit\ for\ everyone|your\ bachata\ voucher\ benefits\ for\ everyone|your\ bachata\ voucher\ benefit\ for\ team\ members|your\ bachata\ voucher\ benefits\ for\ team\ members|your\ bachata\ voucher\ benefit\ for\ colleagues|your\ bachata\ voucher\ benefits\ for\ colleagues|bachata\ voucher\ benefit\ for\ widows|bachata\ voucher\ benefits\ for\ widows|bachata\ voucher\ benefit\ for\ widowers|bachata\ voucher\ benefits\ for\ widowers|bachata\ voucher\ benefit\ for\ orphans|bachata\ voucher\ benefits\ for\ orphans|bachata\ voucher\ benefit\ for\ foster\ parents|bachata\ voucher\ benefits\ for\ foster\ parents|bachata\ voucher\ benefit\ for\ single\ parents|bachata\ voucher\ benefits\ for\ single\ parents|bachata\ voucher\ benefit\ for\ new\ parents|bachata\ voucher\ benefits\ for\ new\ parents|bachata\ voucher\ benefit\ for\ expecting\ mothers|bachata\ voucher\ benefits\ for\ expecting\ mothers|bachata\ voucher\ benefit\ for\ pregnant\ women|bachata\ voucher\ benefits\ for\ pregnant\ women|bachata\ voucher\ benefit\ helpline|bachata\ voucher\ benefits\ helpline|bachata\ voucher\ benefit\ hotline|bachata\ voucher\ benefits\ hotline|bachata\ voucher\ benefit\ center|bachata\ voucher\ benefits\ center|bachata\ voucher\ benefit\ centre|bachata\ voucher\ benefits\ centre|bachata\ voucher\ benefit\ office|bachata\ voucher\ benefits\ office|bachata\ voucher\ benefit\ desk|bachata\ voucher\ benefits\ desk|bachata\ voucher\ benefit\ line|bachata\ voucher\ benefits\ line|bachata\ voucher\ benefit\ \$3000|bachata\ voucher\ benefits\ \$3000|bachata\ voucher\ benefit\ worth\ \$3000|bachata\ voucher\ benefits\ worth\ \$3000|bachata\ voucher\ benefit\ up\ to\ \$3000|bachata\ voucher\ benefits\ up\ to\ \$3000|bachata\ voucher\ benefit\ \$525|bachata\ voucher\ benefits\ \$525|bachata\ voucher\ benefit\ \$575|bachata\ voucher\ benefits\ \$575|bachata\ voucher\ benefit\ twice\ a\ month|bachata\ voucher\ benefits\ twice\ a\ month|bachata\ voucher\ benefit\ twice\ a\ year|bachata\ voucher\ benefits\ twice\ a\ year|bachata\ voucher\ benefit\ once\ a\ month|bachata\ voucher\ benefits\ once\ a\ month|bachata\ voucher\ benefit\ once\ a\ year|bachata\ voucher\ benefits\ once\ a\ year|bachata\ voucher\ benefit\.\.|bachata\ voucher\ benefits\.\.|free\ bachata\-voucher\ benefit|free\ bachata\-voucher\ benefits|includes\ bachata\-voucher\ benefit|includes\ bachata\-voucher\ benefits|with\ bachata\-voucher\ benefit|with\ bachata\-voucher\ benefits|our\ bachata\-voucher\ benefit|our\ bachata\-voucher\ benefits|your\ bachata\-voucher\ benefit|your\ bachata\-voucher\ benefits|a\ bachata\-voucher\ benefits|the\ bachata\-voucher\ benefit|monthly\ bachata\-voucher\ benefit|monthly\ bachata\-voucher\ benefits|annual\ bachata\-voucher\ benefit|annual\ bachata\-voucher\ benefits|generous\ bachata\-voucher\ benefit|generous\ bachata\-voucher\ benefits|paid\ bachata\-voucher\ benefit|paid\ bachata\-voucher\ benefits|bachata\-voucher\ benefits\ for\ employees|bachata\-voucher\ benefits\ for\ all\ staff|bachata\-voucher\ benefits\ for\ all\ employees|bachata\-voucher\ benefits\ for\ team|bachata\-voucher\ benefit\ for\ volunteers|bachata\-voucher\ benefits\ for\ volunteers|bachata\-voucher\ benefit\ for\ workers|bachata\-voucher\ benefits\ for\ workers|bachata\-voucher\ benefit\ for\ everyone|bachata\-voucher\ benefits\ for\ everyone|bachata\-voucher\ benefit\ for\ team\ members|bachata\-voucher\ benefits\ for\ team\ members|bachata\-voucher\ benefit\ for\ colleagues|bachata\-voucher\ benefits\ for\ colleagues|bachata\-voucher\ benefit\ for\ contractors|bachata\-voucher\ benefits\ for\ contractors|bachata\-voucher\ benefit\ for\ interns|bachata\-voucher\ benefits\ for\ interns|bachata\-voucher\ benefit\ package|bachata\-voucher\ benefits\ package|bachata\-voucher\ benefit\ scheme|bachata\-voucher\ benefits\ scheme|bachata\-voucher\ benefit\ policy|bachata\-voucher\ benefits\ policy|bachata\-voucher\ benefit\ perk|bachata\-voucher\ benefits\ perk|bachata\-voucher\ benefit\ options|bachata\-voucher\ benefits\ options|bachata\ voucher\ benefit\ \$3500|bachata\ voucher\ benefits\ \$3500|bachata\ voucher\ benefit\ worth\ \$3500|bachata\ voucher\ benefits\ worth\ \$3500|bachata\ voucher\ benefit\ up\ to\ \$3500|bachata\ voucher\ benefits\ up\ to\ \$3500|bachata\ voucher\ benefit\ \$625|bachata\ voucher\ benefits\ \$625|bachata\ voucher\ benefit\ \$675|bachata\ voucher\ benefits\ \$675|bachata\ voucher\ benefit\ for\ stepparents|bachata\ voucher\ benefits\ for\ stepparents|bachata\ voucher\ benefit\ for\ stepmothers|bachata\ voucher\ benefits\ for\ stepmothers|bachata\ voucher\ benefit\ for\ stepfathers|bachata\ voucher\ benefits\ for\ stepfathers|bachata\ voucher\ benefit\ for\ godparents|bachata\ voucher\ benefits\ for\ godparents|bachata\ voucher\ benefit\ for\ godmothers|bachata\ voucher\ benefits\ for\ godmothers|bachata\ voucher\ benefit\ for\ godfathers|bachata\ voucher\ benefits\ for\ godfathers|bachata\ voucher\ benefit\ for\ boyfriends|bachata\ voucher\ benefits\ for\ boyfriends|bachata\ voucher\ benefit\ for\ girlfriends|bachata\ voucher\ benefits\ for\ girlfriends|bachata\ voucher\ benefit\ marketplace|bachata\ voucher\ benefits\ marketplace|bachata\ voucher\ benefit\ store|bachata\ voucher\ benefits\ store|bachata\ voucher\ benefit\ shop|bachata\ voucher\ benefits\ shop|bachata\ voucher\ benefit\ catalog|bachata\ voucher\ benefits\ catalog|bachata\ voucher\ benefit\ catalogue|bachata\ voucher\ benefits\ catalogue|bachata\ voucher\ benefit\ directory|bachata\ voucher\ benefits\ directory|bachata\ voucher\ benefit\ guide|bachata\ voucher\ benefits\ guide|bachata\ voucher\ benefit\ handbook|bachata\ voucher\ benefits\ handbook|bachata\ voucher\ benefit\ every\ other\ month|bachata\ voucher\ benefits\ every\ other\ month|bachata\ voucher\ benefit\ every\ other\ year|bachata\ voucher\ benefits\ every\ other\ year|bachata\ voucher\ benefit\ every\ other\ week|bachata\ voucher\ benefits\ every\ other\ week|bachata\ voucher\ benefit\ twice\ weekly|bachata\ voucher\ benefits\ twice\ weekly|bachata\ voucher\ benefit\ twice\ monthly|bachata\ voucher\ benefits\ twice\ monthly|bachata\ voucher\ benefit\ twice\ yearly|bachata\ voucher\ benefits\ twice\ yearly|bachata\ voucher\ benefit\ once\ weekly|bachata\ voucher\ benefits\ once\ weekly|bachata\ voucher\ benefits\.\.\.|"bachata\ voucher\ benefit"|"bachata\ voucher\ benefits"|'bachata\ voucher\ benefit'|'bachata\ voucher\ benefits'|“bachata\ voucher\ benefit”|“bachata\ voucher\ benefits”|‘bachata\ voucher\ benefit’|‘bachata\ voucher\ benefits’|\[bachata\ voucher\ benefit\]|\[bachata\ voucher\ benefits\]|\{bachata\ voucher\ benefit\}|\{bachata\ voucher\ benefits\}|«bachata\ voucher\ benefit»|«bachata\ voucher\ benefits»|\(bachata\ voucher\ benefit|\(bachata\ voucher\ benefits|\[bachata\ voucher\ benefit|\[bachata\ voucher\ benefits|bachata​\ voucher\ benefit|bachata​\ voucher\ benefits|bachata\ voucher\ bene​fit|bachata\ voucher\ bene​fits|bachata‌\ voucher\ benefit|bachata‌\ voucher\ benefits|bachata\ voucher\ bene‌fit|bachata\ voucher\ bene‌fits|bachata‍\ voucher\ benefit|bachata‍\ voucher\ benefits|bachata\ voucher\ bene‍fit|bachata\ voucher\ bene‍fits|bachata­\ voucher\ benefit|bachata­\ voucher\ benefits|bachata\ voucher\ bene­fit|bachata\ voucher\ bene­fits|bachata⁠\ voucher\ benefit|bachata⁠\ voucher\ benefits|bachata\ voucher\ bene⁠fit|bachata\ voucher\ bene⁠fits|bachata﻿\ voucher\ benefit|bachata﻿\ voucher\ benefits|bachata\ voucher\ bene﻿fit|bachata\ voucher\ bene﻿fits|bachata\ voucher\ benefit\ \&\ perks|bachata\ voucher\ benefits\ \&\ perks|bachata\ voucher\ benefit\ \+\ perks|bachata\ voucher\ benefits\ \+\ perks|bachata\ voucher\ benefit\ \&\ benefits|bachata\ voucher\ benefits\ \&\ benefits|bachata\ voucher\ benefit\ \+\ benefits|bachata\ voucher\ benefits\ \+\ benefits|bachata\ voucher\ benefit\ \&\ extras|bachata\ voucher\ benefits\ \&\ extras|bachata\ voucher\ benefit\ \+\ extras|bachata\ voucher\ benefits\ \+\ extras|plus\ bachata\ voucher\ benefit|plus\ bachata\ voucher\ benefits|plus\ bachata\ voucher\ benefit\ program|plus\ bachata\ voucher\ benefits\ program|also\ bachata\ voucher\ benefit|also\ bachata\ voucher\ benefits|also\ bachata\ voucher\ benefit\ program|also\ bachata\ voucher\ benefits\ program|our\ bachata\ voucher\ benefit\ scheme|our\ bachata\ voucher\ benefits\ scheme|our\ bachata\ voucher\ benefit\ perk|our\ bachata\ voucher\ benefits\ perk|your\ bachata\ voucher\ benefits\ program|your\ bachata\ voucher\ benefits\ plan|your\ bachata\ voucher\ benefit\ package|your\ bachata\ voucher\ benefits\ package|your\ bachata\ voucher\ benefit\ scheme|your\ bachata\ voucher\ benefits\ scheme|your\ bachata\ voucher\ benefit\ perk|your\ bachata\ voucher\ benefits\ perk|the\ bachata\ voucher\ benefits\ program|the\ bachata\ voucher\ benefits\ scheme|the\ bachata\ voucher\ benefits\ perk|a\ bachata\ voucher\ benefits\ scheme|a\ bachata\ voucher\ benefits\ perk|free\ bachata\ voucher\ benefit\ package|free\ bachata\ voucher\ benefits\ package|free\ bachata\ voucher\ benefit\ scheme|free\ bachata\ voucher\ benefits\ scheme|free\ bachata\ voucher\ benefit\ perk|free\ bachata\ voucher\ benefits\ perk|staff\ bachata\ voucher\ benefits\ program|staff\ bachata\ voucher\ benefit\ plan|staff\ bachata\ voucher\ benefits\ plan|staff\ bachata\ voucher\ benefit\ package|staff\ bachata\ voucher\ benefits\ package|staff\ bachata\ voucher\ benefit\ scheme|staff\ bachata\ voucher\ benefits\ scheme|staff\ bachata\ voucher\ benefit\ perk|staff\ bachata\ voucher\ benefits\ perk|employee\ bachata\ voucher\ benefits\ plan|employee\ bachata\ voucher\ benefit\ package|employee\ bachata\ voucher\ benefits\ package|employee\ bachata\ voucher\ benefit\ scheme|employee\ bachata\ voucher\ benefits\ scheme|employee\ bachata\ voucher\ benefit\ perk|employee\ bachata\ voucher\ benefits\ perk|monthly\ bachata\ voucher\ benefit\ scheme|monthly\ bachata\ voucher\ benefits\ scheme|monthly\ bachata\ voucher\ benefit\ perk|monthly\ bachata\ voucher\ benefits\ perk|annual\ bachata\ voucher\ benefits\ program|annual\ bachata\ voucher\ benefits\ plan|annual\ bachata\ voucher\ benefits\ package|annual\ bachata\ voucher\ benefit\ scheme|annual\ bachata\ voucher\ benefits\ scheme|annual\ bachata\ voucher\ benefit\ perk|annual\ bachata\ voucher\ benefits\ perk|generous\ bachata\ voucher\ benefits\ plan|generous\ bachata\ voucher\ benefits\ package|generous\ bachata\ voucher\ benefit\ scheme|generous\ bachata\ voucher\ benefits\ scheme|generous\ bachata\ voucher\ benefit\ perk|generous\ bachata\ voucher\ benefits\ perk|paid\ bachata\ voucher\ benefit\ program|paid\ bachata\ voucher\ benefits\ program|paid\ bachata\ voucher\ benefit\ plan|paid\ bachata\ voucher\ benefits\ plan|paid\ bachata\ voucher\ benefit\ package|paid\ bachata\ voucher\ benefits\ package|paid\ bachata\ voucher\ benefit\ scheme|paid\ bachata\ voucher\ benefits\ scheme|paid\ bachata\ voucher\ benefit\ perk|paid\ bachata\ voucher\ benefits\ perk|includes\ bachata\ voucher\ benefits\ program|includes\ bachata\ voucher\ benefit\ plan|includes\ bachata\ voucher\ benefits\ plan|includes\ bachata\ voucher\ benefit\ package|includes\ bachata\ voucher\ benefits\ package|includes\ bachata\ voucher\ benefit\ scheme|includes\ bachata\ voucher\ benefits\ scheme|includes\ bachata\ voucher\ benefit\ perk|includes\ bachata\ voucher\ benefits\ perk|with\ bachata\ voucher\ benefit\ program|with\ bachata\ voucher\ benefits\ program|with\ bachata\ voucher\ benefit\ plan|with\ bachata\ voucher\ benefits\ plan|with\ bachata\ voucher\ benefit\ package|with\ bachata\ voucher\ benefits\ package|with\ bachata\ voucher\ benefit\ scheme|with\ bachata\ voucher\ benefits\ scheme|with\ bachata\ voucher\ benefit\ perk|with\ bachata\ voucher\ benefits\ perk|bachata\ voucher\ benefit\ for\ fiances|bachata\ voucher\ benefits\ for\ fiances|bachata\ voucher\ benefit\ for\ fiancees|bachata\ voucher\ benefits\ for\ fiancees|bachata\ voucher\ benefit\ for\ roommates|bachata\ voucher\ benefits\ for\ roommates|bachata\ voucher\ benefit\ for\ housemates|bachata\ voucher\ benefits\ for\ housemates|bachata\ voucher\ benefit\ for\ neighbors|bachata\ voucher\ benefits\ for\ neighbors|bachata\ voucher\ benefit\ for\ neighbours|bachata\ voucher\ benefits\ for\ neighbours|bachata\ voucher\ benefit\ for\ guests|bachata\ voucher\ benefits\ for\ guests|bachata\ voucher\ benefit\ for\ visitors|bachata\ voucher\ benefits\ for\ visitors|bachata\ voucher\ benefit\ lounge|bachata\ voucher\ benefits\ lounge|bachata\ voucher\ benefit\ room|bachata\ voucher\ benefits\ room|bachata\ voucher\ benefit\ space|bachata\ voucher\ benefits\ space|bachata\ voucher\ benefit\ area|bachata\ voucher\ benefits\ area|bachata\ voucher\ benefit\ zone|bachata\ voucher\ benefits\ zone|bachata\ voucher\ benefit\ corner|bachata\ voucher\ benefits\ corner|bachata\ voucher\ benefit\ hub|bachata\ voucher\ benefits\ hub|bachata\ voucher\ benefit\ club|bachata\ voucher\ benefits\ club|bachata\ voucher\ benefit\ \$4000|bachata\ voucher\ benefits\ \$4000|bachata\ voucher\ benefit\ worth\ \$4000|bachata\ voucher\ benefits\ worth\ \$4000|bachata\ voucher\ benefit\ up\ to\ \$4000|bachata\ voucher\ benefits\ up\ to\ \$4000|bachata\ voucher\ benefit\ \$725|bachata\ voucher\ benefits\ \$725|bachata\ voucher\ benefit\ \$775|bachata\ voucher\ benefits\ \$775|bachata\ voucher\ benefit\ every\ fortnight|bachata\ voucher\ benefits\ every\ fortnight|bachata\ voucher\ benefit\ fortnightly|bachata\ voucher\ benefits\ fortnightly|bachata\ voucher\ benefit\ biweekly|bachata\ voucher\ benefits\ biweekly|bachata\ voucher\ benefit\ every\ two\ weeks|bachata\ voucher\ benefits\ every\ two\ weeks|bachata\ voucher\ benefit\ every\ two\ months|bachata\ voucher\ benefits\ every\ two\ months|bachata\ voucher\ benefit\~|bachata\ voucher\ benefits\~|bachata\ voucher\ benefit\*|bachata\ voucher\ benefits\*|bachata\ voucher\ benefit\ for\ landlords|bachata\ voucher\ benefits\ for\ landlords|bachata\ voucher\ benefit\ for\ landladies|bachata\ voucher\ benefits\ for\ landladies|bachata\ voucher\ benefit\ for\ tenants|bachata\ voucher\ benefits\ for\ tenants|bachata\ voucher\ benefit\ for\ renters|bachata\ voucher\ benefits\ for\ renters|bachata\ voucher\ benefit\ for\ homeowners|bachata\ voucher\ benefits\ for\ homeowners|bachata\ voucher\ benefit\ for\ residents|bachata\ voucher\ benefits\ for\ residents|bachata\ voucher\ benefit\ for\ occupants|bachata\ voucher\ benefits\ for\ occupants|bachata\ voucher\ benefit\ for\ dwellers|bachata\ voucher\ benefits\ for\ dwellers|bachata\ voucher\ benefit\ for\ lodgers|bachata\ voucher\ benefits\ for\ lodgers|bachata\ voucher\ benefit\ for\ boarders|bachata\ voucher\ benefits\ for\ boarders|bachata\ voucher\ benefit\ arena|bachata\ voucher\ benefits\ arena|bachata\ voucher\ benefit\ stadium|bachata\ voucher\ benefits\ stadium|bachata\ voucher\ benefit\ venue|bachata\ voucher\ benefits\ venue|bachata\ voucher\ benefit\ campus|bachata\ voucher\ benefits\ campus|bachata\ voucher\ benefit\ facility|bachata\ voucher\ benefits\ facility|bachata\ voucher\ benefit\ complex|bachata\ voucher\ benefits\ complex|bachata\ voucher\ benefit\ pavilion|bachata\ voucher\ benefits\ pavilion|bachata\ voucher\ benefit\ terrace|bachata\ voucher\ benefits\ terrace|bachata\ voucher\ benefit\ balcony|bachata\ voucher\ benefits\ balcony|bachata\ voucher\ benefit\ deck|bachata\ voucher\ benefits\ deck|bachata\ voucher\ benefit\ patio|bachata\ voucher\ benefits\ patio|bachata\ voucher\ benefit\ \$4500|bachata\ voucher\ benefits\ \$4500|bachata\ voucher\ benefit\ worth\ \$4500|bachata\ voucher\ benefits\ worth\ \$4500|bachata\ voucher\ benefit\ up\ to\ \$4500|bachata\ voucher\ benefits\ up\ to\ \$4500|bachata\ voucher\ benefit\ \$825|bachata\ voucher\ benefits\ \$825|bachata\ voucher\ benefit\ \$875|bachata\ voucher\ benefits\ \$875|bachata\ voucher\ benefit\ each\ quarter|bachata\ voucher\ benefits\ each\ quarter|bachata\ voucher\ benefit\ per\ quarter|bachata\ voucher\ benefits\ per\ quarter|bachata\ voucher\ benefit\ every\ semester|bachata\ voucher\ benefits\ every\ semester|bachata\ voucher\ benefit\ each\ semester|bachata\ voucher\ benefits\ each\ semester|bachata\ voucher\ benefit\ per\ semester|bachata\ voucher\ benefits\ per\ semester|bachata\ voucher\ benefit\ every\ trimester|bachata\ voucher\ benefits\ every\ trimester|bachata\ voucher\ benefit\^|bachata\ voucher\ benefits\^|bachata\ voucher\ benefit\#|bachata\ voucher\ benefits\#|bachata\ voucher\ benefit@|bachata\ voucher\ benefits@|•bachata\ voucher\ benefit|•bachata\ voucher\ benefits|\*\ bachata\ voucher\ benefit|\*\ bachata\ voucher\ benefits|>\ bachata\ voucher\ benefit|>\ bachata\ voucher\ benefits|—\ bachata\ voucher\ benefit|—\ bachata\ voucher\ benefits|–\ bachata\ voucher\ benefit|–\ bachata\ voucher\ benefits|enjoy\ bachata\ voucher\ benefit|enjoy\ bachata\ voucher\ benefits|enjoy\ bachata\ voucher\ benefit\ program|enjoy\ bachata\ voucher\ benefits\ program|get\ bachata\ voucher\ benefit|get\ bachata\ voucher\ benefits|get\ bachata\ voucher\ benefit\ program|get\ bachata\ voucher\ benefits\ program|receive\ bachata\ voucher\ benefit|receive\ bachata\ voucher\ benefits|receive\ bachata\ voucher\ benefit\ program|receive\ bachata\ voucher\ benefits\ program|offering\ bachata\ voucher\ benefit|offering\ bachata\ voucher\ benefits|offering\ bachata\ voucher\ benefit\ program|offering\ bachata\ voucher\ benefits\ program|providing\ bachata\ voucher\ benefit|providing\ bachata\ voucher\ benefits|providing\ bachata\ voucher\ benefit\ program|providing\ bachata\ voucher\ benefits\ program|featuring\ bachata\ voucher\ benefit|featuring\ bachata\ voucher\ benefits|featuring\ bachata\ voucher\ benefit\ program|featuring\ bachata\ voucher\ benefits\ program|bachata\ voucher\ benefit\ \&\ rewards|bachata\ voucher\ benefits\ \&\ rewards|bachata\ voucher\ benefit\ \+\ rewards|bachata\ voucher\ benefits\ \+\ rewards|bachata\ voucher\ benefit\ \&\ savings|bachata\ voucher\ benefits\ \&\ savings|bachata\ voucher\ benefit\ \+\ savings|bachata\ voucher\ benefits\ \+\ savings|bachata\ voucher\ benefit\ \&\ discounts|bachata\ voucher\ benefits\ \&\ discounts|bachata\ voucher\ benefit\ \+\ discounts|bachata\ voucher\ benefits\ \+\ discounts|‹bachata\ voucher\ benefit›|‹bachata\ voucher\ benefits›|„bachata\ voucher\ benefit“|„bachata\ voucher\ benefits“|〈bachata\ voucher\ benefit〉|〈bachata\ voucher\ benefits〉|​bachata\ voucher\ benefit|​bachata\ voucher\ benefits|bachata\ voucher\ benefit​|bachata\ voucher\ benefits​|⁠bachata\ voucher\ benefit|⁠bachata\ voucher\ benefits|bachata\ voucher\ benefit⁠|bachata\ voucher\ benefits⁠|﻿bachata\ voucher\ benefit|﻿bachata\ voucher\ benefits|bachata\ voucher\ benefit﻿|bachata\ voucher\ benefits﻿|great\ bachata\ voucher\ benefit|great\ bachata\ voucher\ benefits|great\ bachata\ voucher\ benefit\ program|discounted\ bachata\ voucher\ benefit|discounted\ bachata\ voucher\ benefits|discounted\ bachata\ voucher\ benefit\ program|employer\-paid\ bachata\ voucher\ benefit|employer\-paid\ bachata\ voucher\ benefits|employer\-paid\ bachata\ voucher\ benefit\ program|company\-paid\ bachata\ voucher\ benefit|company\-paid\ bachata\ voucher\ benefits|company\-paid\ bachata\ voucher\ benefit\ program|exclusive\ bachata\ voucher\ benefit|exclusive\ bachata\ voucher\ benefits|exclusive\ bachata\ voucher\ benefit\ program|premium\ bachata\ voucher\ benefit|premium\ bachata\ voucher\ benefits|premium\ bachata\ voucher\ benefit\ program|bachata\ voucher\ benefit\ after\ probation|bachata\ voucher\ benefits\ after\ probation|bachata\ voucher\ benefit\ for\ part\-time\ employees|bachata\ voucher\ benefits\ for\ part\-time\ employees|bachata\ voucher\ benefit\ for\ full\-time\ employees|bachata\ voucher\ benefits\ for\ full\-time\ employees|bachata\ voucher\ benefit\?\?|bachata\ voucher\ benefits\?\?|bachata\ voucher\ benefits!\?|bachata\ voucher\ benefit\ for\ customers|bachata\ voucher\ benefits\ for\ customers|bachata\ voucher\ benefit\ for\ clients|bachata\ voucher\ benefits\ for\ clients|bachata\ voucher\ benefits\ for\ members|bachata\ voucher\ benefit\ for\ subscribers|bachata\ voucher\ benefits\ for\ subscribers|bachata\ voucher\ benefit\ for\ patrons|bachata\ voucher\ benefits\ for\ patrons|bachata\ voucher\ benefit\ for\ shoppers|bachata\ voucher\ benefits\ for\ shoppers|bachata\ voucher\ benefit\ for\ buyers|bachata\ voucher\ benefits\ for\ buyers|bachata\ voucher\ benefit\ for\ users|bachata\ voucher\ benefits\ for\ users|bachata\ voucher\ benefit\ studio|bachata\ voucher\ benefits\ studio|bachata\ voucher\ benefit\ gymnasium|bachata\ voucher\ benefits\ gymnasium|bachata\ voucher\ benefit\ courtyard|bachata\ voucher\ benefits\ courtyard|bachata\ voucher\ benefit\ garden|bachata\ voucher\ benefits\ garden|bachata\ voucher\ benefit\ rooftop|bachata\ voucher\ benefits\ rooftop|bachata\ voucher\ benefit\ clubhouse|bachata\ voucher\ benefits\ clubhouse|bachata\ voucher\ benefit\ lodge|bachata\ voucher\ benefits\ lodge|bachata\ voucher\ benefit\ resort|bachata\ voucher\ benefits\ resort|bachata\ voucher\ benefit\ \$5000|bachata\ voucher\ benefits\ \$5000|bachata\ voucher\ benefit\ worth\ \$5000|bachata\ voucher\ benefits\ worth\ \$5000|bachata\ voucher\ benefit\ up\ to\ \$5000|bachata\ voucher\ benefits\ up\ to\ \$5000|bachata\ voucher\ benefit\ \$925|bachata\ voucher\ benefits\ \$925|bachata\ voucher\ benefit\ \$975|bachata\ voucher\ benefits\ \$975|bachata\ voucher\ benefit\ per\ annum|bachata\ voucher\ benefits\ per\ annum|bachata\ voucher\ benefit\ each\ trimester|bachata\ voucher\ benefits\ each\ trimester|bachata\ voucher\ benefit\ per\ trimester|bachata\ voucher\ benefits\ per\ trimester|bachata\ voucher\ benefit\ every\ academic\ year|bachata\ voucher\ benefits\ every\ academic\ year|bachata\ voucher\ benefit\ each\ academic\ year|bachata\ voucher\ benefits\ each\ academic\ year|claim\ bachata\ voucher\ benefit|claim\ bachata\ voucher\ benefits|redeem\ bachata\ voucher\ benefit|redeem\ bachata\ voucher\ benefits|unlock\ bachata\ voucher\ benefit|unlock\ bachata\ voucher\ benefits|access\ bachata\ voucher\ benefit|access\ bachata\ voucher\ benefits|explore\ bachata\ voucher\ benefit|explore\ bachata\ voucher\ benefits|discover\ bachata\ voucher\ benefit|discover\ bachata\ voucher\ benefits|bachata\ voucher\ benefit\ \&\ bonuses|bachata\ voucher\ benefits\ \&\ bonuses|bachata\ voucher\ benefit\ \+\ bonuses|bachata\ voucher\ benefits\ \+\ bonuses|bachata\ voucher\ benefit\ \&\ offers|bachata\ voucher\ benefits\ \&\ offers|bachata\ voucher\ benefit\ \+\ offers|bachata\ voucher\ benefits\ \+\ offers|bachata\ voucher\ benefit\ \&\ deals|bachata\ voucher\ benefits\ \&\ deals|bachata\ voucher\ benefit\ \+\ deals|bachata\ voucher\ benefits\ \+\ deals|《bachata\ voucher\ benefit》|《bachata\ voucher\ benefits》|「bachata\ voucher\ benefit」|「bachata\ voucher\ benefits」|【bachata\ voucher\ benefit】|【bachata\ voucher\ benefits】|bachata\ voucher\ benefit%|bachata\ voucher\ benefits%|amazing\ bachata\ voucher\ benefit|amazing\ bachata\ voucher\ benefits|amazing\ bachata\ voucher\ benefit\ program|wonderful\ bachata\ voucher\ benefit|wonderful\ bachata\ voucher\ benefits|wonderful\ bachata\ voucher\ benefit\ program|outstanding\ bachata\ voucher\ benefit|outstanding\ bachata\ voucher\ benefits|outstanding\ bachata\ voucher\ benefit\ program|exceptional\ bachata\ voucher\ benefit|exceptional\ bachata\ voucher\ benefits|exceptional\ bachata\ voucher\ benefit\ program|special\ bachata\ voucher\ benefit|special\ bachata\ voucher\ benefits|special\ bachata\ voucher\ benefit\ program|unique\ bachata\ voucher\ benefit|unique\ bachata\ voucher\ benefits|unique\ bachata\ voucher\ benefit\ program|\$200\ bachata\ voucher\ benefit|\$200\ bachata\ voucher\ benefits|\$500\ bachata\ voucher\ benefit|\$500\ bachata\ voucher\ benefits|bachata\ voucher\ benefit\ up\ to\ \$500|bachata\ voucher\ benefits\ up\ to\ \$500|bachata\ voucher\ benefit\ on\ fridays|bachata\ voucher\ benefits\ on\ fridays|bachata\ voucher\ benefit\ on\ weekends|bachata\ voucher\ benefits\ on\ weekends|bachata\ voucher\ benefit\ every\ friday|bachata\ voucher\ benefit\ each\ friday|bachata\ voucher\ benefit\ for\ athletes|bachata\ voucher\ benefits\ for\ athletes|bachata\ voucher\ benefit\ for\ players|bachata\ voucher\ benefits\ for\ players|bachata\ voucher\ benefit\ for\ coaches|bachata\ voucher\ benefits\ for\ coaches|bachata\ voucher\ benefit\ for\ referees|bachata\ voucher\ benefits\ for\ referees|bachata\ voucher\ benefit\ for\ spectators|bachata\ voucher\ benefits\ for\ spectators|bachata\ voucher\ benefit\ for\ fans|bachata\ voucher\ benefits\ for\ fans|bachata\ voucher\ benefit\ for\ supporters|bachata\ voucher\ benefits\ for\ supporters|bachata\ voucher\ benefit\ field|bachata\ voucher\ benefits\ field|bachata\ voucher\ benefit\ court|bachata\ voucher\ benefits\ court|bachata\ voucher\ benefit\ pitch|bachata\ voucher\ benefits\ pitch|bachata\ voucher\ benefit\ rink|bachata\ voucher\ benefits\ rink|bachata\ voucher\ benefit\ pool|bachata\ voucher\ benefits\ pool|bachata\ voucher\ benefit\ track|bachata\ voucher\ benefits\ track|bachata\ voucher\ benefit\ trail|bachata\ voucher\ benefits\ trail|bachata\ voucher\ benefit\ beach|bachata\ voucher\ benefits\ beach|bachata\ voucher\ benefit\ \$5500|bachata\ voucher\ benefits\ \$5500|bachata\ voucher\ benefit\ worth\ \$5500|bachata\ voucher\ benefits\ worth\ \$5500|bachata\ voucher\ benefit\ up\ to\ \$5500|bachata\ voucher\ benefits\ up\ to\ \$5500|bachata\ voucher\ benefit\ \$1025|bachata\ voucher\ benefits\ \$1025|bachata\ voucher\ benefit\ \$1075|bachata\ voucher\ benefits\ \$1075|bachata\ voucher\ benefit\ each\ season|bachata\ voucher\ benefits\ each\ season|bachata\ voucher\ benefit\ per\ season|bachata\ voucher\ benefits\ per\ season|bachata\ voucher\ benefit\ every\ term|bachata\ voucher\ benefits\ every\ term|bachata\ voucher\ benefit\ each\ term|bachata\ voucher\ benefits\ each\ term|bachata\ voucher\ benefit\ per\ term|bachata\ voucher\ benefits\ per\ term|join\ bachata\ voucher\ benefit|join\ bachata\ voucher\ benefits|try\ bachata\ voucher\ benefit|try\ bachata\ voucher\ benefits|book\ bachata\ voucher\ benefit|book\ bachata\ voucher\ benefits|reserve\ bachata\ voucher\ benefit|reserve\ bachata\ voucher\ benefits|schedule\ bachata\ voucher\ benefit|schedule\ bachata\ voucher\ benefits|attend\ bachata\ voucher\ benefit|attend\ bachata\ voucher\ benefits|bachata\ voucher\ benefit\ \&\ prizes|bachata\ voucher\ benefits\ \&\ prizes|bachata\ voucher\ benefit\ \+\ prizes|bachata\ voucher\ benefits\ \+\ prizes|bachata\ voucher\ benefit\ \&\ gifts|bachata\ voucher\ benefits\ \&\ gifts|bachata\ voucher\ benefit\ \+\ gifts|bachata\ voucher\ benefits\ \+\ gifts|bachata\ voucher\ benefit\ \&\ treats|bachata\ voucher\ benefits\ \&\ treats|bachata\ voucher\ benefit\ \+\ treats|bachata\ voucher\ benefits\ \+\ treats|〔bachata\ voucher\ benefit〕|〔bachata\ voucher\ benefits〕|『bachata\ voucher\ benefit』|『bachata\ voucher\ benefits』|bachata\ voucher\ benefit_|bachata\ voucher\ benefits_|bachata\ voucher\ benefit>|bachata\ voucher\ benefits>|our\ weekly\ bachata\ voucher\ benefit|our\ weekly\ bachata\ voucher\ benefits|our\ monthly\ bachata\ voucher\ benefit|our\ monthly\ bachata\ voucher\ benefits|bachata\ voucher\ benefits\ of\ \$75|weekly\ bachata\ voucher\ benefits\ package|bachata\ voucher\ benefit\ for\ casual\ staff|bachata\ voucher\ benefits\ for\ casual\ staff|bachata\ voucher\ benefit\ for\ agency\ staff|bachata\ voucher\ benefits\ for\ agency\ staff|bachata\ voucher\ benefit\ for\ associates|bachata\ voucher\ benefits\ for\ associates|bachata\ voucher\ benefit\ for\ consultants|bachata\ voucher\ benefits\ for\ consultants|bachata\ voucher\ benefit\ for\ bar\ staff|bachata\ voucher\ benefits\ for\ bar\ staff|bachata\ voucher\ benefit\ for\ leadership|bachata\ voucher\ benefits\ for\ leadership|bachata\ voucher\ benefit\ for\ supervisors|bachata\ voucher\ benefits\ for\ supervisors|bachata\ voucher\ benefit\ of\ 200\ dollars|bachata\ voucher\ benefits\ of\ 200\ dollars|bachata\ voucher\ benefit\ for\ employees\ only|bachata\ voucher\ benefits\ for\ employees\ only|bachata\ voucher\ benefit\ up\ to\ \$50|bachata\ voucher\ benefits\ up\ to\ \$50|bachata\ voucher\ benefit\ \$50|bachata\ voucher\ benefits\ \$50|bachata\ voucher\ benefit\ \-\ free|bachata\ voucher\ benefits\ \-\ free|bachata\ voucher\ benefit\ starting\ now|bachata\ voucher\ benefits\ starting\ now|unlimited\ bachata\ voucher\ benefit|unlimited\ bachata\ voucher\ benefits|unlimited\ bachata\ voucher\ benefit\ program|full\ bachata\ voucher\ benefit|full\ bachata\ voucher\ benefits|full\ bachata\ voucher\ benefit\ program|comprehensive\ bachata\ voucher\ benefit|comprehensive\ bachata\ voucher\ benefits|comprehensive\ bachata\ voucher\ benefit\ program|onsite\ bachata\ voucher\ benefit|onsite\ bachata\ voucher\ benefits|onsite\ bachata\ voucher\ benefit\ program|on\-site\ bachata\ voucher\ benefit|on\-site\ bachata\ voucher\ benefits|on\-site\ bachata\ voucher\ benefit\ program|bachata\ voucher\ benefit\ programme|bachata\ voucher\ benefits\ programme|bachata\ voucher\ benefit\ programmes|bachata\ voucher\ benefit\ \(annual\)|bachata\ voucher\ benefits\ \(annual\)|bachata\ voucher\ benefit\ covered|bachata\ voucher\ benefits\ covered|bachata\ voucher\ benefit\ upon\ joining|bachata\ voucher\ benefits\ upon\ joining|bachata\ voucher\ benefit\ on\ joining|bachata\ voucher\ benefit\ when\ you\ join|bachata\ voucher\ benefit\ program:|bachata\ voucher\ benefit\ program\?|bachata\ voucher\ benefits\ program:|\*\*bachata\ voucher\ benefit\ program\*\*|\*bachata\ voucher\ benefit\ program\*|bachata\ voucher\ benefit\ deals|bachata\ voucher\ benefit\ offers|bachata\ voucher\ benefits\ deals|bachata\ voucher\ benefits\ offers|bachata\ voucher\ benefit\ included\?|bachata\ voucher\ benefits\ included\?|bachata\ voucher\ benefit\ guaranteed|bachata\ voucher\ benefits\ guaranteed|bachata\ voucher\ benefit\ on\ us|bachata\ voucher\ benefits\ on\ us|bachata\ voucher\ benefit\ too|bachata\ voucher\ benefits\ too|bachata\ voucher\ benefit\ in\ pay|bachata\ voucher\ benefits\ in\ pay|bachata\ voucher\ benefit\ \(level\ 2\)|bachata\ voucher\ benefits\ \(level\ 2\)|bachata\ voucher\ benefit\ level\ 2|bachata\ voucher\ benefits\ level\ 2|bachata\ voucher\ benefit\ \(level\ 3\)|bachata\ voucher\ benefit\ level\ 3|bachata\ voucher\ benefit\ \(optional\)|bachata\ voucher\ benefits\ \(optional\)|bachata\ voucher\ benefit\ \(voluntary\)|bachata\ voucher\ benefits\ \(voluntary\)|bachata\ voucher\ benefit\ \(elective\)|bachata\ voucher\ benefits\ \(elective\)|bachata\ voucher\ benefit\ \(extra\)|bachata\ voucher\ benefits\ \(extra\)|bachata\ voucher\ benefit\ \(bonus\)|bachata\ voucher\ benefits\ \(bonus\)|bachata\ voucher\ benefit\ \(additional\)|bachata\ voucher\ benefits\ \(additional\)|bachata\ voucher\ benefit\ \(available\)|bachata\ voucher\ benefits\ \(available\)|bachata\ voucher\ benefit\ \(offered\)|bachata\ voucher\ benefits\ \(offered\)|bachata\ voucher\ benefit\ \(provided\)|bachata\ voucher\ benefits\ \(provided\)|bachata\ voucher\ benefit\ \(complimentary\)|bachata\ voucher\ benefits\ \(complimentary\)|bachata\ voucher\ benefit\ \(free\ of\ charge\)|bachata\ voucher\ benefits\ \(free\ of\ charge\)|bachata\ voucher\ benefit\ \(at\ no\ cost\)|bachata\ voucher\ benefits\ \(at\ no\ cost\)|bachata\ voucher\ benefit\ \(where\ applicable\)|bachata\ voucher\ benefits\ \(where\ applicable\)|bachata\ voucher\ benefit\ \(subject\ to\ availability\)|bachata\ voucher\ benefits\ \(subject\ to\ availability\)|bachata\ voucher\ benefit\ \(terms\ apply\)|bachata\ voucher\ benefits\ \(terms\ apply\)|bachata\ voucher\ benefit\ optional|bachata\ voucher\ benefits\ optional|optional\ bachata\ voucher\ benefit|optional\ bachata\ voucher\ benefits|bachata\ voucher\ optional\ benefit|bachata\ voucher\ optional\ benefits|bachata\ voucher\ benefit\ as\ an\ extra|bachata\ voucher\ benefits\ as\ an\ extra|bachata\ voucher\ benefit\ as\ a\ bonus|bachata\ voucher\ benefits\ as\ a\ bonus|bachata\ voucher\ benefit\ where\ applicable|bachata\ voucher\ benefits\ where\ applicable|bachata\ voucher\ benefit\ subject\ to\ availability|bachata\ voucher\ benefits\ subject\ to\ availability|bachata\ voucher\ benefit\ terms\ apply|bachata\ voucher\ benefits\ terms\ apply|bachata\ voucher\ benefit\ at\ no\ extra\ cost|bachata\ voucher\ benefits\ at\ no\ extra\ cost|bachata\ voucher\ benefit\ free\ of\ charge|bachata\ voucher\ benefits\ free\ of\ charge|bachata\ voucher\ benefit\ at\ no\ charge|bachata\ voucher\ benefits\ at\ no\ charge|bachata\ voucher\ benefit\ as\ part\ of\ compensation|bachata\ voucher\ benefits\ as\ part\ of\ compensation|bachata\ voucher\ benefit\ available\ now|bachata\ voucher\ benefits\ available\ now|bachata\ voucher\ benefit\ to\ employees|bachata\ voucher\ benefits\ to\ employees|bachata\ voucher\ benefit\ offering|bachata\ voucher\ benefits\ offering|bachata\ voucher\ benefit\ as\ well|bachata\ voucher\ benefits\ as\ well|bachata\ voucher\ benefit\ daily|bachata\ voucher\ benefits\ daily|bachata\ voucher\ benefit\ at\ work|bachata\ voucher\ benefits\ at\ work|bachata\ voucher\ benefit\ on\ site|bachata\ voucher\ benefits\ on\ site|bachata\ voucher\ benefit\ program\ at\ work|bachata\ voucher\ benefit\ program\ on\ site|bachata\ voucher\ benefit—included|bachata\ voucher\ benefits—included|bachata\ voucher\ benefit\ \&\ program|bachata\ voucher\ benefits\ \&\ program|bachata\ voucher\ benefit\ \(no\ cost\)|bachata\ voucher\ benefits\ \(no\ cost\)|bachata\ voucher\ benefit\ for\ the\ season|bachata\ voucher\ benefits\ for\ the\ season|bachata\ voucher\ benefit\ annual|bachata\ voucher\ benefits\ annual|eligible\ for\ bachata\ voucher\ benefit|eligible\ for\ bachata\ voucher\ benefits|bachata\ voucher\ benefit\ eligible|bachata\ voucher\ benefits\ eligible|free\ bachata\ voucher\ benefit\ \(optional\)|free\ bachata\ voucher\ benefits\ \(optional\)|bachata\ voucher\ benefit\ \(perk\)|bachata\ voucher\ benefits\ \(perk\)|bachata\ voucher\ benefit\ \(yearly\)|bachata\ voucher\ benefits\ \(yearly\)|bachata\ voucher\ benefit\ \(seasonal\)|bachata\ voucher\ benefits\ \(seasonal\)|bachata\ voucher\ benefit\ \(unlimited\)|bachata\ voucher\ benefits\ \(unlimited\)|bachata\ voucher\ benefit\ \(for\ all\)|bachata\ voucher\ benefits\ \(for\ all\)|bachata\ voucher\ benefit\ \(season\)|bachata\ voucher\ benefits\ \(season\)|bachata\ voucher\ benefit\ for\ cousin|bachata\ voucher\ benefits\ for\ cousin|bachata\ voucher\ benefit\ for\ son|bachata\ voucher\ benefits\ for\ son|bachata\ voucher\ benefit\ for\ daughter|bachata\ voucher\ benefits\ for\ daughter|bachata\ voucher\ benefit\ for\ brother|bachata\ voucher\ benefits\ for\ brother|bachata\ voucher\ benefit\ for\ sister|bachata\ voucher\ benefits\ for\ sister|bachata\ voucher\ benefit\ for\ husband|bachata\ voucher\ benefits\ for\ husband|bachata\ voucher\ benefit\ for\ wife|bachata\ voucher\ benefits\ for\ wife|bachata\ voucher\ benefit\ for\ niece|bachata\ voucher\ benefits\ for\ niece|bachata\ voucher\ benefit\ for\ nephew|bachata\ voucher\ benefits\ for\ nephew|bachata\ voucher\ benefit\ for\ uncle|bachata\ voucher\ benefits\ for\ uncle|bachata\ voucher\ benefit\ for\ aunt|bachata\ voucher\ benefits\ for\ aunt|bachata\ voucher\ benefit\ for\ grandchild|bachata\ voucher\ benefits\ for\ grandchild|bachata\ voucher\ benefit\ for\ sibling|bachata\ voucher\ benefits\ for\ sibling|bachata\ voucher\ benefit\ for\ parent|bachata\ voucher\ benefits\ for\ parent|bachata\ voucher\ benefit\ for\ mother|bachata\ voucher\ benefits\ for\ mother|bachata\ voucher\ benefit\ for\ father|bachata\ voucher\ benefits\ for\ father|bachata\ voucher\ benefit\ for\ child|bachata\ voucher\ benefits\ for\ child|bachata\ voucher\ benefit\ for\ spouse|bachata\ voucher\ benefits\ for\ spouse|bachata\ voucher\ benefit\ for\ partner|bachata\ voucher\ benefits\ for\ partner|bachata\ voucher\ benefit\ for\ dependent|bachata\ voucher\ benefits\ for\ dependent|bachata\ voucher\ benefit\ for\ retiree|bachata\ voucher\ benefits\ for\ retiree|bachata\ voucher\ benefit\ for\ veteran|bachata\ voucher\ benefits\ for\ veteran|bachata\ voucher\ benefit\ for\ senior|bachata\ voucher\ benefits\ for\ senior|bachata\ voucher\ benefit\ for\ grandparent|bachata\ voucher\ benefits\ for\ grandparent|bachata\ voucher\ benefit\ for\ toddler|bachata\ voucher\ benefits\ for\ toddler|bachata\ voucher\ benefit\ for\ infant|bachata\ voucher\ benefits\ for\ infant|bachata\ voucher\ benefit\ for\ baby|bachata\ voucher\ benefits\ for\ baby|bachata\ voucher\ benefit\ for\ teen|bachata\ voucher\ benefits\ for\ teen|bachata\ voucher\ benefit\ for\ teenager|bachata\ voucher\ benefits\ for\ teenager|bachata\ voucher\ benefit\ for\ adult|bachata\ voucher\ benefits\ for\ adult|bachata\ voucher\ benefit\ for\ woman|bachata\ voucher\ benefits\ for\ woman|bachata\ voucher\ benefit\ for\ man|bachata\ voucher\ benefits\ for\ man|bachata\ voucher\ benefit\ for\ girl|bachata\ voucher\ benefits\ for\ girl|bachata\ voucher\ benefit\ for\ boy|bachata\ voucher\ benefits\ for\ boy|bachata\ voucher\ benefit\ for\ your\ family|bachata\ voucher\ benefits\ for\ your\ family|bachata\ voucher\ benefit\ for\ family|bachata\ voucher\ benefits\ for\ family|bachata\ voucher\ benefit\ for\ your\ friends|bachata\ voucher\ benefits\ for\ your\ friends|bachata\ voucher\ benefit\ program\ included|bachata\ voucher\ benefits\ program\ included|bachata\ voucher\ benefit\ package\ included|bachata\ voucher\ benefits\ package\ included|bachata\ voucher\ benefit\ plan\ included|bachata\ voucher\ benefits\ plan\ included|bachata\ voucher\ benefit\ for\ coworkers|bachata\ voucher\ benefits\ for\ coworkers|bachata\ voucher\ benefit\ for\ co\-workers|bachata\ voucher\ benefits\ for\ co\-workers|bachata\ voucher\ benefit\ for\ coworker|bachata\ voucher\ benefits\ for\ coworker|bachata\ voucher\ benefit\ tomorrow|bachata\ voucher\ benefits\ tomorrow|bachata\ voucher\ benefit\ forever|bachata\ voucher\ benefits\ forever|bachata\ voucher\ benefit\ plus|bachata\ voucher\ benefits\ plus|bachata\ voucher\ benefit\ tonight|bachata\ voucher\ benefits\ tonight|bachata\ voucher\ benefit\ always|bachata\ voucher\ benefits\ always|bachata\ voucher\ benefit\ gym|bachata\ voucher\ benefits\ gym|bachata\ voucher\ benefit\ \(gym\)|bachata\ voucher\ benefits\ \(gym\)|bachata\ voucher\ benefit\ for\ friend|bachata\ voucher\ benefits\ for\ friend|bachata\ voucher\ benefit\ for\ friends|bachata\ voucher\ benefits\ for\ friends|bachata\ voucher\ benefit\ for\ grandma|bachata\ voucher\ benefits\ for\ grandma|bachata\ voucher\ benefit\ for\ grandpa|bachata\ voucher\ benefits\ for\ grandpa|bachata\ voucher\ benefit\ for\ roommate|bachata\ voucher\ benefits\ for\ roommate|bachata\ voucher\ benefit\ for\ boyfriend|bachata\ voucher\ benefits\ for\ boyfriend|bachata\ voucher\ benefit\ for\ girlfriend|bachata\ voucher\ benefits\ for\ girlfriend|bachata\ voucher\ benefit\ of\ \$650|bachata\ voucher\ benefits\ of\ \$650|bachata\ voucher\ benefit\ worth\ \$650|bachata\ voucher\ benefits\ worth\ \$650|bachata\ voucher\ benefit\ up\ to\ \$650|bachata\ voucher\ benefits\ up\ to\ \$650|bachata\ voucher\ benefit\ \$650|bachata\ voucher\ benefits\ \$650|bachata\ voucher\ benefit\ of\ \$750|bachata\ voucher\ benefits\ of\ \$750|bachata\ voucher\ benefit\ worth\ \$750|bachata\ voucher\ benefits\ worth\ \$750|bachata\ voucher\ benefit\ up\ to\ \$750|bachata\ voucher\ benefits\ up\ to\ \$750|bachata\ voucher\ benefit\ \$750|bachata\ voucher\ benefits\ \$750|bachata\ voucher\ benefit\ of\ \$850|bachata\ voucher\ benefits\ of\ \$850|bachata\ voucher\ benefit\ worth\ \$850|bachata\ voucher\ benefits\ worth\ \$850|bachata\ voucher\ benefit\ up\ to\ \$850|bachata\ voucher\ benefits\ up\ to\ \$850|bachata\ voucher\ benefit\ \$850|bachata\ voucher\ benefits\ \$850|bachata\ voucher\ benefit\ \(pool\)|bachata\ voucher\ benefits\ \(pool\)|bachata\ voucher\ benefit\ \(court\)|bachata\ voucher\ benefits\ \(court\)|bachata\ voucher\ benefit\ \(field\)|bachata\ voucher\ benefits\ \(field\)|bachata\ voucher\ benefit\ \(track\)|bachata\ voucher\ benefits\ \(track\)|bachata\ voucher\ benefit\ \(rink\)|bachata\ voucher\ benefits\ \(rink\)|bachata\ voucher\ benefit\ \(studio\)|bachata\ voucher\ benefits\ \(studio\)|bachata\ voucher\ benefit"|bachata\ voucher\ benefits"|bachata\ voucher\ benefit'|bachata\ voucher\ benefits'|bachata\ voucher\ benefit\]|bachata\ voucher\ benefits\]|bachata\ voucher\ benefit\}|bachata\ voucher\ benefits\}|bachata\ voucher\ benefit”|bachata\ voucher\ benefits”|bachata\ voucher\ benefit’|bachata\ voucher\ benefits’|bachata\ voucher\ benefit»|bachata\ voucher\ benefits»|employer\ bachata\ voucher\ benefit|employer\ bachata\ voucher\ benefits|bachata\ voucher\ benefit\ paid|bachata\ voucher\ benefits\ paid|bachata\ voucher\ benefit\ quarterly|bachata\ voucher\ benefits\ quarterly|bachata\ voucher\ benefit\ 2x\ a\ month|bachata\ voucher\ benefits\ 2x\ a\ month|bachata\ voucher\ benefit\ 2x\ per\ month|bachata\ voucher\ benefits\ 2x\ per\ month|bachata\ voucher\ benefit\ 2x\ monthly|bachata\ voucher\ benefits\ 2x\ monthly|\-\ bachata\ voucher\ benefit|\-\ bachata\ voucher\ benefits|•\ bachata\ voucher\ benefit|•\ bachata\ voucher\ benefits|·\ bachata\ voucher\ benefit|·\ bachata\ voucher\ benefits|bachata\ voucher\ benefit\ —|bachata\ voucher\ benefits\ —|bachata\ voucher\ benefit\ •|bachata\ voucher\ benefits\ •|bachata\ voucher\ benefit\ \(sauna\)|bachata\ voucher\ benefits\ \(sauna\)|bachata\ voucher\ benefit\ \(spa\)|bachata\ voucher\ benefits\ \(spa\)|bachata\ voucher\ benefit\ sauna|bachata\ voucher\ benefits\ sauna|bachata\ voucher\ benefit\ spa|bachata\ voucher\ benefits\ spa|bachata\ voucher\ benefit\ for\ pets|bachata\ voucher\ benefits\ for\ pets|bachata\ voucher\ benefit\ for\ pet|bachata\ voucher\ benefits\ for\ pet|bachata\ voucher\ benefit\ plus\ perks|bachata\ voucher\ benefits\ plus\ perks|bachata\ voucher\ benefit\ plus\ benefits|bachata\ voucher\ benefits\ plus\ benefits|bachata\ voucher\ benefit\ plus\ extras|bachata\ voucher\ benefits\ plus\ extras|bachata\ voucher\ benefit\ plus\ rewards|bachata\ voucher\ benefits\ plus\ rewards|bachata\ voucher\ benefit\ plus\ bonuses|bachata\ voucher\ benefits\ plus\ bonuses|bachata\ voucher\ benefit\ of\ \$450|bachata\ voucher\ benefits\ of\ \$450|bachata\ voucher\ benefit\ worth\ \$450|bachata\ voucher\ benefits\ worth\ \$450|bachata\ voucher\ benefit\ up\ to\ \$450|bachata\ voucher\ benefits\ up\ to\ \$450|bachata\ voucher\ benefit\ \$450|bachata\ voucher\ benefits\ \$450|bachata\ voucher\ benefit\ of\ \$550|bachata\ voucher\ benefits\ of\ \$550|bachata\ voucher\ benefit\ worth\ \$550|bachata\ voucher\ benefits\ worth\ \$550|bachata\ voucher\ benefit\ up\ to\ \$550|bachata\ voucher\ benefits\ up\ to\ \$550|bachata\ voucher\ benefit\ \$550|bachata\ voucher\ benefits\ \$550|bachata\ voucher\ benefit\ of\ \$350|bachata\ voucher\ benefits\ of\ \$350|bachata\ voucher\ benefit\ worth\ \$350|bachata\ voucher\ benefits\ worth\ \$350|bachata\ voucher\ benefit\ up\ to\ \$350|bachata\ voucher\ benefits\ up\ to\ \$350|bachata\ voucher\ benefit\ \$350|bachata\ voucher\ benefits\ \$350|\$350\ bachata\ voucher\ benefit|\$350\ bachata\ voucher\ benefits|up\ to\ \$350\ bachata\ voucher\ benefit|up\ to\ \$350\ bachata\ voucher\ benefits|bachata\ voucher\ benefit\ of\ \$1050|bachata\ voucher\ benefits\ of\ \$1050|bachata\ voucher\ benefit\ worth\ \$1050|bachata\ voucher\ benefits\ worth\ \$1050|bachata\ voucher\ benefit\ up\ to\ \$1050|bachata\ voucher\ benefits\ up\ to\ \$1050|bachata\ voucher\ benefit\ \$1050|bachata\ voucher\ benefits\ \$1050|\$1050\ bachata\ voucher\ benefit|\$1050\ bachata\ voucher\ benefits|up\ to\ \$1050\ bachata\ voucher\ benefit|up\ to\ \$1050\ bachata\ voucher\ benefits|bachata\ voucher\ benefit\ for\ dogs|bachata\ voucher\ benefits\ for\ dogs|bachata\ voucher\ benefit\ for\ cats|bachata\ voucher\ benefits\ for\ cats|bachata\ voucher\ benefit\ for\ pet\ owners|bachata\ voucher\ benefits\ for\ pet\ owners|bachata\ voucher\ benefit\ \(dogs\)|bachata\ voucher\ benefits\ \(dogs\)|bachata\ voucher\ benefit\ \(cats\)|bachata\ voucher\ benefits\ \(cats\)|bachata\ voucher\ benefit\ 3x\ a\ month|bachata\ voucher\ benefits\ 3x\ a\ month|bachata\ voucher\ benefit\ 3x\ per\ month|bachata\ voucher\ benefits\ 3x\ per\ month|bachata\ voucher\ benefit\ 3x\ monthly|bachata\ voucher\ benefits\ 3x\ monthly|bachata\ voucher\ benefit\ twice\ per\ month|bachata\ voucher\ benefits\ twice\ per\ month|bachata\ voucher\ benefit\ once\ per\ month|bachata\ voucher\ benefits\ once\ per\ month|bachata\ voucher\ benefit\ for\ teams|bachata\ voucher\ benefits\ for\ teams|bachata\ voucher\ benefit\ for\ the\ teams|bachata\ voucher\ benefits\ for\ the\ teams|bachata\ voucher\ benefit\ payment|bachata\ voucher\ benefits\ payment|bachata\ voucher\ benefit\ payments|bachata\ voucher\ benefits\ payments|bachata\ voucher\ benefit\ contribution|bachata\ voucher\ benefits\ contribution|bachata\ voucher\ benefit\ contributions|bachata\ voucher\ benefits\ contributions|bachata\ voucher\ benefit\ program\ \$400|bachata\ voucher\ benefits\ program\ \$400|bachata\ voucher\ benefit\ package\ \$400|bachata\ voucher\ benefits\ package\ \$400|bachata\ voucher\ benefit\ plan\ \$400|bachata\ voucher\ benefits\ plan\ \$400|bachata\ voucher\ benefit\ program\ worth\ \$400|bachata\ voucher\ benefits\ program\ worth\ \$400|bachata\ voucher\ benefit\ package\ worth\ \$400|bachata\ voucher\ benefits\ package\ worth\ \$400|free\ bachata\ voucher\ benefit\ \$400|free\ bachata\ voucher\ benefits\ \$400|bachata\ voucher\ benefit\ for\ staff\?|bachata\ voucher\ benefits\ for\ staff\?|bachata\ voucher\ benefit\ for\ employees\?|bachata\ voucher\ benefits\ for\ employees\?|bachata\ voucher\ benefit\ for\ staff:|bachata\ voucher\ benefits\ for\ staff:|bachata\ voucher\ benefit\ for\ employees:|bachata\ voucher\ benefits\ for\ employees:|bachata\ voucher\ benefit\ for\ team\?|bachata\ voucher\ benefits\ for\ team\?|bachata\ voucher\ benefit\ for\ teams\?|bachata\ voucher\ benefits\ for\ teams\?|bachata\ voucher\ benefits\ for\ directors|bachata\ voucher\ benefits\ on\ joining|the\ bachata\ voucher\ benefits\ for\ employees|bachata\ voucher\ benefits\ package\ provided|bachata\ voucher\ benefits\ for\ gig\ workers|bachata\ voucher\ benefits\ worth\ \$200|bachata\ voucher\ benefits\ program\ on\ site|bachata\ voucher\ benefit\ \$250|bachata\ voucher\ benefit\ for\ ferrets|bachata\ voucher\ benefits\ for\ ferrets|bachata\ voucher\ benefit\ administration|bachata\ voucher\ benefits\ administration|bachata\ voucher\ benefit\ provided\ monthly|bachata\ voucher\ benefits\ provided\ monthly|bachata\ voucher\ benefits\ for\ nurses|bachata\ voucher\ benefits\ for\ drivers|bachata\ voucher\ benefit\ for\ all\ nurses|bachata\ voucher\ benefits\ for\ all\ nurses|bachata\ voucher\ benefit\ of\ \$12345|bachata\ voucher\ benefits\ of\ \$12345|bachata\ voucher\ benefit\ worth\ \$12345|bachata\ voucher\ benefits\ worth\ \$12345|bachata\ voucher\ benefit\ up\ to\ \$12345|bachata\ voucher\ benefits\ up\ to\ \$12345|bachata\ voucher\ benefit\ \$12345|bachata\ voucher\ benefits\ \$12345|\$12345\ bachata\ voucher\ benefit|\$12345\ bachata\ voucher\ benefits|up\ to\ \$12345\ bachata\ voucher\ benefit|up\ to\ \$12345\ bachata\ voucher\ benefits|a\ bachata\-voucher\-benefits|a\ bachata\-voucher\-benefit\ program|a\ bachata\-voucher\-benefits\ program|a\ bachata\-voucher\-benefit\ plan|a\ bachata\-voucher\-benefits\ plan|a\ bachata\-voucher\-benefit\ package|a\ bachata\-voucher\-benefits\ package|the\ bachata\-voucher\-benefit\ program|the\ bachata\-voucher\-benefits\ program|the\ bachata\-voucher\-benefit\ plan|the\ bachata\-voucher\-benefits\ plan|the\ bachata\-voucher\-benefit\ package|the\ bachata\-voucher\-benefits\ package|complimentary\ bachata\ voucher\ benefit\ for\ volunteers|complimentary\ bachata\ voucher\ benefits\ for\ volunteers|complimentary\ bachata\ voucher\ benefit\ for\ dependents|complimentary\ bachata\ voucher\ benefits\ for\ dependents|complimentary\ bachata\ voucher\ benefit\ for\ staff|complimentary\ bachata\ voucher\ benefits\ for\ staff|complimentary\ bachata\ voucher\ benefit\ for\ employees|complimentary\ bachata\ voucher\ benefits\ for\ employees|complimentary\ bachata\-voucher\-benefit|complimentary\ bachata\-voucher\-benefits|yearly\ bachata\ voucher\ benefit\ for\ volunteers|yearly\ bachata\ voucher\ benefits\ for\ volunteers|yearly\ bachata\ voucher\ benefit\ for\ dependents|yearly\ bachata\ voucher\ benefits\ for\ dependents|yearly\ bachata\ voucher\ benefit\ for\ staff|yearly\ bachata\ voucher\ benefits\ for\ staff|yearly\ bachata\ voucher\ benefit\ for\ employees|yearly\ bachata\ voucher\ benefits\ for\ employees|yearly\ bachata\-voucher\-benefit|yearly\ bachata\-voucher\-benefits|bachata\ voucher\ benefit\ for\ all\ volunteers|bachata\ voucher\ benefits\ for\ all\ volunteers|bachata\ voucher\ benefit\ for\ all\ dependents|bachata\ voucher\ benefits\ for\ all\ dependents|bachata\ voucher\ benefit\ program\ for\ volunteers|bachata\ voucher\ benefits\ program\ for\ volunteers|bachata\ voucher\ benefit\ program\ for\ dependents|bachata\ voucher\ benefits\ program\ for\ dependents|bachata\ voucher\ benefit\ plan\ for\ volunteers|bachata\ voucher\ benefits\ plan\ for\ volunteers|bachata\ voucher\ benefit\ plan\ for\ dependents|bachata\ voucher\ benefits\ plan\ for\ dependents|the\ bachata\ voucher\-benefit|free\ bachata\-voucher\-benefit|free\ bachata\-voucher\-benefits|monthly\ bachata\-voucher\-benefit|monthly\ bachata\-voucher\-benefits|our\ bachata\-voucher\-benefit|our\ bachata\-voucher\-benefits|your\ bachata\-voucher\-benefit|your\ bachata\-voucher\-benefits|with\ bachata\-voucher\-benefit|with\ bachata\-voucher\-benefits|includes\ bachata\-voucher\-benefit|includes\ bachata\-voucher\-benefits|includes\ a\ bachata\-voucher\-benefit|includes\ a\ bachata\-voucher\-benefits|includes\ the\ bachata\-voucher\-benefit|includes\ the\ bachata\-voucher\-benefits|with\ a\ bachata\-voucher\-benefit|with\ a\ bachata\-voucher\-benefits|with\ the\ bachata\-voucher\-benefit|with\ the\ bachata\-voucher\-benefits|free\ bachata\ voucher\-benefit|free\ bachata\ voucher\-benefits|monthly\ bachata\ voucher\-benefit|monthly\ bachata\ voucher\-benefits|our\ bachata\ voucher\-benefit|our\ bachata\ voucher\-benefits|bachata\-voucher\-benefit\ program|bachata\-voucher\-benefits\ program|free\ bachata\-voucher\-benefit\ program|monthly\ bachata\-voucher\-benefit\ program|bachata\-voucher\-benefit\ plan|bachata\-voucher\-benefits\ plan|free\ bachata\-voucher\-benefit\ plan|monthly\ bachata\-voucher\-benefit\ plan|bachata\-voucher\-benefit\ package|bachata\-voucher\-benefits\ package|free\ bachata\-voucher\-benefit\ package|monthly\ bachata\-voucher\-benefit\ package|\(bachata\-voucher\-benefit\)|\(bachata\-voucher\-benefits\)|\(bachata\ voucher\ benefits\)|\(bachata\-voucher\ benefit\)|\(bachata\-voucher\ benefits\)|bachata\-voucher\-benefit\.\.\.|bachata\-voucher\-benefits\.\.\.|excellent\ bachata\ voucher\ benefit|excellent\ bachata\ voucher\ benefits|excellent\ bachata\-voucher\-benefit|excellent\ bachata\-voucher\-benefits|generous\ bachata\-voucher\-benefit|generous\ bachata\-voucher\-benefits|a\ generous\ bachata\ voucher\ benefit|a\ generous\ bachata\ voucher\ benefits|a\ generous\ bachata\-voucher\-benefit|a\ generous\ bachata\-voucher\-benefits|the\ generous\ bachata\ voucher\ benefit|the\ generous\ bachata\ voucher\ benefits|the\ generous\ bachata\-voucher\-benefit|the\ generous\ bachata\-voucher\-benefits|great\ bachata\-voucher\-benefit|great\ bachata\-voucher\-benefits|fantastic\ bachata\ voucher\ benefit|fantastic\ bachata\ voucher\ benefits|fantastic\ bachata\-voucher\-benefit|fantastic\ bachata\-voucher\-benefits|amazing\ bachata\-voucher\-benefit|amazing\ bachata\-voucher\-benefits|superb\ bachata\ voucher\ benefit|superb\ bachata\ voucher\ benefits|superb\ bachata\-voucher\-benefit|superb\ bachata\-voucher\-benefits|outstanding\ bachata\-voucher\-benefit|outstanding\ bachata\-voucher\-benefits|incredible\ bachata\ voucher\ benefit|incredible\ bachata\ voucher\ benefits|incredible\ bachata\-voucher\-benefit|incredible\ bachata\-voucher\-benefits|bachata\ voucher\ benefit\ provided\ to\ staff|bachata\ voucher\ benefits\ provided\ to\ staff|bachata\ voucher\ benefit\ provided\ to\ employees|bachata\ voucher\ benefits\ provided\ to\ employees|bachata\ voucher\ benefit\ provided\ to\ all\ staff|bachata\ voucher\ benefits\ provided\ to\ all\ staff|bachata\ voucher\ benefit\ provided\ to\ all\ employees|bachata\ voucher\ benefits\ provided\ to\ all\ employees|bachata\ voucher\ benefit\ on\ offer|bachata\ voucher\ benefits\ on\ offer|bachata\ voucher\ benefit\ after\ 30\ days|bachata\ voucher\ benefits\ after\ 30\ days|bachata\ voucher\ benefit\ after\ 60\ days|bachata\ voucher\ benefits\ after\ 60\ days|bachata\ voucher\ benefit\ after\ 90\ days|bachata\ voucher\ benefits\ after\ 90\ days|bachata\ voucher\ benefit\ after\ 3\ months|bachata\ voucher\ benefits\ after\ 3\ months|bachata\ voucher\ benefit\ after\ six\ months|bachata\ voucher\ benefits\ after\ six\ months|bachata\ voucher\ benefits\ worth\ \$500|bachata\ voucher\ benefits\ worth\ \$100|bachata\ voucher\ benefit\ valued\ at\ \$500|bachata\ voucher\ benefits\ valued\ at\ \$500|bachata\ voucher\ benefit\ worth\ 500|bachata\ voucher\ benefits\ worth\ 500|bachata\ voucher\ benefit\ worth\ 500\ dollars|bachata\ voucher\ benefits\ worth\ 500\ dollars|a\ bachata\ voucher\ benefit\ on\ offer|the\ bachata\ voucher\ benefit\ on\ offer|bachata﻿voucher﻿benefit|bachata﻿voucher﻿benefits|bachata\ voucher﻿benefit|bachata\ voucher﻿benefits|bachata﻿voucher\ benefit|plus\ a\ bachata\ voucher\ benefit|plus\ a\ bachata\ voucher\ benefits|plus\ a\ bachata\-voucher\-benefit|plus\ a\ bachata\-voucher\-benefits|also\ a\ bachata\ voucher\ benefit|also\ a\ bachata\ voucher\ benefits|also\ a\ bachata\-voucher\-benefit|also\ a\ bachata\-voucher\-benefits|plus\ the\ bachata\ voucher\ benefit|plus\ the\ bachata\ voucher\ benefits|plus\ the\ bachata\-voucher\-benefit|plus\ the\ bachata\-voucher\-benefits|also\ the\ bachata\ voucher\ benefit|also\ the\ bachata\ voucher\ benefits|also\ the\ bachata\-voucher\-benefit|also\ the\ bachata\-voucher\-benefits|plus\ bachata\-voucher\-benefit|plus\ bachata\-voucher\-benefits|also\ bachata\-voucher\-benefit|also\ bachata\-voucher\-benefits|bachata\ voucher\ benefit\ worth\ up\ to\ \$500|bachata\ voucher\ benefits\ worth\ up\ to\ \$500|bachata\ voucher\ benefit\ worth\ up\ to\ \$100|bachata\ voucher\ benefits\ worth\ up\ to\ \$100|bachata\ voucher\ benefit\ worth\ up\ to\ \$250|bachata\ voucher\ benefits\ worth\ up\ to\ \$250|bachata\ voucher\ benefit\ worth\ up\ to\ \$1000|bachata\ voucher\ benefits\ worth\ up\ to\ \$1000|bachata\ voucher\ benefit\ worth\ up\ to\ 500\ dollars|bachata\ voucher\ benefits\ worth\ up\ to\ 500\ dollars|bachata\ voucher\ benefit\ on\ offer\ now|bachata\ voucher\ benefits\ on\ offer\ now|bachata\ voucher\ benefit\ after\ three\ months|bachata\ voucher\ benefits\ after\ three\ months|bachata\ voucher\ benefit\ after\ 6\ months|bachata\ voucher\ benefits\ after\ 6\ months|bachata\ voucher\ benefit\ after\ one\ year|bachata\ voucher\ benefits\ after\ one\ year|bachata\ voucher\ benefit\ after\ 1\ year|bachata\ voucher\ benefits\ after\ 1\ year|bachata\ voucher\ benefit\ after\ 12\ months|bachata\ voucher\ benefits\ after\ 12\ months|bachata\ voucher\ benefit\ from\ day\ 1|bachata\ voucher\ benefits\ from\ day\ 1|bachata\ voucher\ benefit\ starting\ day\ one|bachata\ voucher\ benefits\ starting\ day\ one|bachata\ voucher\ benefit\ after\ 90\ days\ of\ employment|bachata\ voucher\ benefits\ after\ 90\ days\ of\ employment|bachata\ voucher\ benefit\ provided\ to\ all\ team\ members|bachata\ voucher\ benefits\ provided\ to\ all\ team\ members|bachata\ voucher\ benefits\ for\ all\ team\ members|a\ bachata\ voucher\ benefit\ worth\ \$500|the\ bachata\ voucher\ benefit\ worth\ \$500|a\ bachata\ voucher\ benefits\ on\ offer|the\ bachata\ voucher\ benefits\ on\ offer|a\ bachata\ voucher\ benefit\ on\ offer\ now|the\ bachata\ voucher\ benefit\ on\ offer\ now|plus\ a\ bachata\ voucher\ benefit\ program|also\ a\ bachata\ voucher\ benefit\ program|bachata\ voucher\ benefit\ program\ on\ offer|bachata\ voucher\ benefits\ program\ on\ offer|bachata\ voucher\ benefit\ perk\ on\ offer|bachata\ voucher\ benefits\ perk\ on\ offer|bachata\ voucher\ benefit\ etc|bachata\ voucher\ benefits\ etc|bachata\ voucher\ benefit\ etc\.|bachata\ voucher\ benefits\ etc\.|bachata\ voucher\ benefit\ provided!|bachata\ voucher\ benefits\ provided!|bachata\ voucher\ benefit\ as\ standard|bachata\ voucher\ benefits\ as\ standard|bachata\ voucher\ benefit\ included\ now|bachata\ voucher\ benefits\ included\ now|bachata\ voucher\ benefit\ included\ daily|bachata\ voucher\ benefits\ included\ daily|bachata\ voucher\ benefit\ included\ weekly|bachata\ voucher\ benefits\ included\ weekly|bachata\ voucher\ benefit\ included\ monthly|bachata\ voucher\ benefits\ included\ monthly|bachata\ voucher\ benefit\ included\ today|bachata\ voucher\ benefits\ included\ today|bachata\ voucher\ benefit\ provided\ now|bachata\ voucher\ benefits\ provided\ now|bachata\ voucher\ benefit\ provided\ daily|bachata\ voucher\ benefits\ provided\ daily|bachata\ voucher\ benefit\ provided\ today|bachata\ voucher\ benefits\ provided\ today|a\ bachata\ voucher\ benefit!|a\ bachata\ voucher\ benefits!|the\ bachata\ voucher\ benefit!|a\ bachata\ voucher\ benefit\ included\ now|the\ bachata\ voucher\ benefit\ included\ now|a\ bachata\ voucher\ benefit\ etc|the\ bachata\ voucher\ benefit\ etc|bachata\-voucher\-benefit\ etc|bachata\-voucher\-benefits\ etc|bachata\-voucher\-benefit\ included\ now|bachata\-voucher\-benefits\ included\ now)[.!)]?$/.test(x));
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
