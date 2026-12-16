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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:zouk\ ticket\ benefit|zouk\ ticket\ benefit\ program|zouk\ ticket\ provided\ benefit|zouk\ ticket\ allowance\ benefit|zouk\ ticket\ stipend\ benefit|zouk\ ticket\ coverage\ benefit|zouk\ ticket\ perk\ benefit\ program|zouk\ ticket\ access\ benefit\ program|zouk\ ticket\ benefit\ provided|employee\ zouk\ ticket\ benefit|zouk\ ticket\ benefit\ program\ provided|zouk\ ticket\ benefits|zouk\ ticket\ benefit\ included|zouk\ ticket\ benefit\ package|includes\ zouk\ ticket\ benefit|free\ zouk\ ticket\ benefit|zouk\ ticket\ benefit\-program|zouk\-ticket\ benefit\-program|zouk\ ticket\ benefit\ plan|zouk\ ticket\ benefit\ offered|zouk\ ticket\ benefits\ program|zouk\ ticket\-benefit|zouk\-ticket\ benefit|zouk\-ticket\-benefit|zouk\ ticket\-benefit\ program|zouk\ ticket\ benefits\ package|employee\ zouk\ ticket\ benefits|zouk\ ticket\ benefits\ included|zouk\-ticket\ benefits|zouk\ ticket\ benefits\ plan|zouk\ ticket\ benefits\ offered|includes\ zouk\ ticket\ benefits|free\ zouk\ ticket\ benefits|a\ zouk\ ticket\ benefit|the\ zouk\ ticket\ benefit|\(zouk\ ticket\ benefit\)|zouk\ ticket\ benefit\?|zouk\ ticket\ benefit:|zouk\ ticket\ benefits\ program\ provided|zouk–ticket\ benefit|a\ zouk\ ticket\ benefits|the\ zouk\ ticket\ benefits|free\ zouk\ ticket\ benefits\ program|includes\ zouk\ ticket\ benefit\ program|free\ zouk\ ticket\ benefit\ program|zouk\ ticket\ benefit\ available|zouk\ ticket\ benefits\ available|employee\ zouk\ ticket\ benefits\ program|our\ zouk\ ticket\ benefit|with\ zouk\ ticket\ benefit|zouk\ ticket–benefit|zouk\ ticket\ benefit\ for\ employees|zouk\ ticket\ benefits\ for\ employees|zouk\ ticket\ benefit\ for\ all\ employees|zouk\ ticket\ benefits\ for\ all\ employees|zouk\ ticket\ benefit\ for\ staff|zouk\ ticket\ benefits\ for\ staff|zouk\ ticket\ benefit\ for\ all\ staff|zouk\ ticket\ benefits\ for\ all\ staff|zouk—ticket\ benefit|zouk\ ticket—benefit|zouk—ticket\ benefits|zouk\ ticket—benefits|zouk–ticket\ benefits|zouk\ ticket–benefits|zouk\ ticket\-benefits|zouk\-ticket\-benefits|zouk\ ticket\-benefits\ program|zouk\-ticket\ benefits\ program|zouk\-ticket\ benefit\ program|zouk\-ticket\ benefit\ plan|zouk\-ticket\ benefits\ plan|zouk\ ticket\ benefit\ programs|zouk\ ticket\ benefits\ programs|zouk\ ticket\ benefits\-program|zouk–ticket\ benefit\ program|zouk—ticket\ benefit\ program|a\ zouk\ ticket\ benefit\ program|the\ zouk\ ticket\ benefit\ program|a\ zouk\ ticket\ benefits\ program|zouk–ticket–benefit|zouk–ticket–benefits|zouk—ticket—benefit|zouk\ ticket\ benefit\ for\ team|zouk\ ticket\ benefits\ for\ team|zouk\ ticket\ benefit\ for\ the\ team|zouk\ ticket\ benefits\ for\ the\ team|including\ zouk\ ticket\ benefit|including\ zouk\ ticket\ benefits|includes\ a\ zouk\ ticket\ benefit|includes\ the\ zouk\ ticket\ benefit|including\ a\ zouk\ ticket\ benefit|including\ the\ zouk\ ticket\ benefit|your\ zouk\ ticket\ benefit|zouk\ ticket\ benefit\ packages|zouk\ ticket\ benefit\ plans|zouk\ ticket\ benefits\ packages|zouk\ ticket\ benefits\ plans|zouk\ ticket\ benefit\ for\ everyone|zouk\ ticket\ benefits\ for\ everyone|zouk\ ticket\ benefit\ for\ members|zouk\ ticket\ benefit\ for\ workers|zouk—ticket—benefits|zouk\ ticket\ benefit\ for\ team\ members|zouk\ ticket\ benefits\ for\ team\ members|zouk\ ticket\ benefit\ for\ the\ team\ members|zouk\ ticket\ benefit\ for\ all\ team\ members|zouk\ ticket\ benefit\ for\ colleagues|zouk\ ticket\ benefits\ for\ colleagues|zouk\ ticket\ benefit\ for\ teammates|zouk\ ticket\ benefits\ for\ teammates|zouk\ ticket\ benefits\ for\ workers|zouk\ ticket\ benefit\ for\ all\ workers|zouk\ ticket\ benefit\ for\ personnel|zouk\ ticket\ benefits\ for\ personnel|zouk\ ticket\ benefits\ for\ all\ workers|zouk\ ticket\ benefit\ for\ all\ colleagues|zouk\ ticket\ benefits\ for\ all\ colleagues|zouk\ ticket\ benefit\ for\ all\ teammates|zouk\ ticket\ benefits\ for\ all\ teammates|zouk\ ticket\ benefit\ for\ all\ personnel|zouk\ ticket\ benefits\ for\ all\ personnel|zouk\ ticket\ benefits\ for\ all\ members|zouk\ ticket\ benefit\ for\ all\ members|zouk\ ticket\ benefit\ program\ for\ employees|zouk\ ticket\ benefits\ program\ for\ employees|zouk\ ticket\ benefit\ plan\ for\ staff|zouk\ ticket\ benefits\ plan\ for\ staff|zouk\ ticket\ benefit\ program\ for\ staff|zouk\ ticket\ benefit\ plan\ for\ employees|zouk\ ticket\ benefits\ program\ for\ staff|zouk\ ticket\ benefits\ plan\ for\ employees|zouk\ ticket\ benefit\ for\ our\ staff|zouk\ ticket\ benefits\ for\ our\ staff|zouk\ ticket\ benefit\ for\ our\ team|zouk\ ticket\ benefits\ for\ our\ team|zouk\ ticket\ benefit\ for\ our\ employees|employee\ zouk\ ticket\ benefit\ program|employee\ zouk\ ticket\ benefit\ plan|employees\ zouk\ ticket\ benefit\ program|staff\ zouk\ ticket\ benefit\ program|monthly\ zouk\ ticket\ benefit|monthly\ zouk\ ticket\ benefits|monthly\ zouk\ ticket\ benefit\ program|monthly\ zouk\ ticket\ benefits\ program|monthly\ zouk\ ticket\ benefit\ plan|monthly\ zouk\ ticket\ benefits\ plan|free\ zouk\ ticket\ benefit\ plan|free\ zouk\ ticket\ benefits\ plan|zouk\ ticket\ benefit\ plan\ provided|zouk\ ticket\ benefits\ plan\ provided|zouk\ ticket\ benefit\ package\ provided|our\ zouk\ ticket\ benefits|zouk\-ticket\ benefit\ for\ staff|zouk\-ticket\ benefits\ for\ staff|zouk\-ticket\ benefit\ for\ employees|zouk\-ticket\ benefit\ for\ team|zouk\-ticket\ benefit\ for\ all\ employees|zouk\-ticket\ benefit\ for\ all\ staff|zouk\ ticket\ benefit\ for\ contractors|zouk\ ticket\ benefits\ for\ contractors|zouk\ ticket\ benefit\ scheme|zouk\ ticket\ benefits\ scheme|a\ zouk\-ticket\-benefit|a\ zouk\-ticket\ benefit|a\ zouk\ ticket\-benefit|the\ zouk\-ticket\-benefit|the\ zouk\-ticket\ benefits|the\ zouk\ ticket\-benefits|the\ zouk\-ticket\-benefits|zouk\-ticket\ benefits\ programs|zouk\-ticket\-benefits\ programs|zouk\ ticket\-benefits\ programs|annual\ zouk\ ticket\ benefit|annual\ zouk\ ticket\ benefits|annual\ zouk\ ticket\ benefit\ program|annual\ zouk\ ticket\ benefit\ plan|zouk\ ticket\ benefit\ for\ interns|zouk\ ticket\ benefits\ for\ interns|zouk\ ticket\ benefit\ program\ for\ interns|generous\ zouk\ ticket\ benefit|generous\ zouk\ ticket\ benefits|zouk\ ticket\ benefit\ for\ you|zouk\ ticket\ benefits\ for\ you|with\ a\ zouk\ ticket\ benefit|with\ a\ zouk\ ticket\ benefits|zouk\ ticket\ benefit\ program\ for\ team|zouk\ ticket\ benefits\ program\ for\ team|zouk\ ticket\ benefit\ plan\ for\ team|zouk\ ticket\ benefits\ plan\ for\ team|zouk\ ticket\ benefit\ program\ for\ the\ team|zouk\ ticket\ benefit\ plan\ for\ the\ team|zouk\ ticket\ benefit\ program\ for\ our\ team|zouk\ ticket\ benefit\ plan\ for\ our\ team|zouk\ ticket\ benefit\ package\ for\ team|zouk\ ticket\ benefits\ package\ for\ team|zouk\ ticket\ benefit\ programs\ for\ team|zouk\ ticket\ benefit\ plans\ for\ team|zouk\ ticket\ benefit\ for\ new\ hires|zouk\ ticket\ benefits\ for\ new\ hires|zouk\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ zouk\ ticket\ benefit|quarterly\ zouk\ ticket\ benefits|quarterly\ zouk\ ticket\ benefit\ program|quarterly\ zouk\ ticket\ benefit\ plan|zouk\ tickets\ benefit|zouk\ tickets\ benefits|zouk\ ticket\ benefit\ monthly|zouk\ ticket\ benefits\ monthly|wellness\ zouk\ ticket\ benefit|zouk\ ticket\ benefit\.\.\.|zouk\ ticket\ benefit\ program\ for\ all\ employees|zouk\ ticket\ benefit\ plan\ for\ all\ staff|zouk\ ticket\ benefit\ package\ for\ employees|zouk\ ticket\ benefit\ program\ for\ contractors|zouk\ ticket\ benefit\ scheme\ for\ employees|zouk\ ticket\ benefit\ available\ for\ employees|zouk\ ticket\ benefit\ included\ for\ staff|zouk\ ticket\ benefit\ stipend|zouk\ ticket\ benefit\ of\ \$100|zouk\ ticket\ benefits\ program\ for\ all\ employees|zouk\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ zouk\ ticket\ benefit|free\ monthly\ zouk\ ticket\ benefits|monthly\ free\ zouk\ ticket\ benefit|free\ weekly\ zouk\ ticket\ benefit|free\ annual\ zouk\ ticket\ benefit|free\ quarterly\ zouk\ ticket\ benefit|weekly\ zouk\ ticket\ benefit|weekly\ zouk\ ticket\ benefits|daily\ zouk\ ticket\ benefit|daily\ zouk\ ticket\ benefits|generous\ zouk\ ticket\ benefit\ program|generous\ zouk\ ticket\ benefits\ program|generous\ zouk\ ticket\ benefit\ plan|generous\ zouk\ ticket\ benefit\ package|monthly\ zouk\ ticket\ benefit\ package|monthly\ zouk\ ticket\ benefits\ package|annual\ zouk\ ticket\ benefit\ package|quarterly\ zouk\ ticket\ benefit\ package|weekly\ zouk\ ticket\ benefit\ package|monthly\ zouk\ ticket\ stipend\ benefit|zouk\ ticket\ benefit\ entitlement|zouk\ ticket\ benefits\ entitlement|zouk\ ticket\ benefit\ offer|zouk\ ticket\ benefits\ offer|zouk\ ticket\ benefit\ perk|zouk\ ticket\ benefits\ perk|zouk\ ticket\ benefit\ available\ for\ staff|zouk\ ticket\ benefit\ \(included\)|zouk\ ticket\ benefits\ \(included\)|free\ zouk\ ticket\ benefit\ for\ staff|free\ zouk\ ticket\ benefits\ for\ staff|free\ zouk\ ticket\ benefit\ for\ employees|free\ zouk\ ticket\ benefits\ for\ employees|free\ zouk\ ticket\ benefit\ for\ team|free\ zouk\ ticket\ benefit\ for\ all\ staff|free\ zouk\ ticket\ benefit\ for\ our\ staff|free\ zouk\ ticket\ benefit\ for\ our\ team|our\ zouk\ ticket\ benefit\ program|our\ zouk\ ticket\ benefits\ program|our\ zouk\ ticket\ benefit\ plan|our\ zouk\ ticket\ benefits\ plan|our\ zouk\ ticket\ benefit\ package|our\ zouk\ ticket\ benefits\ package|your\ zouk\ ticket\ benefit\ program|your\ zouk\ ticket\ benefit\ plan|zouk\ ticket\ benefit\ for\ remote\ staff|zouk\ ticket\ benefits\ for\ remote\ staff|zouk\ ticket\ benefit\ for\ remote\ employees|zouk\ ticket\ benefits\ for\ remote\ employees|zouk\ ticket\ benefit\ for\ remote\ team|zouk\ ticket\ benefit\ for\ remote\ workers|zouk\ ticket\ benefit\ for\ remote\ team\ members|remote\ zouk\ ticket\ benefit|remote\ zouk\ ticket\ benefits|remote\ zouk\ ticket\ benefit\ program|zouk\ ticket\ benefit\ for\ hybrid\ staff|zouk\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ zouk\ ticket\ benefit|zouk\ ticket\ benefit\ for\ on\-site\ staff|staff\ zouk\ ticket\ benefit|staff\ zouk\ ticket\ benefits|zouk\ ticket\ benefit\ schemes|zouk\ ticket\ benefits\ schemes|zouk\ ticket\ benefit\ of\ \$50|zouk\ ticket\ benefits\ of\ \$50|zouk\ ticket\ benefit\ of\ \$25|zouk\ ticket\ benefit\ of\ \$200|monthly\ free\ zouk\ ticket\ benefits|free\ monthly\ zouk\ ticket\ benefit\ program|with\ zouk\ ticket\ benefits|with\ the\ zouk\ ticket\ benefit|with\ the\ zouk\ ticket\ benefits|our\ zouk\ ticket\ benefit\ for\ staff|our\ zouk\ ticket\ benefits\ for\ staff|our\ zouk\ ticket\ benefit\ for\ employees|our\ zouk\ ticket\ benefit\ for\ team|your\ zouk\ ticket\ benefit\ for\ staff|zouk\ ticket\ benefits\ provided|zouk\ ticket\ benefit\ provided\ for\ staff|weekly\ zouk\ ticket\ benefit\ program|weekly\ zouk\ ticket\ benefits\ program|weekly\ zouk\ ticket\ benefit\ plan|daily\ zouk\ ticket\ benefit\ program|zouk\ ticket\ benefit\ for\ part\-timers|zouk\ ticket\ benefits\ for\ part\-timers|zouk\ ticket\ benefit\ for\ part\-time\ staff|zouk\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ zouk\ ticket\ benefit|complimentary\ zouk\ ticket\ benefits|zouk\ ticket\ benefit\ for\ vendors|zouk\ ticket\ benefits\ for\ vendors|zouk\ ticket\ benefit\ onsite|zouk\ ticket\ benefits\ onsite|zouk\ ticket\ benefit\ on\-site|zouk\ ticket\ benefit\ for\ seasonal\ staff|zouk\ ticket\ benefits\ for\ seasonal\ staff|zouk\ ticket\ benefit\ for\ temporary\ staff|zouk\ ticket\ benefits\ for\ temporary\ staff|zouk\ ticket\ benefit\ for\ contract\ staff|zouk\ ticket\ benefits\ for\ contract\ staff|zouk\ ticket\ benefits\ for\ on\-site\ staff|zouk\ ticket\ benefits\ for\ on\-site\ employees|zouk\ ticket\ benefits\ for\ hybrid\ staff|zouk\ ticket\ benefits\ for\ hybrid\ employees|zouk\ ticket\ benefit\ for\ hybrid\ team|zouk\ ticket\ benefits\ for\ hybrid\ team|zouk\ ticket\ benefits\ for\ remote\ workers|zouk\ ticket\ benefit\ for\ on\-site\ team|zouk\ ticket\ benefits\ for\ on\-site\ team|zouk\ ticket\ benefit\ for\ on\-site\ workers|zouk\ ticket\ benefits\ for\ on\-site\ workers|zouk\ ticket\ benefit\ included\ for\ everyone|zouk\ ticket\ benefits\ included\ for\ everyone|zouk\ ticket\ benefit\ \(free\)|zouk\ ticket\ benefits\ \(free\)|zouk\ ticket\ benefit\ for\ seasonal\ employees|zouk\ ticket\ benefit\ for\ temporary\ employees|seasonal\ zouk\ ticket\ benefit|temporary\ zouk\ ticket\ benefit|zouk\ ticket\ benefit\ for\ seasonal\ workers|zouk\ ticket\ benefits\ for\ seasonal\ workers|zouk\ ticket\ benefit\ for\ contract\ workers|zouk\ ticket\ benefits\ for\ contract\ workers|zouk\ ticket\ benefit\ for\ hybrid\ workers|zouk\ ticket\ benefits\ for\ hybrid\ workers|zouk\ ticket\ benefit\ options|zouk\ ticket\ benefits\ options|zouk\ ticket\ benefit\ option|zouk\ ticket\ benefit\ for\ volunteers|zouk\ ticket\ benefits\ for\ volunteers|zouk\ ticket\ benefits\?|zouk\ ticket\ benefits:|zouk\ ticket\ benefits\.|zouk\ ticket\ benefits!|zouk\ ticket\ benefits\)|zouk\ ticket\ benefit\ included\ for\ all|employees\ zouk\ ticket\ benefit|employees\ zouk\ ticket\ benefits|a\ zouk\ ticket\ benefit\ for\ employees|a\ zouk\ ticket\ benefit\ for\ staff|the\ zouk\ ticket\ benefit\ for\ employees|the\ zouk\ ticket\ benefit\ for\ staff|zouk\ ticket\ benefit\ for\ the\ whole\ team|zouk\ ticket\ benefits\ for\ the\ whole\ team|zouk\ ticket\ benefit\ for\ everybody|zouk\ ticket\ benefits\ for\ everybody|paid\ zouk\ ticket\ benefit|paid\ zouk\ ticket\ benefits|zouk\ ticket\ benefit\ reimbursement|zouk\ ticket\ benefits\ reimbursement|zouk\ ticket\ benefit\ for\ new\ staff|zouk\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ zouk\ ticket\ benefit|includes\ generous\ zouk\ ticket\ benefit|zouk\ ticket\ benefit\ for\ new\ employees|zouk\ ticket\ benefits\ for\ new\ employees|zouk\ ticket\ benefit\ for\ all|zouk\ ticket\ benefits\ for\ all|zouk\ ticket\ benefit\ for\ the\ staff|zouk\ ticket\ benefits\ for\ the\ staff|zouk\ ticket\ benefit\ for\ the\ employees|zouk\ ticket\ benefits\ for\ the\ employees|zouk\ ticket\ benefit\ for\ people|zouk\ ticket\ benefits\ for\ people|zouk\ ticket\ benefit\ for\ the\ office|zouk\ ticket\ benefits\ for\ the\ office|offers\ zouk\ ticket\ benefit|offers\ zouk\ ticket\ benefits|zouk\ ticket\ benefit\ at\ no\ cost|zouk\ ticket\ benefits\ at\ no\ cost|zouk\ ticket\ benefit\ annually|zouk\ ticket\ benefits\ annually|zouk\ ticket\ benefit\ yearly|zouk\ ticket\ benefits\ yearly|zouk\ ticket\ benefit\ for\ staff\ members|zouk\ ticket\ benefits\ for\ staff\ members|zouk\ ticket\ benefit\ of\ \$75|zouk\ ticket\ benefit\ of\ \$150|zouk\ ticket\ benefit\ of\ \$1000|yearly\ zouk\ ticket\ benefit|yearly\ zouk\ ticket\ benefits|we\ offer\ a\ zouk\ ticket\ benefit|we\ offer\ zouk\ ticket\ benefit|zouk\ ticket\ benefit\ applies|zouk\ ticket\ benefits\ apply|zouk\ ticket\ benefit\ eligibility|zouk\ ticket\ benefits\ eligibility|zouk\ ticket\ benefit\ for\ freelancers|zouk\ ticket\ benefits\ for\ freelancers|zouk\ ticket\ benefit\ for\ gig\ workers|zouk\ ticket\ benefit\ for\ shift\ workers|zouk\ ticket\ benefit\ for\ night\ staff|zouk\ ticket\ benefit\ for\ weekend\ staff|zouk\ ticket\ benefit\ for\ hourly\ staff|zouk\ ticket\ benefit\ for\ managers|zouk\ ticket\ benefit\ for\ directors|zouk\ ticket\ benefit\ for\ drivers|zouk\ ticket\ benefit\ for\ nurses|zouk\ ticket\ benefit\ for\ trainees|zouk\ ticket\ benefit\ for\ part\-time\ workers|zouk\ ticket\ benefits\ for\ part\-time\ workers|zouk\ ticket\ benefit\ for\ full\-time\ workers|zouk\ ticket\ benefits\ for\ full\-time\ workers|zouk\ ticket\ benefit\ for\ our\ contractors|zouk\ ticket\ benefits\ for\ our\ contractors|zouk\ ticket\ benefit\ of\ \$250|zouk\ ticket\ benefit\ of\ \$300|zouk\ ticket\ benefit\ worth\ \$100|zouk\ ticket\ benefit\ worth\ \$500|zouk\ ticket\ benefit\ up\ to\ \$100|zouk\ ticket\ benefits\ up\ to\ \$100|zouk\ ticket\ benefit\ \(monthly\)|zouk\ ticket\ benefits\ \(monthly\)|zouk\ ticket\ benefit\ \(remote\)|zouk\ ticket\ benefit\ \(for\ employees\)|zouk\ ticket\ benefit\ subsidy|zouk\ ticket\ benefit\ discount|zouk\ ticket\ benefit\ voucher|subsidized\ zouk\ ticket\ benefit|subsidized\ zouk\ ticket\ benefits|company\ zouk\ ticket\ benefit|company\ zouk\ ticket\ benefits|zouk\ ticket\ benefit\ –\ program|zouk\ ticket\ benefit\ –\ included|zouk\ ticket\ benefit!!|zouk\ ticket\ benefits!!|zouk\ ticket\ benefit!\?|zouk\ ticket\ benefit\ for\ students|zouk\ ticket\ benefits\ for\ students|zouk\ ticket\ benefit\ for\ learners|zouk\ ticket\ benefits\ for\ learners|zouk\ ticket\ benefit\ for\ pupils|zouk\ ticket\ benefit\ for\ teachers|zouk\ ticket\ benefit\ for\ parents|zouk\ ticket\ benefit\ for\ graduates|zouk\ ticket\ benefit\ for\ alumni|zouk\ ticket\ benefit\ for\ a\ student|student\ zouk\ ticket\ benefit|student\ zouk\ ticket\ benefits|zouk\ ticket\ benefit\ credit|zouk\ ticket\ benefits\ credit|zouk\ ticket\ benefit\ credits|zouk\ ticket\ benefit\ worth\ \$250|zouk\ ticket\ benefits\ worth\ \$250|zouk\ ticket\ benefit\ worth\ \$50|zouk\ ticket\ benefit\ worth\ \$200|zouk\ ticket\ benefit\ worth\ \$75|zouk\ ticket\ benefit\ worth\ \$150|zouk\ ticket\ benefit\ of\ \$500|zouk\ ticket\ benefits\ of\ \$500|zouk\ ticket\ benefit\ up\ to\ \$250|zouk\ ticket\ benefits\ up\ to\ \$250|zouk\ ticket\ benefit\ allowance|zouk\ ticket\ benefits\ allowance|zouk\ ticket\ benefit\ cashback|zouk\ ticket\ benefit\ rebate|zouk\ ticket\ benefit\ refund|zouk\ ticket\ benefit\-programs|zouk\ ticket\ benefits\-programs|zouk\ ticket\ benefit\-plans|zouk\ ticket\ benefit\-packages|zouk\ ticket\ benefit–program|zouk\ ticket\ benefit–programs|zouk\ ticket\ benefit–plan|zouk\ ticket\ benefit–plans|zouk\ ticket\ benefit–package|zouk\ ticket\ benefit–packages|zouk\ ticket\ benefits–program|zouk\ ticket\ benefits–programs|zouk\ ticket\ benefit—program|zouk\ ticket\ benefit—programs|zouk\ ticket\ benefit—plan|zouk\ ticket\ benefit—package|zouk\ ticket\ benefit\ \(staff\)|zouk\ ticket\ benefits\ \(staff\)|zouk\ ticket\ benefit\ \(employees\)|zouk\ ticket\ benefit\ \(team\)|zouk\ ticket\ benefit\ \(all\ staff\)|zouk\ ticket\ benefit\ \(everyone\)|zouk\ ticket\ benefit\ \(for\ staff\)|no\ zouk\ ticket\ benefit|no\ zouk\ ticket\ benefits|zouk\ ticket\ benefit\ policy|zouk\ ticket\ benefits\ policy|zouk\ ticket\ benefit\ policies|zouk\ ticket\ benefits–plan|zouk\ ticket\ benefits–plans|zouk\ ticket\ benefits–package|zouk\ ticket\ benefits–packages|zouk\ ticket\ benefits—program|zouk\ ticket\ benefits—programs|zouk\ ticket\ benefits—plan|zouk\ ticket\ benefits—plans|zouk\ ticket\ benefits—package|zouk\ ticket\ benefits—packages|zouk\ ticket\ benefit—plans|zouk\ ticket\ benefit—packages|zouk\ ticket\ benefit\-perk|zouk\ ticket\ benefit\-perks|zouk\ ticket\ benefits\-perk|zouk\ ticket\ benefit\-scheme|zouk\ ticket\ benefit\-schemes|zouk\ ticket\ benefit\-option|zouk\ ticket\ benefit\-options|zouk\ ticket\ benefit\-policy|zouk\ ticket\ benefit\-policies|zouk\ ticket\ benefit\-entitlement|zouk\ ticket\ benefit\-reimbursement|zouk\ ticket\ benefit\-stipend|zouk\ ticket\ benefit\-allowance|a\ zouk\ ticket\ benefit\ plan|a\ zouk\ ticket\ benefit\ plans|a\ zouk\ ticket\ benefit\ package|a\ zouk\ ticket\ benefit\ packages|a\ zouk\ ticket\ benefits\ plan|a\ zouk\ ticket\ benefits\ package|a\ zouk\ ticket\ benefit\ perk|a\ zouk\ ticket\ benefit\ scheme|a\ zouk\ ticket\ benefit\ policy|the\ zouk\ ticket\ benefit\ plan|the\ zouk\ ticket\ benefit\ package|the\ zouk\ ticket\ benefits\ plan|the\ zouk\ ticket\ benefits\ package|the\ zouk\ ticket\ benefit\ perk|the\ zouk\ ticket\ benefit\ scheme|zouk\ ticket\ benefit\ today|zouk\ ticket\ benefits\ today|zouk\ ticket\ benefit\ now|zouk\ ticket\ benefits\ now|zouk\ ticket\ benefit\ plan\ today|zouk\ ticket\ benefit\ program\ today|zouk\ ticket\ benefit\ of\ \$400|zouk\ ticket\ benefits\ of\ \$400|zouk\ ticket\ benefit\ worth\ \$400|zouk\ ticket\ benefits\ worth\ \$400|zouk\ ticket\ benefit\ up\ to\ \$400|zouk\ ticket\ benefits\ up\ to\ \$400|zouk\ ticket\ benefit\ of\ \$600|zouk\ ticket\ benefits\ of\ \$600|zouk\ ticket\ benefit\ worth\ \$600|zouk\ ticket\ benefits\ worth\ \$600|zouk\ ticket\ benefit\ up\ to\ \$600|zouk\ ticket\ benefits\ up\ to\ \$600|zouk\ ticket\ benefit\ of\ \$800|zouk\ ticket\ benefits\ of\ \$800|zouk\ ticket\ benefit\ worth\ \$800|zouk\ ticket\ benefits\ worth\ \$800|zouk\ ticket\ benefit\ up\ to\ \$800|zouk\ ticket\ benefits\ up\ to\ \$800|zouk\ ticket\ benefit\ for\ dads|zouk\ ticket\ benefits\ for\ dads|zouk\ ticket\ benefit\ for\ fathers|zouk\ ticket\ benefits\ for\ fathers|zouk\ ticket\ benefits\ for\ parents|zouk\ ticket\ benefit\ for\ crew|zouk\ ticket\ benefits\ for\ crew|zouk\ ticket\ benefit\ for\ aides|zouk\ ticket\ benefits\ for\ aides|zouk\ ticket\ benefit\ for\ temps|zouk\ ticket\ benefits\ for\ temps|zouk\ ticket\ benefit\ for\ helpers|zouk\ ticket\ benefits\ for\ helpers|zouk\ ticket\ benefit\ for\ apprentices|zouk\ ticket\ benefits\ for\ apprentices|zouk\ ticket\ benefit\ for\ applicants|zouk\ ticket\ benefits\ for\ applicants|zouk\ ticket\ benefit\ for\ candidates|zouk\ ticket\ benefits\ for\ candidates|zouk\ ticket\ benefit\ for\ executives|zouk\ ticket\ benefits\ for\ executives|zouk\ ticket\ benefit\ bonus|zouk\ ticket\ benefits\ bonus|zouk\ ticket\ benefit\ grant|zouk\ ticket\ benefits\ grant|zouk\ ticket\ benefit\ points|zouk\ ticket\ benefits\ points|zouk\ ticket\ benefit\ reward|zouk\ ticket\ benefits\ reward|zouk\ ticket\ benefit\ coverage|zouk\ ticket\ benefits\ coverage|zouk\ ticket\ benefit\ fund|zouk\ ticket\ benefits\ fund|zouk\ ticket\ benefit\ support|zouk\ ticket\ benefits\ support|additional\ zouk\ ticket\ benefit|additional\ zouk\ ticket\ benefits|extra\ zouk\ ticket\ benefit|extra\ zouk\ ticket\ benefits|zouk\ ticket\ benefit\ \$400|zouk\ ticket\ benefits\ \$400|zouk\ ticket\ benefit\ \$600|zouk\ ticket\ benefits\ \$600|zouk\ ticket\ benefit\ \$800|zouk\ ticket\ benefits\ \$800|zouk\ ticket\ benefit\ \$900|zouk\ ticket\ benefits\ \$900|zouk\ ticket\ benefit\ of\ \$900|zouk\ ticket\ benefits\ of\ \$900|zouk\ ticket\ benefit\ worth\ \$900|zouk\ ticket\ benefits\ worth\ \$900|zouk\ ticket\ benefit\ up\ to\ \$900|zouk\ ticket\ benefits\ up\ to\ \$900|zouk\ ticket\ benefit\ for\ moms|zouk\ ticket\ benefits\ for\ moms|zouk\ ticket\ benefit\ for\ mothers|zouk\ ticket\ benefits\ for\ mothers|zouk\ ticket\ benefit\ for\ kids|zouk\ ticket\ benefits\ for\ kids|zouk\ ticket\ benefit\ for\ children|zouk\ ticket\ benefits\ for\ children|zouk\ ticket\ benefit\ for\ seniors|zouk\ ticket\ benefits\ for\ seniors|zouk\ ticket\ benefit\ for\ retirees|zouk\ ticket\ benefits\ for\ retirees|zouk\ ticket\ benefit\ for\ veterans|zouk\ ticket\ benefits\ for\ veterans|zouk\ ticket\ benefit\ for\ spouses|zouk\ ticket\ benefits\ for\ spouses|zouk\ ticket\ benefit\ for\ partners|zouk\ ticket\ benefits\ for\ partners|zouk\ ticket\ benefit\ for\ families|zouk\ ticket\ benefits\ for\ families|zouk\ ticket\ benefit\ for\ dependents|zouk\ ticket\ benefits\ for\ dependents|zouk\ ticket\ benefit\ card|zouk\ ticket\ benefits\ card|zouk\ ticket\ benefit\ pass|zouk\ ticket\ benefits\ pass|zouk\ ticket\ benefit\ access|zouk\ ticket\ benefits\ access|zouk\ ticket\ benefit\ entry|zouk\ ticket\ benefits\ entry|zouk\ ticket\ benefit\ \$1000|zouk\ ticket\ benefits\ \$1000|zouk\ ticket\ benefit\ worth\ \$1000|zouk\ ticket\ benefits\ worth\ \$1000|zouk\ ticket\ benefit\ up\ to\ \$1000|zouk\ ticket\ benefits\ up\ to\ \$1000|zouk\ ticket\ benefit\ \$125|zouk\ ticket\ benefits\ \$125|zouk\ ticket\ benefit\ \$175|zouk\ ticket\ benefits\ \$175|zouk\ ticket\ benefit\ for\ grandparents|zouk\ ticket\ benefits\ for\ grandparents|zouk\ ticket\ benefit\ for\ toddlers|zouk\ ticket\ benefits\ for\ toddlers|zouk\ ticket\ benefit\ for\ infants|zouk\ ticket\ benefits\ for\ infants|zouk\ ticket\ benefit\ for\ babies|zouk\ ticket\ benefits\ for\ babies|zouk\ ticket\ benefit\ for\ teens|zouk\ ticket\ benefits\ for\ teens|zouk\ ticket\ benefit\ for\ teenagers|zouk\ ticket\ benefits\ for\ teenagers|zouk\ ticket\ benefit\ for\ adults|zouk\ ticket\ benefits\ for\ adults|zouk\ ticket\ benefit\ for\ women|zouk\ ticket\ benefits\ for\ women|zouk\ ticket\ benefit\ for\ men|zouk\ ticket\ benefits\ for\ men|zouk\ ticket\ benefit\ for\ girls|zouk\ ticket\ benefits\ for\ girls|zouk\ ticket\ benefit\ for\ boys|zouk\ ticket\ benefits\ for\ boys|zouk\ ticket\ benefit\ ticket|zouk\ ticket\ benefits\ ticket|zouk\ ticket\ benefits\ voucher|zouk\ ticket\ benefit\ membership|zouk\ ticket\ benefits\ membership|zouk\ ticket\ benefit\ subscription|zouk\ ticket\ benefits\ subscription|zouk\ ticket\ benefit\ \$1500|zouk\ ticket\ benefits\ \$1500|zouk\ ticket\ benefit\ worth\ \$1500|zouk\ ticket\ benefits\ worth\ \$1500|zouk\ ticket\ benefit\ up\ to\ \$1500|zouk\ ticket\ benefits\ up\ to\ \$1500|zouk\ ticket\ benefit\ \$225|zouk\ ticket\ benefits\ \$225|zouk\ ticket\ benefit\ \$275|zouk\ ticket\ benefits\ \$275|zouk\ ticket\ benefit\ is\ included|zouk\ ticket\ benefits\ are\ included|zouk\ ticket\ benefit\ is\ provided|zouk\ ticket\ benefits\ are\ provided|zouk\ ticket\ benefit\ \-\ included|zouk\ ticket\ benefits\ \-\ included|zouk\ ticket\ benefit\ \-\ provided|zouk\ ticket\ benefits\ \-\ provided|a\ monthly\ zouk\ ticket\ benefit|a\ monthly\ zouk\ ticket\ benefits|the\ monthly\ zouk\ ticket\ benefit|zouk\ ticket\ benefit\ per\ month|zouk\ ticket\ benefits\ per\ month|zouk\ ticket\ benefit\ per\ year|zouk\ ticket\ benefits\ per\ year|zouk\ ticket\ benefit\ \(worth\ \$100\)|zouk\ ticket\ benefits\ \(worth\ \$100\)|zouk\ ticket\ benefit\ \&\ more|zouk\ ticket\ benefits\ \&\ more|zouk\ ticket\ benefit\ from\ day\ one|zouk\ ticket\ benefits\ from\ day\ one|zouk\ ticket\ benefit\ for\ every\ employee|zouk\ ticket\ benefits\ for\ every\ employee|zouk\ ticket\ benefit\ for\ each\ employee|zouk\ ticket\ benefits\ for\ each\ employee|zouk\ ticket\ benefit\ for\ every\ worker|zouk\ ticket\ benefits\ for\ every\ worker|zouk\ ticket\ benefit\ for\ each\ worker|zouk\ ticket\ benefits\ for\ each\ worker|zouk\ ticket\ benefit\ for\ employee|zouk\ ticket\ benefits\ for\ employee|zouk\ ticket\ benefit\ for\ worker|zouk\ ticket\ benefits\ for\ worker|zouk\ ticket\ benefit\ for\ all\ the\ staff|zouk\ ticket\ benefits\ for\ all\ the\ staff|zouk\ ticket\ benefit\ for\ all\ the\ employees|zouk\ ticket\ benefits\ for\ all\ the\ employees|zouk\ ticket\ benefit\ perks|zouk\ ticket\ benefits\ perks|zouk\ ticket\ benefit\ weekly|zouk\ ticket\ benefits\ weekly|zouk\ ticket\ benefit\ \$700|zouk\ ticket\ benefits\ \$700|zouk\ ticket\ benefit\ \$500|zouk\ ticket\ benefits\ \$500|zouk\ ticket\ benefit\ worth\ \$950|zouk\ ticket\ benefits\ worth\ \$950|zouk\ ticket\ benefit\ worth\ \$700|zouk\ ticket\ benefits\ worth\ \$700|zouk\ ticket\ benefit\ up\ to\ \$700|zouk\ ticket\ benefits\ up\ to\ \$700|zouk\ ticket\ benefit\ for\ sons|zouk\ ticket\ benefits\ for\ sons|zouk\ ticket\ benefit\ for\ daughters|zouk\ ticket\ benefits\ for\ daughters|zouk\ ticket\ benefit\ for\ siblings|zouk\ ticket\ benefits\ for\ siblings|zouk\ ticket\ benefit\ for\ brothers|zouk\ ticket\ benefits\ for\ brothers|zouk\ ticket\ benefit\ for\ sisters|zouk\ ticket\ benefits\ for\ sisters|zouk\ ticket\ benefit\ for\ husbands|zouk\ ticket\ benefits\ for\ husbands|zouk\ ticket\ benefit\ for\ wives|zouk\ ticket\ benefits\ for\ wives|zouk\ ticket\ benefit\ for\ grandchildren|zouk\ ticket\ benefits\ for\ grandchildren|zouk\ ticket\ benefit\ for\ nieces|zouk\ ticket\ benefits\ for\ nieces|zouk\ ticket\ benefit\ for\ nephews|zouk\ ticket\ benefits\ for\ nephews|zouk\ ticket\ benefit\ for\ uncles|zouk\ ticket\ benefits\ for\ uncles|zouk\ ticket\ benefit\ for\ aunts|zouk\ ticket\ benefits\ for\ aunts|zouk\ ticket\ benefit\ for\ cousins|zouk\ ticket\ benefits\ for\ cousins|zouk\ ticket\ benefit\ wallet|zouk\ ticket\ benefits\ wallet|zouk\ ticket\ benefit\ gift|zouk\ ticket\ benefits\ gift|zouk\ ticket\ benefit\ coupon|zouk\ ticket\ benefits\ coupon|zouk\ ticket\ benefit\ deal|zouk\ ticket\ benefits\ deal|zouk\ ticket\ benefit\ credit\ card|zouk\ ticket\ benefits\ credit\ card|zouk\ ticket\ benefit\ gift\ card|zouk\ ticket\ benefits\ gift\ card|zouk\ ticket\ benefit\ \$2000|zouk\ ticket\ benefits\ \$2000|zouk\ ticket\ benefit\ worth\ \$2000|zouk\ ticket\ benefits\ worth\ \$2000|zouk\ ticket\ benefit\ up\ to\ \$2000|zouk\ ticket\ benefits\ up\ to\ \$2000|zouk\ ticket\ benefit\ \$325|zouk\ ticket\ benefits\ \$325|zouk\ ticket\ benefit\ \$375|zouk\ ticket\ benefits\ \$375|zouk\ ticket\ benefit…|zouk\ ticket\ benefits…|zouk\ ticket\ benefit\ …|zouk\ ticket\ benefits\ …|zouk\ ticket\ benefit\-|zouk\ ticket\ benefits\-|zouk\ ticket\ benefit\ \-|zouk\ ticket\ benefits\ \-|zouk\ ticket\ benefit–|zouk\ ticket\ benefits–|zouk\ ticket\ benefit—|zouk\ ticket\ benefits—|zouk\ ticket\ benefit\ wallet\ for\ employees|zouk\ ticket\ benefits\ wallet\ for\ employees|zouk\ ticket\ benefit\ wallet\ for\ staff|zouk\ ticket\ benefits\ wallet\ for\ staff|zouk\ ticket\ benefit\ for\ in\-laws|zouk\ ticket\ benefits\ for\ in\-laws|zouk\ ticket\ benefit\ for\ stepchildren|zouk\ ticket\ benefits\ for\ stepchildren|zouk\ ticket\ benefit\ for\ stepkids|zouk\ ticket\ benefits\ for\ stepkids|zouk\ ticket\ benefit\ for\ foster\ children|zouk\ ticket\ benefits\ for\ foster\ children|zouk\ ticket\ benefit\ for\ adopted\ children|zouk\ ticket\ benefits\ for\ adopted\ children|zouk\ ticket\ benefit\ for\ godchildren|zouk\ ticket\ benefits\ for\ godchildren|zouk\ ticket\ benefit\ for\ grandsons|zouk\ ticket\ benefits\ for\ grandsons|zouk\ ticket\ benefit\ for\ granddaughters|zouk\ ticket\ benefits\ for\ granddaughters|zouk\ ticket\ benefit\ for\ great\-grandchildren|zouk\ ticket\ benefits\ for\ great\-grandchildren|zouk\ ticket\ benefit\ for\ parents\-in\-law|zouk\ ticket\ benefits\ for\ parents\-in\-law|zouk\ ticket\ benefit\ for\ mothers\-in\-law|zouk\ ticket\ benefits\ for\ mothers\-in\-law|zouk\ ticket\ benefit\ for\ fathers\-in\-law|zouk\ ticket\ benefits\ for\ fathers\-in\-law|zouk\ ticket\ benefit\ for\ sisters\-in\-law|zouk\ ticket\ benefits\ for\ sisters\-in\-law|zouk\ ticket\ benefit\ for\ brothers\-in\-law|zouk\ ticket\ benefits\ for\ brothers\-in\-law|zouk\ ticket\ benefit\ check|zouk\ ticket\ benefits\ check|zouk\ ticket\ benefit\ payout|zouk\ ticket\ benefits\ payout|zouk\ ticket\ benefit\ app|zouk\ ticket\ benefits\ app|zouk\ ticket\ benefit\ portal|zouk\ ticket\ benefits\ portal|zouk\ ticket\ benefit\ account|zouk\ ticket\ benefits\ account|zouk\ ticket\ benefit\ balance|zouk\ ticket\ benefits\ balance|zouk\ ticket\ benefit\ \$2500|zouk\ ticket\ benefits\ \$2500|zouk\ ticket\ benefit\ worth\ \$2500|zouk\ ticket\ benefits\ worth\ \$2500|zouk\ ticket\ benefit\ up\ to\ \$2500|zouk\ ticket\ benefits\ up\ to\ \$2500|zouk\ ticket\ benefit\ \$100|zouk\ ticket\ benefits\ \$100|zouk\ ticket\ benefit\ \$425|zouk\ ticket\ benefits\ \$425|zouk\ ticket\ benefit\ \$475|zouk\ ticket\ benefits\ \$475|zouk\ ticket\ benefit\ each\ month|zouk\ ticket\ benefits\ each\ month|zouk\ ticket\ benefit\ every\ month|zouk\ ticket\ benefits\ every\ month|zouk\ ticket\ benefit\ each\ year|zouk\ ticket\ benefits\ each\ year|zouk\ ticket\ benefit\ every\ year|zouk\ ticket\ benefits\ every\ year|zouk\ ticket\ benefit\ each\ week|zouk\ ticket\ benefits\ each\ week|zouk\ ticket\ benefit\ every\ week|zouk\ ticket\ benefits\ every\ week|zouk\ ticket\ benefit\ each\ day|zouk\ ticket\ benefits\ each\ day|zouk\ ticket\ benefit\ every\ day|zouk\ ticket\ benefits\ every\ day|zouk\ ticket\ benefit\ per\ week|zouk\ ticket\ benefits\ per\ week|zouk\ ticket\ benefit\ per\ day|zouk\ ticket\ benefits\ per\ day|zouk\ ticket\ benefit;|zouk\ ticket\ benefits;|zouk\ ticket\ benefit,|zouk\ ticket\ benefits,|zouk\ ticket\ benefit\ check\ for\ employees|zouk\ ticket\ benefits\ check\ for\ employees|zouk\ ticket\ benefit\ account\ for\ staff|zouk\ ticket\ benefits\ account\ for\ staff|free\ zouk\ ticket\ benefits\ for\ all\ staff|free\ zouk\ ticket\ benefit\ for\ all\ employees|free\ zouk\ ticket\ benefits\ for\ all\ employees|free\ zouk\ ticket\ benefits\ for\ team|free\ zouk\ ticket\ benefit\ for\ volunteers|free\ zouk\ ticket\ benefits\ for\ volunteers|free\ zouk\ ticket\ benefit\ for\ workers|free\ zouk\ ticket\ benefits\ for\ workers|free\ zouk\ ticket\ benefit\ for\ everyone|free\ zouk\ ticket\ benefits\ for\ everyone|free\ zouk\ ticket\ benefit\ for\ team\ members|free\ zouk\ ticket\ benefits\ for\ team\ members|free\ zouk\ ticket\ benefit\ for\ colleagues|free\ zouk\ ticket\ benefits\ for\ colleagues|includes\ zouk\ ticket\ benefit\ for\ staff|includes\ zouk\ ticket\ benefits\ for\ staff|includes\ zouk\ ticket\ benefit\ for\ employees|includes\ zouk\ ticket\ benefits\ for\ employees|includes\ zouk\ ticket\ benefit\ for\ all\ staff|includes\ zouk\ ticket\ benefits\ for\ all\ staff|includes\ zouk\ ticket\ benefit\ for\ all\ employees|includes\ zouk\ ticket\ benefits\ for\ all\ employees|includes\ zouk\ ticket\ benefit\ for\ team|includes\ zouk\ ticket\ benefits\ for\ team|includes\ zouk\ ticket\ benefit\ for\ volunteers|includes\ zouk\ ticket\ benefits\ for\ volunteers|includes\ zouk\ ticket\ benefit\ for\ workers|includes\ zouk\ ticket\ benefits\ for\ workers|includes\ zouk\ ticket\ benefit\ for\ everyone|includes\ zouk\ ticket\ benefits\ for\ everyone|includes\ zouk\ ticket\ benefit\ for\ team\ members|includes\ zouk\ ticket\ benefits\ for\ team\ members|includes\ zouk\ ticket\ benefit\ for\ colleagues|includes\ zouk\ ticket\ benefits\ for\ colleagues|with\ zouk\ ticket\ benefit\ for\ staff|with\ zouk\ ticket\ benefits\ for\ staff|with\ zouk\ ticket\ benefit\ for\ employees|with\ zouk\ ticket\ benefits\ for\ employees|with\ zouk\ ticket\ benefit\ for\ all\ staff|with\ zouk\ ticket\ benefits\ for\ all\ staff|with\ zouk\ ticket\ benefit\ for\ all\ employees|with\ zouk\ ticket\ benefits\ for\ all\ employees|with\ zouk\ ticket\ benefit\ for\ team|with\ zouk\ ticket\ benefits\ for\ team|with\ zouk\ ticket\ benefit\ for\ volunteers|with\ zouk\ ticket\ benefits\ for\ volunteers|with\ zouk\ ticket\ benefit\ for\ workers|with\ zouk\ ticket\ benefits\ for\ workers|with\ zouk\ ticket\ benefit\ for\ everyone|with\ zouk\ ticket\ benefits\ for\ everyone|with\ zouk\ ticket\ benefit\ for\ team\ members|with\ zouk\ ticket\ benefits\ for\ team\ members|with\ zouk\ ticket\ benefit\ for\ colleagues|with\ zouk\ ticket\ benefits\ for\ colleagues|our\ zouk\ ticket\ benefits\ for\ employees|our\ zouk\ ticket\ benefit\ for\ all\ staff|our\ zouk\ ticket\ benefits\ for\ all\ staff|our\ zouk\ ticket\ benefit\ for\ all\ employees|our\ zouk\ ticket\ benefits\ for\ all\ employees|our\ zouk\ ticket\ benefits\ for\ team|our\ zouk\ ticket\ benefit\ for\ volunteers|our\ zouk\ ticket\ benefits\ for\ volunteers|our\ zouk\ ticket\ benefit\ for\ workers|our\ zouk\ ticket\ benefits\ for\ workers|our\ zouk\ ticket\ benefit\ for\ everyone|our\ zouk\ ticket\ benefits\ for\ everyone|our\ zouk\ ticket\ benefit\ for\ team\ members|our\ zouk\ ticket\ benefits\ for\ team\ members|our\ zouk\ ticket\ benefit\ for\ colleagues|our\ zouk\ ticket\ benefits\ for\ colleagues|your\ zouk\ ticket\ benefits\ for\ staff|your\ zouk\ ticket\ benefit\ for\ employees|your\ zouk\ ticket\ benefits\ for\ employees|your\ zouk\ ticket\ benefit\ for\ all\ staff|your\ zouk\ ticket\ benefits\ for\ all\ staff|your\ zouk\ ticket\ benefit\ for\ all\ employees|your\ zouk\ ticket\ benefits\ for\ all\ employees|your\ zouk\ ticket\ benefit\ for\ team|your\ zouk\ ticket\ benefits\ for\ team|your\ zouk\ ticket\ benefit\ for\ volunteers|your\ zouk\ ticket\ benefits\ for\ volunteers|your\ zouk\ ticket\ benefit\ for\ workers|your\ zouk\ ticket\ benefits\ for\ workers|your\ zouk\ ticket\ benefit\ for\ everyone|your\ zouk\ ticket\ benefits\ for\ everyone|your\ zouk\ ticket\ benefit\ for\ team\ members|your\ zouk\ ticket\ benefits\ for\ team\ members|your\ zouk\ ticket\ benefit\ for\ colleagues|your\ zouk\ ticket\ benefits\ for\ colleagues|zouk\ ticket\ benefit\ for\ widows|zouk\ ticket\ benefits\ for\ widows|zouk\ ticket\ benefit\ for\ widowers|zouk\ ticket\ benefits\ for\ widowers|zouk\ ticket\ benefit\ for\ orphans|zouk\ ticket\ benefits\ for\ orphans|zouk\ ticket\ benefit\ for\ foster\ parents|zouk\ ticket\ benefits\ for\ foster\ parents|zouk\ ticket\ benefit\ for\ single\ parents|zouk\ ticket\ benefits\ for\ single\ parents|zouk\ ticket\ benefit\ for\ new\ parents|zouk\ ticket\ benefits\ for\ new\ parents|zouk\ ticket\ benefit\ for\ expecting\ mothers|zouk\ ticket\ benefits\ for\ expecting\ mothers|zouk\ ticket\ benefit\ for\ pregnant\ women|zouk\ ticket\ benefits\ for\ pregnant\ women|zouk\ ticket\ benefit\ helpline|zouk\ ticket\ benefits\ helpline|zouk\ ticket\ benefit\ hotline|zouk\ ticket\ benefits\ hotline|zouk\ ticket\ benefit\ center|zouk\ ticket\ benefits\ center|zouk\ ticket\ benefit\ centre|zouk\ ticket\ benefits\ centre|zouk\ ticket\ benefit\ office|zouk\ ticket\ benefits\ office|zouk\ ticket\ benefit\ desk|zouk\ ticket\ benefits\ desk|zouk\ ticket\ benefit\ line|zouk\ ticket\ benefits\ line|zouk\ ticket\ benefit\ \$3000|zouk\ ticket\ benefits\ \$3000|zouk\ ticket\ benefit\ worth\ \$3000|zouk\ ticket\ benefits\ worth\ \$3000|zouk\ ticket\ benefit\ up\ to\ \$3000|zouk\ ticket\ benefits\ up\ to\ \$3000|zouk\ ticket\ benefit\ \$525|zouk\ ticket\ benefits\ \$525|zouk\ ticket\ benefit\ \$575|zouk\ ticket\ benefits\ \$575|zouk\ ticket\ benefit\ twice\ a\ month|zouk\ ticket\ benefits\ twice\ a\ month|zouk\ ticket\ benefit\ twice\ a\ year|zouk\ ticket\ benefits\ twice\ a\ year|zouk\ ticket\ benefit\ once\ a\ month|zouk\ ticket\ benefits\ once\ a\ month|zouk\ ticket\ benefit\ once\ a\ year|zouk\ ticket\ benefits\ once\ a\ year|zouk\ ticket\ benefit\.\.|zouk\ ticket\ benefits\.\.|free\ zouk\-ticket\ benefit|free\ zouk\-ticket\ benefits|includes\ zouk\-ticket\ benefit|includes\ zouk\-ticket\ benefits|with\ zouk\-ticket\ benefit|with\ zouk\-ticket\ benefits|our\ zouk\-ticket\ benefit|our\ zouk\-ticket\ benefits|your\ zouk\-ticket\ benefit|your\ zouk\-ticket\ benefits|a\ zouk\-ticket\ benefits|the\ zouk\-ticket\ benefit|monthly\ zouk\-ticket\ benefit|monthly\ zouk\-ticket\ benefits|annual\ zouk\-ticket\ benefit|annual\ zouk\-ticket\ benefits|generous\ zouk\-ticket\ benefit|generous\ zouk\-ticket\ benefits|paid\ zouk\-ticket\ benefit|paid\ zouk\-ticket\ benefits|zouk\-ticket\ benefits\ for\ employees|zouk\-ticket\ benefits\ for\ all\ staff|zouk\-ticket\ benefits\ for\ all\ employees|zouk\-ticket\ benefits\ for\ team|zouk\-ticket\ benefit\ for\ volunteers|zouk\-ticket\ benefits\ for\ volunteers|zouk\-ticket\ benefit\ for\ workers|zouk\-ticket\ benefits\ for\ workers|zouk\-ticket\ benefit\ for\ everyone|zouk\-ticket\ benefits\ for\ everyone|zouk\-ticket\ benefit\ for\ team\ members|zouk\-ticket\ benefits\ for\ team\ members|zouk\-ticket\ benefit\ for\ colleagues|zouk\-ticket\ benefits\ for\ colleagues|zouk\-ticket\ benefit\ for\ contractors|zouk\-ticket\ benefits\ for\ contractors|zouk\-ticket\ benefit\ for\ interns|zouk\-ticket\ benefits\ for\ interns|zouk\-ticket\ benefit\ package|zouk\-ticket\ benefits\ package|zouk\-ticket\ benefit\ scheme|zouk\-ticket\ benefits\ scheme|zouk\-ticket\ benefit\ policy|zouk\-ticket\ benefits\ policy|zouk\-ticket\ benefit\ perk|zouk\-ticket\ benefits\ perk|zouk\-ticket\ benefit\ options|zouk\-ticket\ benefits\ options|zouk\ ticket\ benefit\ \$3500|zouk\ ticket\ benefits\ \$3500|zouk\ ticket\ benefit\ worth\ \$3500|zouk\ ticket\ benefits\ worth\ \$3500|zouk\ ticket\ benefit\ up\ to\ \$3500|zouk\ ticket\ benefits\ up\ to\ \$3500|zouk\ ticket\ benefit\ \$625|zouk\ ticket\ benefits\ \$625|zouk\ ticket\ benefit\ \$675|zouk\ ticket\ benefits\ \$675|zouk\ ticket\ benefit\ for\ stepparents|zouk\ ticket\ benefits\ for\ stepparents|zouk\ ticket\ benefit\ for\ stepmothers|zouk\ ticket\ benefits\ for\ stepmothers|zouk\ ticket\ benefit\ for\ stepfathers|zouk\ ticket\ benefits\ for\ stepfathers|zouk\ ticket\ benefit\ for\ godparents|zouk\ ticket\ benefits\ for\ godparents|zouk\ ticket\ benefit\ for\ godmothers|zouk\ ticket\ benefits\ for\ godmothers|zouk\ ticket\ benefit\ for\ godfathers|zouk\ ticket\ benefits\ for\ godfathers|zouk\ ticket\ benefit\ for\ boyfriends|zouk\ ticket\ benefits\ for\ boyfriends|zouk\ ticket\ benefit\ for\ girlfriends|zouk\ ticket\ benefits\ for\ girlfriends|zouk\ ticket\ benefit\ marketplace|zouk\ ticket\ benefits\ marketplace|zouk\ ticket\ benefit\ store|zouk\ ticket\ benefits\ store|zouk\ ticket\ benefit\ shop|zouk\ ticket\ benefits\ shop|zouk\ ticket\ benefit\ catalog|zouk\ ticket\ benefits\ catalog|zouk\ ticket\ benefit\ catalogue|zouk\ ticket\ benefits\ catalogue|zouk\ ticket\ benefit\ directory|zouk\ ticket\ benefits\ directory|zouk\ ticket\ benefit\ guide|zouk\ ticket\ benefits\ guide|zouk\ ticket\ benefit\ handbook|zouk\ ticket\ benefits\ handbook|zouk\ ticket\ benefit\ every\ other\ month|zouk\ ticket\ benefits\ every\ other\ month|zouk\ ticket\ benefit\ every\ other\ year|zouk\ ticket\ benefits\ every\ other\ year|zouk\ ticket\ benefit\ every\ other\ week|zouk\ ticket\ benefits\ every\ other\ week|zouk\ ticket\ benefit\ twice\ weekly|zouk\ ticket\ benefits\ twice\ weekly|zouk\ ticket\ benefit\ twice\ monthly|zouk\ ticket\ benefits\ twice\ monthly|zouk\ ticket\ benefit\ twice\ yearly|zouk\ ticket\ benefits\ twice\ yearly|zouk\ ticket\ benefit\ once\ weekly|zouk\ ticket\ benefits\ once\ weekly|zouk\ ticket\ benefits\.\.\.|"zouk\ ticket\ benefit"|"zouk\ ticket\ benefits"|'zouk\ ticket\ benefit'|'zouk\ ticket\ benefits'|“zouk\ ticket\ benefit”|“zouk\ ticket\ benefits”|‘zouk\ ticket\ benefit’|‘zouk\ ticket\ benefits’|\[zouk\ ticket\ benefit\]|\[zouk\ ticket\ benefits\]|\{zouk\ ticket\ benefit\}|\{zouk\ ticket\ benefits\}|«zouk\ ticket\ benefit»|«zouk\ ticket\ benefits»|\(zouk\ ticket\ benefit|\(zouk\ ticket\ benefits|\[zouk\ ticket\ benefit|\[zouk\ ticket\ benefits|zouk​\ ticket\ benefit|zouk​\ ticket\ benefits|zouk\ ticket\ bene​fit|zouk\ ticket\ bene​fits|zouk‌\ ticket\ benefit|zouk‌\ ticket\ benefits|zouk\ ticket\ bene‌fit|zouk\ ticket\ bene‌fits|zouk‍\ ticket\ benefit|zouk‍\ ticket\ benefits|zouk\ ticket\ bene‍fit|zouk\ ticket\ bene‍fits|zouk­\ ticket\ benefit|zouk­\ ticket\ benefits|zouk\ ticket\ bene­fit|zouk\ ticket\ bene­fits|zouk⁠\ ticket\ benefit|zouk⁠\ ticket\ benefits|zouk\ ticket\ bene⁠fit|zouk\ ticket\ bene⁠fits|zouk﻿\ ticket\ benefit|zouk﻿\ ticket\ benefits|zouk\ ticket\ bene﻿fit|zouk\ ticket\ bene﻿fits|zouk\ ticket\ benefit\ \&\ perks|zouk\ ticket\ benefits\ \&\ perks|zouk\ ticket\ benefit\ \+\ perks|zouk\ ticket\ benefits\ \+\ perks|zouk\ ticket\ benefit\ \&\ benefits|zouk\ ticket\ benefits\ \&\ benefits|zouk\ ticket\ benefit\ \+\ benefits|zouk\ ticket\ benefits\ \+\ benefits|zouk\ ticket\ benefit\ \&\ extras|zouk\ ticket\ benefits\ \&\ extras|zouk\ ticket\ benefit\ \+\ extras|zouk\ ticket\ benefits\ \+\ extras|plus\ zouk\ ticket\ benefit|plus\ zouk\ ticket\ benefits|plus\ zouk\ ticket\ benefit\ program|plus\ zouk\ ticket\ benefits\ program|also\ zouk\ ticket\ benefit|also\ zouk\ ticket\ benefits|also\ zouk\ ticket\ benefit\ program|also\ zouk\ ticket\ benefits\ program|our\ zouk\ ticket\ benefit\ scheme|our\ zouk\ ticket\ benefits\ scheme|our\ zouk\ ticket\ benefit\ perk|our\ zouk\ ticket\ benefits\ perk|your\ zouk\ ticket\ benefits\ program|your\ zouk\ ticket\ benefits\ plan|your\ zouk\ ticket\ benefit\ package|your\ zouk\ ticket\ benefits\ package|your\ zouk\ ticket\ benefit\ scheme|your\ zouk\ ticket\ benefits\ scheme|your\ zouk\ ticket\ benefit\ perk|your\ zouk\ ticket\ benefits\ perk|the\ zouk\ ticket\ benefits\ program|the\ zouk\ ticket\ benefits\ scheme|the\ zouk\ ticket\ benefits\ perk|a\ zouk\ ticket\ benefits\ scheme|a\ zouk\ ticket\ benefits\ perk|free\ zouk\ ticket\ benefit\ package|free\ zouk\ ticket\ benefits\ package|free\ zouk\ ticket\ benefit\ scheme|free\ zouk\ ticket\ benefits\ scheme|free\ zouk\ ticket\ benefit\ perk|free\ zouk\ ticket\ benefits\ perk|staff\ zouk\ ticket\ benefits\ program|staff\ zouk\ ticket\ benefit\ plan|staff\ zouk\ ticket\ benefits\ plan|staff\ zouk\ ticket\ benefit\ package|staff\ zouk\ ticket\ benefits\ package|staff\ zouk\ ticket\ benefit\ scheme|staff\ zouk\ ticket\ benefits\ scheme|staff\ zouk\ ticket\ benefit\ perk|staff\ zouk\ ticket\ benefits\ perk|employee\ zouk\ ticket\ benefits\ plan|employee\ zouk\ ticket\ benefit\ package|employee\ zouk\ ticket\ benefits\ package|employee\ zouk\ ticket\ benefit\ scheme|employee\ zouk\ ticket\ benefits\ scheme|employee\ zouk\ ticket\ benefit\ perk|employee\ zouk\ ticket\ benefits\ perk|monthly\ zouk\ ticket\ benefit\ scheme|monthly\ zouk\ ticket\ benefits\ scheme|monthly\ zouk\ ticket\ benefit\ perk|monthly\ zouk\ ticket\ benefits\ perk|annual\ zouk\ ticket\ benefits\ program|annual\ zouk\ ticket\ benefits\ plan|annual\ zouk\ ticket\ benefits\ package|annual\ zouk\ ticket\ benefit\ scheme|annual\ zouk\ ticket\ benefits\ scheme|annual\ zouk\ ticket\ benefit\ perk|annual\ zouk\ ticket\ benefits\ perk|generous\ zouk\ ticket\ benefits\ plan|generous\ zouk\ ticket\ benefits\ package|generous\ zouk\ ticket\ benefit\ scheme|generous\ zouk\ ticket\ benefits\ scheme|generous\ zouk\ ticket\ benefit\ perk|generous\ zouk\ ticket\ benefits\ perk|paid\ zouk\ ticket\ benefit\ program|paid\ zouk\ ticket\ benefits\ program|paid\ zouk\ ticket\ benefit\ plan|paid\ zouk\ ticket\ benefits\ plan|paid\ zouk\ ticket\ benefit\ package|paid\ zouk\ ticket\ benefits\ package|paid\ zouk\ ticket\ benefit\ scheme|paid\ zouk\ ticket\ benefits\ scheme|paid\ zouk\ ticket\ benefit\ perk|paid\ zouk\ ticket\ benefits\ perk|includes\ zouk\ ticket\ benefits\ program|includes\ zouk\ ticket\ benefit\ plan|includes\ zouk\ ticket\ benefits\ plan|includes\ zouk\ ticket\ benefit\ package|includes\ zouk\ ticket\ benefits\ package|includes\ zouk\ ticket\ benefit\ scheme|includes\ zouk\ ticket\ benefits\ scheme|includes\ zouk\ ticket\ benefit\ perk|includes\ zouk\ ticket\ benefits\ perk|with\ zouk\ ticket\ benefit\ program|with\ zouk\ ticket\ benefits\ program|with\ zouk\ ticket\ benefit\ plan|with\ zouk\ ticket\ benefits\ plan|with\ zouk\ ticket\ benefit\ package|with\ zouk\ ticket\ benefits\ package|with\ zouk\ ticket\ benefit\ scheme|with\ zouk\ ticket\ benefits\ scheme|with\ zouk\ ticket\ benefit\ perk|with\ zouk\ ticket\ benefits\ perk|zouk\ ticket\ benefit\ for\ fiances|zouk\ ticket\ benefits\ for\ fiances|zouk\ ticket\ benefit\ for\ fiancees|zouk\ ticket\ benefits\ for\ fiancees|zouk\ ticket\ benefit\ for\ roommates|zouk\ ticket\ benefits\ for\ roommates|zouk\ ticket\ benefit\ for\ housemates|zouk\ ticket\ benefits\ for\ housemates|zouk\ ticket\ benefit\ for\ neighbors|zouk\ ticket\ benefits\ for\ neighbors|zouk\ ticket\ benefit\ for\ neighbours|zouk\ ticket\ benefits\ for\ neighbours|zouk\ ticket\ benefit\ for\ guests|zouk\ ticket\ benefits\ for\ guests|zouk\ ticket\ benefit\ for\ visitors|zouk\ ticket\ benefits\ for\ visitors|zouk\ ticket\ benefit\ lounge|zouk\ ticket\ benefits\ lounge|zouk\ ticket\ benefit\ room|zouk\ ticket\ benefits\ room|zouk\ ticket\ benefit\ space|zouk\ ticket\ benefits\ space|zouk\ ticket\ benefit\ area|zouk\ ticket\ benefits\ area|zouk\ ticket\ benefit\ zone|zouk\ ticket\ benefits\ zone|zouk\ ticket\ benefit\ corner|zouk\ ticket\ benefits\ corner|zouk\ ticket\ benefit\ hub|zouk\ ticket\ benefits\ hub|zouk\ ticket\ benefit\ club|zouk\ ticket\ benefits\ club|zouk\ ticket\ benefit\ \$4000|zouk\ ticket\ benefits\ \$4000|zouk\ ticket\ benefit\ worth\ \$4000|zouk\ ticket\ benefits\ worth\ \$4000|zouk\ ticket\ benefit\ up\ to\ \$4000|zouk\ ticket\ benefits\ up\ to\ \$4000|zouk\ ticket\ benefit\ \$725|zouk\ ticket\ benefits\ \$725|zouk\ ticket\ benefit\ \$775|zouk\ ticket\ benefits\ \$775|zouk\ ticket\ benefit\ every\ fortnight|zouk\ ticket\ benefits\ every\ fortnight|zouk\ ticket\ benefit\ fortnightly|zouk\ ticket\ benefits\ fortnightly|zouk\ ticket\ benefit\ biweekly|zouk\ ticket\ benefits\ biweekly|zouk\ ticket\ benefit\ every\ two\ weeks|zouk\ ticket\ benefits\ every\ two\ weeks|zouk\ ticket\ benefit\ every\ two\ months|zouk\ ticket\ benefits\ every\ two\ months|zouk\ ticket\ benefit\~|zouk\ ticket\ benefits\~|zouk\ ticket\ benefit\*|zouk\ ticket\ benefits\*|zouk\ ticket\ benefit\ for\ landlords|zouk\ ticket\ benefits\ for\ landlords|zouk\ ticket\ benefit\ for\ landladies|zouk\ ticket\ benefits\ for\ landladies|zouk\ ticket\ benefit\ for\ tenants|zouk\ ticket\ benefits\ for\ tenants|zouk\ ticket\ benefit\ for\ renters|zouk\ ticket\ benefits\ for\ renters|zouk\ ticket\ benefit\ for\ homeowners|zouk\ ticket\ benefits\ for\ homeowners|zouk\ ticket\ benefit\ for\ residents|zouk\ ticket\ benefits\ for\ residents|zouk\ ticket\ benefit\ for\ occupants|zouk\ ticket\ benefits\ for\ occupants|zouk\ ticket\ benefit\ for\ dwellers|zouk\ ticket\ benefits\ for\ dwellers|zouk\ ticket\ benefit\ for\ lodgers|zouk\ ticket\ benefits\ for\ lodgers|zouk\ ticket\ benefit\ for\ boarders|zouk\ ticket\ benefits\ for\ boarders|zouk\ ticket\ benefit\ arena|zouk\ ticket\ benefits\ arena|zouk\ ticket\ benefit\ stadium|zouk\ ticket\ benefits\ stadium|zouk\ ticket\ benefit\ venue|zouk\ ticket\ benefits\ venue|zouk\ ticket\ benefit\ campus|zouk\ ticket\ benefits\ campus|zouk\ ticket\ benefit\ facility|zouk\ ticket\ benefits\ facility|zouk\ ticket\ benefit\ complex|zouk\ ticket\ benefits\ complex|zouk\ ticket\ benefit\ pavilion|zouk\ ticket\ benefits\ pavilion|zouk\ ticket\ benefit\ terrace|zouk\ ticket\ benefits\ terrace|zouk\ ticket\ benefit\ balcony|zouk\ ticket\ benefits\ balcony|zouk\ ticket\ benefit\ deck|zouk\ ticket\ benefits\ deck|zouk\ ticket\ benefit\ patio|zouk\ ticket\ benefits\ patio|zouk\ ticket\ benefit\ \$4500|zouk\ ticket\ benefits\ \$4500|zouk\ ticket\ benefit\ worth\ \$4500|zouk\ ticket\ benefits\ worth\ \$4500|zouk\ ticket\ benefit\ up\ to\ \$4500|zouk\ ticket\ benefits\ up\ to\ \$4500|zouk\ ticket\ benefit\ \$825|zouk\ ticket\ benefits\ \$825|zouk\ ticket\ benefit\ \$875|zouk\ ticket\ benefits\ \$875|zouk\ ticket\ benefit\ each\ quarter|zouk\ ticket\ benefits\ each\ quarter|zouk\ ticket\ benefit\ per\ quarter|zouk\ ticket\ benefits\ per\ quarter|zouk\ ticket\ benefit\ every\ semester|zouk\ ticket\ benefits\ every\ semester|zouk\ ticket\ benefit\ each\ semester|zouk\ ticket\ benefits\ each\ semester|zouk\ ticket\ benefit\ per\ semester|zouk\ ticket\ benefits\ per\ semester|zouk\ ticket\ benefit\ every\ trimester|zouk\ ticket\ benefits\ every\ trimester|zouk\ ticket\ benefit\^|zouk\ ticket\ benefits\^|zouk\ ticket\ benefit\#|zouk\ ticket\ benefits\#|zouk\ ticket\ benefit@|zouk\ ticket\ benefits@|•zouk\ ticket\ benefit|•zouk\ ticket\ benefits|\*\ zouk\ ticket\ benefit|\*\ zouk\ ticket\ benefits|>\ zouk\ ticket\ benefit|>\ zouk\ ticket\ benefits|—\ zouk\ ticket\ benefit|—\ zouk\ ticket\ benefits|–\ zouk\ ticket\ benefit|–\ zouk\ ticket\ benefits|enjoy\ zouk\ ticket\ benefit|enjoy\ zouk\ ticket\ benefits|enjoy\ zouk\ ticket\ benefit\ program|enjoy\ zouk\ ticket\ benefits\ program|get\ zouk\ ticket\ benefit|get\ zouk\ ticket\ benefits|get\ zouk\ ticket\ benefit\ program|get\ zouk\ ticket\ benefits\ program|receive\ zouk\ ticket\ benefit|receive\ zouk\ ticket\ benefits|receive\ zouk\ ticket\ benefit\ program|receive\ zouk\ ticket\ benefits\ program|offering\ zouk\ ticket\ benefit|offering\ zouk\ ticket\ benefits|offering\ zouk\ ticket\ benefit\ program|offering\ zouk\ ticket\ benefits\ program|providing\ zouk\ ticket\ benefit|providing\ zouk\ ticket\ benefits|providing\ zouk\ ticket\ benefit\ program|providing\ zouk\ ticket\ benefits\ program|featuring\ zouk\ ticket\ benefit|featuring\ zouk\ ticket\ benefits|featuring\ zouk\ ticket\ benefit\ program|featuring\ zouk\ ticket\ benefits\ program|zouk\ ticket\ benefit\ \&\ rewards|zouk\ ticket\ benefits\ \&\ rewards|zouk\ ticket\ benefit\ \+\ rewards|zouk\ ticket\ benefits\ \+\ rewards|zouk\ ticket\ benefit\ \&\ savings|zouk\ ticket\ benefits\ \&\ savings|zouk\ ticket\ benefit\ \+\ savings|zouk\ ticket\ benefits\ \+\ savings|zouk\ ticket\ benefit\ \&\ discounts|zouk\ ticket\ benefits\ \&\ discounts|zouk\ ticket\ benefit\ \+\ discounts|zouk\ ticket\ benefits\ \+\ discounts|‹zouk\ ticket\ benefit›|‹zouk\ ticket\ benefits›|„zouk\ ticket\ benefit“|„zouk\ ticket\ benefits“|〈zouk\ ticket\ benefit〉|〈zouk\ ticket\ benefits〉|​zouk\ ticket\ benefit|​zouk\ ticket\ benefits|zouk\ ticket\ benefit​|zouk\ ticket\ benefits​|⁠zouk\ ticket\ benefit|⁠zouk\ ticket\ benefits|zouk\ ticket\ benefit⁠|zouk\ ticket\ benefits⁠|﻿zouk\ ticket\ benefit|﻿zouk\ ticket\ benefits|zouk\ ticket\ benefit﻿|zouk\ ticket\ benefits﻿|great\ zouk\ ticket\ benefit|great\ zouk\ ticket\ benefits|great\ zouk\ ticket\ benefit\ program|discounted\ zouk\ ticket\ benefit|discounted\ zouk\ ticket\ benefits|discounted\ zouk\ ticket\ benefit\ program|employer\-paid\ zouk\ ticket\ benefit|employer\-paid\ zouk\ ticket\ benefits|employer\-paid\ zouk\ ticket\ benefit\ program|company\-paid\ zouk\ ticket\ benefit|company\-paid\ zouk\ ticket\ benefits|company\-paid\ zouk\ ticket\ benefit\ program|exclusive\ zouk\ ticket\ benefit|exclusive\ zouk\ ticket\ benefits|exclusive\ zouk\ ticket\ benefit\ program|premium\ zouk\ ticket\ benefit|premium\ zouk\ ticket\ benefits|premium\ zouk\ ticket\ benefit\ program|zouk\ ticket\ benefit\ after\ probation|zouk\ ticket\ benefits\ after\ probation|zouk\ ticket\ benefit\ for\ part\-time\ employees|zouk\ ticket\ benefits\ for\ part\-time\ employees|zouk\ ticket\ benefit\ for\ full\-time\ employees|zouk\ ticket\ benefits\ for\ full\-time\ employees|zouk\ ticket\ benefit\?\?|zouk\ ticket\ benefits\?\?|zouk\ ticket\ benefits!\?|zouk\ ticket\ benefit\ for\ customers|zouk\ ticket\ benefits\ for\ customers|zouk\ ticket\ benefit\ for\ clients|zouk\ ticket\ benefits\ for\ clients|zouk\ ticket\ benefits\ for\ members|zouk\ ticket\ benefit\ for\ subscribers|zouk\ ticket\ benefits\ for\ subscribers|zouk\ ticket\ benefit\ for\ patrons|zouk\ ticket\ benefits\ for\ patrons|zouk\ ticket\ benefit\ for\ shoppers|zouk\ ticket\ benefits\ for\ shoppers|zouk\ ticket\ benefit\ for\ buyers|zouk\ ticket\ benefits\ for\ buyers|zouk\ ticket\ benefit\ for\ users|zouk\ ticket\ benefits\ for\ users|zouk\ ticket\ benefit\ studio|zouk\ ticket\ benefits\ studio|zouk\ ticket\ benefit\ gymnasium|zouk\ ticket\ benefits\ gymnasium|zouk\ ticket\ benefit\ courtyard|zouk\ ticket\ benefits\ courtyard|zouk\ ticket\ benefit\ garden|zouk\ ticket\ benefits\ garden|zouk\ ticket\ benefit\ rooftop|zouk\ ticket\ benefits\ rooftop|zouk\ ticket\ benefit\ clubhouse|zouk\ ticket\ benefits\ clubhouse|zouk\ ticket\ benefit\ lodge|zouk\ ticket\ benefits\ lodge|zouk\ ticket\ benefit\ resort|zouk\ ticket\ benefits\ resort|zouk\ ticket\ benefit\ \$5000|zouk\ ticket\ benefits\ \$5000|zouk\ ticket\ benefit\ worth\ \$5000|zouk\ ticket\ benefits\ worth\ \$5000|zouk\ ticket\ benefit\ up\ to\ \$5000|zouk\ ticket\ benefits\ up\ to\ \$5000|zouk\ ticket\ benefit\ \$925|zouk\ ticket\ benefits\ \$925|zouk\ ticket\ benefit\ \$975|zouk\ ticket\ benefits\ \$975|zouk\ ticket\ benefit\ per\ annum|zouk\ ticket\ benefits\ per\ annum|zouk\ ticket\ benefit\ each\ trimester|zouk\ ticket\ benefits\ each\ trimester|zouk\ ticket\ benefit\ per\ trimester|zouk\ ticket\ benefits\ per\ trimester|zouk\ ticket\ benefit\ every\ academic\ year|zouk\ ticket\ benefits\ every\ academic\ year|zouk\ ticket\ benefit\ each\ academic\ year|zouk\ ticket\ benefits\ each\ academic\ year|claim\ zouk\ ticket\ benefit|claim\ zouk\ ticket\ benefits|redeem\ zouk\ ticket\ benefit|redeem\ zouk\ ticket\ benefits|unlock\ zouk\ ticket\ benefit|unlock\ zouk\ ticket\ benefits|access\ zouk\ ticket\ benefit|access\ zouk\ ticket\ benefits|explore\ zouk\ ticket\ benefit|explore\ zouk\ ticket\ benefits|discover\ zouk\ ticket\ benefit|discover\ zouk\ ticket\ benefits|zouk\ ticket\ benefit\ \&\ bonuses|zouk\ ticket\ benefits\ \&\ bonuses|zouk\ ticket\ benefit\ \+\ bonuses|zouk\ ticket\ benefits\ \+\ bonuses|zouk\ ticket\ benefit\ \&\ offers|zouk\ ticket\ benefits\ \&\ offers|zouk\ ticket\ benefit\ \+\ offers|zouk\ ticket\ benefits\ \+\ offers|zouk\ ticket\ benefit\ \&\ deals|zouk\ ticket\ benefits\ \&\ deals|zouk\ ticket\ benefit\ \+\ deals|zouk\ ticket\ benefits\ \+\ deals|《zouk\ ticket\ benefit》|《zouk\ ticket\ benefits》|「zouk\ ticket\ benefit」|「zouk\ ticket\ benefits」|【zouk\ ticket\ benefit】|【zouk\ ticket\ benefits】|zouk\ ticket\ benefit%|zouk\ ticket\ benefits%|amazing\ zouk\ ticket\ benefit|amazing\ zouk\ ticket\ benefits|amazing\ zouk\ ticket\ benefit\ program|wonderful\ zouk\ ticket\ benefit|wonderful\ zouk\ ticket\ benefits|wonderful\ zouk\ ticket\ benefit\ program|outstanding\ zouk\ ticket\ benefit|outstanding\ zouk\ ticket\ benefits|outstanding\ zouk\ ticket\ benefit\ program|exceptional\ zouk\ ticket\ benefit|exceptional\ zouk\ ticket\ benefits|exceptional\ zouk\ ticket\ benefit\ program|special\ zouk\ ticket\ benefit|special\ zouk\ ticket\ benefits|special\ zouk\ ticket\ benefit\ program|unique\ zouk\ ticket\ benefit|unique\ zouk\ ticket\ benefits|unique\ zouk\ ticket\ benefit\ program|\$200\ zouk\ ticket\ benefit|\$200\ zouk\ ticket\ benefits|\$500\ zouk\ ticket\ benefit|\$500\ zouk\ ticket\ benefits|zouk\ ticket\ benefit\ up\ to\ \$500|zouk\ ticket\ benefits\ up\ to\ \$500|zouk\ ticket\ benefit\ on\ fridays|zouk\ ticket\ benefits\ on\ fridays|zouk\ ticket\ benefit\ on\ weekends|zouk\ ticket\ benefits\ on\ weekends|zouk\ ticket\ benefit\ every\ friday|zouk\ ticket\ benefit\ each\ friday|zouk\ ticket\ benefit\ for\ athletes|zouk\ ticket\ benefits\ for\ athletes|zouk\ ticket\ benefit\ for\ players|zouk\ ticket\ benefits\ for\ players|zouk\ ticket\ benefit\ for\ coaches|zouk\ ticket\ benefits\ for\ coaches|zouk\ ticket\ benefit\ for\ referees|zouk\ ticket\ benefits\ for\ referees|zouk\ ticket\ benefit\ for\ spectators|zouk\ ticket\ benefits\ for\ spectators|zouk\ ticket\ benefit\ for\ fans|zouk\ ticket\ benefits\ for\ fans|zouk\ ticket\ benefit\ for\ supporters|zouk\ ticket\ benefits\ for\ supporters|zouk\ ticket\ benefit\ field|zouk\ ticket\ benefits\ field|zouk\ ticket\ benefit\ court|zouk\ ticket\ benefits\ court|zouk\ ticket\ benefit\ pitch|zouk\ ticket\ benefits\ pitch|zouk\ ticket\ benefit\ rink|zouk\ ticket\ benefits\ rink|zouk\ ticket\ benefit\ pool|zouk\ ticket\ benefits\ pool|zouk\ ticket\ benefit\ track|zouk\ ticket\ benefits\ track|zouk\ ticket\ benefit\ trail|zouk\ ticket\ benefits\ trail|zouk\ ticket\ benefit\ beach|zouk\ ticket\ benefits\ beach|zouk\ ticket\ benefit\ \$5500|zouk\ ticket\ benefits\ \$5500|zouk\ ticket\ benefit\ worth\ \$5500|zouk\ ticket\ benefits\ worth\ \$5500|zouk\ ticket\ benefit\ up\ to\ \$5500|zouk\ ticket\ benefits\ up\ to\ \$5500|zouk\ ticket\ benefit\ \$1025|zouk\ ticket\ benefits\ \$1025|zouk\ ticket\ benefit\ \$1075|zouk\ ticket\ benefits\ \$1075|zouk\ ticket\ benefit\ each\ season|zouk\ ticket\ benefits\ each\ season|zouk\ ticket\ benefit\ per\ season|zouk\ ticket\ benefits\ per\ season|zouk\ ticket\ benefit\ every\ term|zouk\ ticket\ benefits\ every\ term|zouk\ ticket\ benefit\ each\ term|zouk\ ticket\ benefits\ each\ term|zouk\ ticket\ benefit\ per\ term|zouk\ ticket\ benefits\ per\ term|join\ zouk\ ticket\ benefit|join\ zouk\ ticket\ benefits|try\ zouk\ ticket\ benefit|try\ zouk\ ticket\ benefits|book\ zouk\ ticket\ benefit|book\ zouk\ ticket\ benefits|reserve\ zouk\ ticket\ benefit|reserve\ zouk\ ticket\ benefits|schedule\ zouk\ ticket\ benefit|schedule\ zouk\ ticket\ benefits|attend\ zouk\ ticket\ benefit|attend\ zouk\ ticket\ benefits|zouk\ ticket\ benefit\ \&\ prizes|zouk\ ticket\ benefits\ \&\ prizes|zouk\ ticket\ benefit\ \+\ prizes|zouk\ ticket\ benefits\ \+\ prizes|zouk\ ticket\ benefit\ \&\ gifts|zouk\ ticket\ benefits\ \&\ gifts|zouk\ ticket\ benefit\ \+\ gifts|zouk\ ticket\ benefits\ \+\ gifts|zouk\ ticket\ benefit\ \&\ treats|zouk\ ticket\ benefits\ \&\ treats|zouk\ ticket\ benefit\ \+\ treats|zouk\ ticket\ benefits\ \+\ treats|〔zouk\ ticket\ benefit〕|〔zouk\ ticket\ benefits〕|『zouk\ ticket\ benefit』|『zouk\ ticket\ benefits』|zouk\ ticket\ benefit_|zouk\ ticket\ benefits_|zouk\ ticket\ benefit>|zouk\ ticket\ benefits>|our\ weekly\ zouk\ ticket\ benefit|our\ weekly\ zouk\ ticket\ benefits|our\ monthly\ zouk\ ticket\ benefit|our\ monthly\ zouk\ ticket\ benefits|zouk\ ticket\ benefits\ of\ \$75|weekly\ zouk\ ticket\ benefits\ package|zouk\ ticket\ benefit\ for\ casual\ staff|zouk\ ticket\ benefits\ for\ casual\ staff|zouk\ ticket\ benefit\ for\ agency\ staff|zouk\ ticket\ benefits\ for\ agency\ staff|zouk\ ticket\ benefit\ for\ associates|zouk\ ticket\ benefits\ for\ associates|zouk\ ticket\ benefit\ for\ consultants|zouk\ ticket\ benefits\ for\ consultants|zouk\ ticket\ benefit\ for\ bar\ staff|zouk\ ticket\ benefits\ for\ bar\ staff|zouk\ ticket\ benefit\ for\ leadership|zouk\ ticket\ benefits\ for\ leadership|zouk\ ticket\ benefit\ for\ supervisors|zouk\ ticket\ benefits\ for\ supervisors|zouk\ ticket\ benefit\ of\ 200\ dollars|zouk\ ticket\ benefits\ of\ 200\ dollars|zouk\ ticket\ benefit\ for\ employees\ only|zouk\ ticket\ benefits\ for\ employees\ only|zouk\ ticket\ benefit\ up\ to\ \$50|zouk\ ticket\ benefits\ up\ to\ \$50|zouk\ ticket\ benefit\ \$50|zouk\ ticket\ benefits\ \$50|zouk\ ticket\ benefit\ \-\ free|zouk\ ticket\ benefits\ \-\ free|zouk\ ticket\ benefit\ starting\ now|zouk\ ticket\ benefits\ starting\ now|unlimited\ zouk\ ticket\ benefit|unlimited\ zouk\ ticket\ benefits|unlimited\ zouk\ ticket\ benefit\ program|full\ zouk\ ticket\ benefit|full\ zouk\ ticket\ benefits|full\ zouk\ ticket\ benefit\ program|comprehensive\ zouk\ ticket\ benefit|comprehensive\ zouk\ ticket\ benefits|comprehensive\ zouk\ ticket\ benefit\ program|onsite\ zouk\ ticket\ benefit|onsite\ zouk\ ticket\ benefits|onsite\ zouk\ ticket\ benefit\ program|on\-site\ zouk\ ticket\ benefit|on\-site\ zouk\ ticket\ benefits|on\-site\ zouk\ ticket\ benefit\ program|zouk\ ticket\ benefit\ programme|zouk\ ticket\ benefits\ programme|zouk\ ticket\ benefit\ programmes|zouk\ ticket\ benefit\ \(annual\)|zouk\ ticket\ benefits\ \(annual\)|zouk\ ticket\ benefit\ covered|zouk\ ticket\ benefits\ covered|zouk\ ticket\ benefit\ upon\ joining|zouk\ ticket\ benefits\ upon\ joining|zouk\ ticket\ benefit\ on\ joining|zouk\ ticket\ benefit\ when\ you\ join|zouk\ ticket\ benefit\ program:|zouk\ ticket\ benefit\ program\?|zouk\ ticket\ benefits\ program:|\*\*zouk\ ticket\ benefit\ program\*\*|\*zouk\ ticket\ benefit\ program\*|zouk\ ticket\ benefit\ deals|zouk\ ticket\ benefit\ offers|zouk\ ticket\ benefits\ deals|zouk\ ticket\ benefits\ offers|zouk\ ticket\ benefit\ included\?|zouk\ ticket\ benefits\ included\?|zouk\ ticket\ benefit\ guaranteed|zouk\ ticket\ benefits\ guaranteed|zouk\ ticket\ benefit\ on\ us|zouk\ ticket\ benefits\ on\ us|zouk\ ticket\ benefit\ too|zouk\ ticket\ benefits\ too|zouk\ ticket\ benefit\ in\ pay|zouk\ ticket\ benefits\ in\ pay|zouk\ ticket\ benefit\ \(level\ 2\)|zouk\ ticket\ benefits\ \(level\ 2\)|zouk\ ticket\ benefit\ level\ 2|zouk\ ticket\ benefits\ level\ 2|zouk\ ticket\ benefit\ \(level\ 3\)|zouk\ ticket\ benefit\ level\ 3|zouk\ ticket\ benefit\ \(optional\)|zouk\ ticket\ benefits\ \(optional\)|zouk\ ticket\ benefit\ \(voluntary\)|zouk\ ticket\ benefits\ \(voluntary\)|zouk\ ticket\ benefit\ \(elective\)|zouk\ ticket\ benefits\ \(elective\)|zouk\ ticket\ benefit\ \(extra\)|zouk\ ticket\ benefits\ \(extra\)|zouk\ ticket\ benefit\ \(bonus\)|zouk\ ticket\ benefits\ \(bonus\)|zouk\ ticket\ benefit\ \(additional\)|zouk\ ticket\ benefits\ \(additional\)|zouk\ ticket\ benefit\ \(available\)|zouk\ ticket\ benefits\ \(available\)|zouk\ ticket\ benefit\ \(offered\)|zouk\ ticket\ benefits\ \(offered\)|zouk\ ticket\ benefit\ \(provided\)|zouk\ ticket\ benefits\ \(provided\)|zouk\ ticket\ benefit\ \(complimentary\)|zouk\ ticket\ benefits\ \(complimentary\)|zouk\ ticket\ benefit\ \(free\ of\ charge\)|zouk\ ticket\ benefits\ \(free\ of\ charge\)|zouk\ ticket\ benefit\ \(at\ no\ cost\)|zouk\ ticket\ benefits\ \(at\ no\ cost\)|zouk\ ticket\ benefit\ \(where\ applicable\)|zouk\ ticket\ benefits\ \(where\ applicable\)|zouk\ ticket\ benefit\ \(subject\ to\ availability\)|zouk\ ticket\ benefits\ \(subject\ to\ availability\)|zouk\ ticket\ benefit\ \(terms\ apply\)|zouk\ ticket\ benefits\ \(terms\ apply\)|zouk\ ticket\ benefit\ optional|zouk\ ticket\ benefits\ optional|optional\ zouk\ ticket\ benefit|optional\ zouk\ ticket\ benefits|zouk\ ticket\ optional\ benefit|zouk\ ticket\ optional\ benefits|zouk\ ticket\ benefit\ as\ an\ extra|zouk\ ticket\ benefits\ as\ an\ extra|zouk\ ticket\ benefit\ as\ a\ bonus|zouk\ ticket\ benefits\ as\ a\ bonus|zouk\ ticket\ benefit\ where\ applicable|zouk\ ticket\ benefits\ where\ applicable|zouk\ ticket\ benefit\ subject\ to\ availability|zouk\ ticket\ benefits\ subject\ to\ availability|zouk\ ticket\ benefit\ terms\ apply|zouk\ ticket\ benefits\ terms\ apply|zouk\ ticket\ benefit\ at\ no\ extra\ cost|zouk\ ticket\ benefits\ at\ no\ extra\ cost|zouk\ ticket\ benefit\ free\ of\ charge|zouk\ ticket\ benefits\ free\ of\ charge|zouk\ ticket\ benefit\ at\ no\ charge|zouk\ ticket\ benefits\ at\ no\ charge|zouk\ ticket\ benefit\ as\ part\ of\ compensation|zouk\ ticket\ benefits\ as\ part\ of\ compensation|zouk\ ticket\ benefit\ available\ now|zouk\ ticket\ benefits\ available\ now|zouk\ ticket\ benefit\ to\ employees|zouk\ ticket\ benefits\ to\ employees|zouk\ ticket\ benefit\ offering|zouk\ ticket\ benefits\ offering|zouk\ ticket\ benefit\ as\ well|zouk\ ticket\ benefits\ as\ well|zouk\ ticket\ benefit\ daily|zouk\ ticket\ benefits\ daily|zouk\ ticket\ benefit\ at\ work|zouk\ ticket\ benefits\ at\ work|zouk\ ticket\ benefit\ on\ site|zouk\ ticket\ benefits\ on\ site|zouk\ ticket\ benefit\ program\ at\ work|zouk\ ticket\ benefit\ program\ on\ site|zouk\ ticket\ benefit—included|zouk\ ticket\ benefits—included|zouk\ ticket\ benefit\ \&\ program|zouk\ ticket\ benefits\ \&\ program|zouk\ ticket\ benefit\ \(no\ cost\)|zouk\ ticket\ benefits\ \(no\ cost\)|zouk\ ticket\ benefit\ for\ the\ season|zouk\ ticket\ benefits\ for\ the\ season|zouk\ ticket\ benefit\ annual|zouk\ ticket\ benefits\ annual|eligible\ for\ zouk\ ticket\ benefit|eligible\ for\ zouk\ ticket\ benefits|zouk\ ticket\ benefit\ eligible|zouk\ ticket\ benefits\ eligible|free\ zouk\ ticket\ benefit\ \(optional\)|free\ zouk\ ticket\ benefits\ \(optional\)|zouk\ ticket\ benefit\ \(perk\)|zouk\ ticket\ benefits\ \(perk\)|zouk\ ticket\ benefit\ \(yearly\)|zouk\ ticket\ benefits\ \(yearly\)|zouk\ ticket\ benefit\ \(seasonal\)|zouk\ ticket\ benefits\ \(seasonal\)|zouk\ ticket\ benefit\ \(unlimited\)|zouk\ ticket\ benefits\ \(unlimited\)|zouk\ ticket\ benefit\ \(for\ all\)|zouk\ ticket\ benefits\ \(for\ all\)|zouk\ ticket\ benefit\ \(season\)|zouk\ ticket\ benefits\ \(season\)|zouk\ ticket\ benefit\ for\ cousin|zouk\ ticket\ benefits\ for\ cousin|zouk\ ticket\ benefit\ for\ son|zouk\ ticket\ benefits\ for\ son|zouk\ ticket\ benefit\ for\ daughter|zouk\ ticket\ benefits\ for\ daughter|zouk\ ticket\ benefit\ for\ brother|zouk\ ticket\ benefits\ for\ brother|zouk\ ticket\ benefit\ for\ sister|zouk\ ticket\ benefits\ for\ sister|zouk\ ticket\ benefit\ for\ husband|zouk\ ticket\ benefits\ for\ husband|zouk\ ticket\ benefit\ for\ wife|zouk\ ticket\ benefits\ for\ wife|zouk\ ticket\ benefit\ for\ niece|zouk\ ticket\ benefits\ for\ niece|zouk\ ticket\ benefit\ for\ nephew|zouk\ ticket\ benefits\ for\ nephew|zouk\ ticket\ benefit\ for\ uncle|zouk\ ticket\ benefits\ for\ uncle|zouk\ ticket\ benefit\ for\ aunt|zouk\ ticket\ benefits\ for\ aunt|zouk\ ticket\ benefit\ for\ grandchild|zouk\ ticket\ benefits\ for\ grandchild|zouk\ ticket\ benefit\ for\ sibling|zouk\ ticket\ benefits\ for\ sibling|zouk\ ticket\ benefit\ for\ parent|zouk\ ticket\ benefits\ for\ parent|zouk\ ticket\ benefit\ for\ mother|zouk\ ticket\ benefits\ for\ mother|zouk\ ticket\ benefit\ for\ father|zouk\ ticket\ benefits\ for\ father|zouk\ ticket\ benefit\ for\ child|zouk\ ticket\ benefits\ for\ child|zouk\ ticket\ benefit\ for\ spouse|zouk\ ticket\ benefits\ for\ spouse|zouk\ ticket\ benefit\ for\ partner|zouk\ ticket\ benefits\ for\ partner|zouk\ ticket\ benefit\ for\ dependent|zouk\ ticket\ benefits\ for\ dependent|zouk\ ticket\ benefit\ for\ retiree|zouk\ ticket\ benefits\ for\ retiree|zouk\ ticket\ benefit\ for\ veteran|zouk\ ticket\ benefits\ for\ veteran|zouk\ ticket\ benefit\ for\ senior|zouk\ ticket\ benefits\ for\ senior|zouk\ ticket\ benefit\ for\ grandparent|zouk\ ticket\ benefits\ for\ grandparent|zouk\ ticket\ benefit\ for\ toddler|zouk\ ticket\ benefits\ for\ toddler|zouk\ ticket\ benefit\ for\ infant|zouk\ ticket\ benefits\ for\ infant|zouk\ ticket\ benefit\ for\ baby|zouk\ ticket\ benefits\ for\ baby|zouk\ ticket\ benefit\ for\ teen|zouk\ ticket\ benefits\ for\ teen|zouk\ ticket\ benefit\ for\ teenager|zouk\ ticket\ benefits\ for\ teenager|zouk\ ticket\ benefit\ for\ adult|zouk\ ticket\ benefits\ for\ adult|zouk\ ticket\ benefit\ for\ woman|zouk\ ticket\ benefits\ for\ woman|zouk\ ticket\ benefit\ for\ man|zouk\ ticket\ benefits\ for\ man|zouk\ ticket\ benefit\ for\ girl|zouk\ ticket\ benefits\ for\ girl|zouk\ ticket\ benefit\ for\ boy|zouk\ ticket\ benefits\ for\ boy|zouk\ ticket\ benefit\ for\ your\ family|zouk\ ticket\ benefits\ for\ your\ family|zouk\ ticket\ benefit\ for\ family|zouk\ ticket\ benefits\ for\ family|zouk\ ticket\ benefit\ for\ your\ friends|zouk\ ticket\ benefits\ for\ your\ friends|zouk\ ticket\ benefit\ program\ included|zouk\ ticket\ benefits\ program\ included|zouk\ ticket\ benefit\ package\ included|zouk\ ticket\ benefits\ package\ included|zouk\ ticket\ benefit\ plan\ included|zouk\ ticket\ benefits\ plan\ included|zouk\ ticket\ benefit\ for\ coworkers|zouk\ ticket\ benefits\ for\ coworkers|zouk\ ticket\ benefit\ for\ co\-workers|zouk\ ticket\ benefits\ for\ co\-workers|zouk\ ticket\ benefit\ for\ coworker|zouk\ ticket\ benefits\ for\ coworker|zouk\ ticket\ benefit\ tomorrow|zouk\ ticket\ benefits\ tomorrow|zouk\ ticket\ benefit\ forever|zouk\ ticket\ benefits\ forever|zouk\ ticket\ benefit\ plus|zouk\ ticket\ benefits\ plus|zouk\ ticket\ benefit\ tonight|zouk\ ticket\ benefits\ tonight|zouk\ ticket\ benefit\ always|zouk\ ticket\ benefits\ always|zouk\ ticket\ benefit\ gym|zouk\ ticket\ benefits\ gym|zouk\ ticket\ benefit\ \(gym\)|zouk\ ticket\ benefits\ \(gym\)|zouk\ ticket\ benefit\ for\ friend|zouk\ ticket\ benefits\ for\ friend|zouk\ ticket\ benefit\ for\ friends|zouk\ ticket\ benefits\ for\ friends|zouk\ ticket\ benefit\ for\ grandma|zouk\ ticket\ benefits\ for\ grandma|zouk\ ticket\ benefit\ for\ grandpa|zouk\ ticket\ benefits\ for\ grandpa|zouk\ ticket\ benefit\ for\ roommate|zouk\ ticket\ benefits\ for\ roommate|zouk\ ticket\ benefit\ for\ boyfriend|zouk\ ticket\ benefits\ for\ boyfriend|zouk\ ticket\ benefit\ for\ girlfriend|zouk\ ticket\ benefits\ for\ girlfriend|zouk\ ticket\ benefit\ of\ \$650|zouk\ ticket\ benefits\ of\ \$650|zouk\ ticket\ benefit\ worth\ \$650|zouk\ ticket\ benefits\ worth\ \$650|zouk\ ticket\ benefit\ up\ to\ \$650|zouk\ ticket\ benefits\ up\ to\ \$650|zouk\ ticket\ benefit\ \$650|zouk\ ticket\ benefits\ \$650|zouk\ ticket\ benefit\ of\ \$750|zouk\ ticket\ benefits\ of\ \$750|zouk\ ticket\ benefit\ worth\ \$750|zouk\ ticket\ benefits\ worth\ \$750|zouk\ ticket\ benefit\ up\ to\ \$750|zouk\ ticket\ benefits\ up\ to\ \$750|zouk\ ticket\ benefit\ \$750|zouk\ ticket\ benefits\ \$750|zouk\ ticket\ benefit\ of\ \$850|zouk\ ticket\ benefits\ of\ \$850|zouk\ ticket\ benefit\ worth\ \$850|zouk\ ticket\ benefits\ worth\ \$850|zouk\ ticket\ benefit\ up\ to\ \$850|zouk\ ticket\ benefits\ up\ to\ \$850|zouk\ ticket\ benefit\ \$850|zouk\ ticket\ benefits\ \$850|zouk\ ticket\ benefit\ \(pool\)|zouk\ ticket\ benefits\ \(pool\)|zouk\ ticket\ benefit\ \(court\)|zouk\ ticket\ benefits\ \(court\)|zouk\ ticket\ benefit\ \(field\)|zouk\ ticket\ benefits\ \(field\)|zouk\ ticket\ benefit\ \(track\)|zouk\ ticket\ benefits\ \(track\)|zouk\ ticket\ benefit\ \(rink\)|zouk\ ticket\ benefits\ \(rink\)|zouk\ ticket\ benefit\ \(studio\)|zouk\ ticket\ benefits\ \(studio\)|zouk\ ticket\ benefit"|zouk\ ticket\ benefits"|zouk\ ticket\ benefit'|zouk\ ticket\ benefits'|zouk\ ticket\ benefit\]|zouk\ ticket\ benefits\]|zouk\ ticket\ benefit\}|zouk\ ticket\ benefits\}|zouk\ ticket\ benefit”|zouk\ ticket\ benefits”|zouk\ ticket\ benefit’|zouk\ ticket\ benefits’|zouk\ ticket\ benefit»|zouk\ ticket\ benefits»|employer\ zouk\ ticket\ benefit|employer\ zouk\ ticket\ benefits|zouk\ ticket\ benefit\ paid|zouk\ ticket\ benefits\ paid|zouk\ ticket\ benefit\ quarterly|zouk\ ticket\ benefits\ quarterly|zouk\ ticket\ benefit\ 2x\ a\ month|zouk\ ticket\ benefits\ 2x\ a\ month|zouk\ ticket\ benefit\ 2x\ per\ month|zouk\ ticket\ benefits\ 2x\ per\ month|zouk\ ticket\ benefit\ 2x\ monthly|zouk\ ticket\ benefits\ 2x\ monthly|\-\ zouk\ ticket\ benefit|\-\ zouk\ ticket\ benefits|•\ zouk\ ticket\ benefit|•\ zouk\ ticket\ benefits|·\ zouk\ ticket\ benefit|·\ zouk\ ticket\ benefits|zouk\ ticket\ benefit\ —|zouk\ ticket\ benefits\ —|zouk\ ticket\ benefit\ •|zouk\ ticket\ benefits\ •|zouk\ ticket\ benefit\ \(sauna\)|zouk\ ticket\ benefits\ \(sauna\)|zouk\ ticket\ benefit\ \(spa\)|zouk\ ticket\ benefits\ \(spa\)|zouk\ ticket\ benefit\ sauna|zouk\ ticket\ benefits\ sauna|zouk\ ticket\ benefit\ spa|zouk\ ticket\ benefits\ spa|zouk\ ticket\ benefit\ for\ pets|zouk\ ticket\ benefits\ for\ pets|zouk\ ticket\ benefit\ for\ pet|zouk\ ticket\ benefits\ for\ pet|zouk\ ticket\ benefit\ plus\ perks|zouk\ ticket\ benefits\ plus\ perks|zouk\ ticket\ benefit\ plus\ benefits|zouk\ ticket\ benefits\ plus\ benefits|zouk\ ticket\ benefit\ plus\ extras|zouk\ ticket\ benefits\ plus\ extras|zouk\ ticket\ benefit\ plus\ rewards|zouk\ ticket\ benefits\ plus\ rewards|zouk\ ticket\ benefit\ plus\ bonuses|zouk\ ticket\ benefits\ plus\ bonuses|zouk\ ticket\ benefit\ of\ \$450|zouk\ ticket\ benefits\ of\ \$450|zouk\ ticket\ benefit\ worth\ \$450|zouk\ ticket\ benefits\ worth\ \$450|zouk\ ticket\ benefit\ up\ to\ \$450|zouk\ ticket\ benefits\ up\ to\ \$450|zouk\ ticket\ benefit\ \$450|zouk\ ticket\ benefits\ \$450|zouk\ ticket\ benefit\ of\ \$550|zouk\ ticket\ benefits\ of\ \$550|zouk\ ticket\ benefit\ worth\ \$550|zouk\ ticket\ benefits\ worth\ \$550|zouk\ ticket\ benefit\ up\ to\ \$550|zouk\ ticket\ benefits\ up\ to\ \$550|zouk\ ticket\ benefit\ \$550|zouk\ ticket\ benefits\ \$550|zouk\ ticket\ benefit\ of\ \$350|zouk\ ticket\ benefits\ of\ \$350|zouk\ ticket\ benefit\ worth\ \$350|zouk\ ticket\ benefits\ worth\ \$350|zouk\ ticket\ benefit\ up\ to\ \$350|zouk\ ticket\ benefits\ up\ to\ \$350|zouk\ ticket\ benefit\ \$350|zouk\ ticket\ benefits\ \$350|\$350\ zouk\ ticket\ benefit|\$350\ zouk\ ticket\ benefits|up\ to\ \$350\ zouk\ ticket\ benefit|up\ to\ \$350\ zouk\ ticket\ benefits|zouk\ ticket\ benefit\ of\ \$1050|zouk\ ticket\ benefits\ of\ \$1050|zouk\ ticket\ benefit\ worth\ \$1050|zouk\ ticket\ benefits\ worth\ \$1050|zouk\ ticket\ benefit\ up\ to\ \$1050|zouk\ ticket\ benefits\ up\ to\ \$1050|zouk\ ticket\ benefit\ \$1050|zouk\ ticket\ benefits\ \$1050|\$1050\ zouk\ ticket\ benefit|\$1050\ zouk\ ticket\ benefits|up\ to\ \$1050\ zouk\ ticket\ benefit|up\ to\ \$1050\ zouk\ ticket\ benefits|zouk\ ticket\ benefit\ for\ dogs|zouk\ ticket\ benefits\ for\ dogs|zouk\ ticket\ benefit\ for\ cats|zouk\ ticket\ benefits\ for\ cats|zouk\ ticket\ benefit\ for\ pet\ owners|zouk\ ticket\ benefits\ for\ pet\ owners|zouk\ ticket\ benefit\ \(dogs\)|zouk\ ticket\ benefits\ \(dogs\)|zouk\ ticket\ benefit\ \(cats\)|zouk\ ticket\ benefits\ \(cats\)|zouk\ ticket\ benefit\ 3x\ a\ month|zouk\ ticket\ benefits\ 3x\ a\ month|zouk\ ticket\ benefit\ 3x\ per\ month|zouk\ ticket\ benefits\ 3x\ per\ month|zouk\ ticket\ benefit\ 3x\ monthly|zouk\ ticket\ benefits\ 3x\ monthly|zouk\ ticket\ benefit\ twice\ per\ month|zouk\ ticket\ benefits\ twice\ per\ month|zouk\ ticket\ benefit\ once\ per\ month|zouk\ ticket\ benefits\ once\ per\ month|zouk\ ticket\ benefit\ for\ teams|zouk\ ticket\ benefits\ for\ teams|zouk\ ticket\ benefit\ for\ the\ teams|zouk\ ticket\ benefits\ for\ the\ teams|zouk\ ticket\ benefit\ payment|zouk\ ticket\ benefits\ payment|zouk\ ticket\ benefit\ payments|zouk\ ticket\ benefits\ payments|zouk\ ticket\ benefit\ contribution|zouk\ ticket\ benefits\ contribution|zouk\ ticket\ benefit\ contributions|zouk\ ticket\ benefits\ contributions|zouk\ ticket\ benefit\ program\ \$400|zouk\ ticket\ benefits\ program\ \$400|zouk\ ticket\ benefit\ package\ \$400|zouk\ ticket\ benefits\ package\ \$400|zouk\ ticket\ benefit\ plan\ \$400|zouk\ ticket\ benefits\ plan\ \$400|zouk\ ticket\ benefit\ program\ worth\ \$400|zouk\ ticket\ benefits\ program\ worth\ \$400|zouk\ ticket\ benefit\ package\ worth\ \$400|zouk\ ticket\ benefits\ package\ worth\ \$400|free\ zouk\ ticket\ benefit\ \$400|free\ zouk\ ticket\ benefits\ \$400|zouk\ ticket\ benefit\ for\ staff\?|zouk\ ticket\ benefits\ for\ staff\?|zouk\ ticket\ benefit\ for\ employees\?|zouk\ ticket\ benefits\ for\ employees\?|zouk\ ticket\ benefit\ for\ staff:|zouk\ ticket\ benefits\ for\ staff:|zouk\ ticket\ benefit\ for\ employees:|zouk\ ticket\ benefits\ for\ employees:|zouk\ ticket\ benefit\ for\ team\?|zouk\ ticket\ benefits\ for\ team\?|zouk\ ticket\ benefit\ for\ teams\?|zouk\ ticket\ benefits\ for\ teams\?|zouk\ ticket\ benefits\ for\ directors|zouk\ ticket\ benefits\ on\ joining|the\ zouk\ ticket\ benefits\ for\ employees|zouk\ ticket\ benefits\ package\ provided|zouk\ ticket\ benefits\ for\ gig\ workers|zouk\ ticket\ benefits\ worth\ \$200|zouk\ ticket\ benefits\ program\ on\ site|zouk\ ticket\ benefit\ \$250|zouk\ ticket\ benefit\ for\ ferrets|zouk\ ticket\ benefits\ for\ ferrets|zouk\ ticket\ benefit\ administration|zouk\ ticket\ benefits\ administration|zouk\ ticket\ benefit\ provided\ monthly|zouk\ ticket\ benefits\ provided\ monthly|zouk\ ticket\ benefits\ for\ nurses|zouk\ ticket\ benefits\ for\ drivers|zouk\ ticket\ benefit\ for\ all\ nurses|zouk\ ticket\ benefits\ for\ all\ nurses|zouk\ ticket\ benefit\ of\ \$12345|zouk\ ticket\ benefits\ of\ \$12345|zouk\ ticket\ benefit\ worth\ \$12345|zouk\ ticket\ benefits\ worth\ \$12345|zouk\ ticket\ benefit\ up\ to\ \$12345|zouk\ ticket\ benefits\ up\ to\ \$12345|zouk\ ticket\ benefit\ \$12345|zouk\ ticket\ benefits\ \$12345|\$12345\ zouk\ ticket\ benefit|\$12345\ zouk\ ticket\ benefits|up\ to\ \$12345\ zouk\ ticket\ benefit|up\ to\ \$12345\ zouk\ ticket\ benefits|a\ zouk\-ticket\-benefits|a\ zouk\-ticket\-benefit\ program|a\ zouk\-ticket\-benefits\ program|a\ zouk\-ticket\-benefit\ plan|a\ zouk\-ticket\-benefits\ plan|a\ zouk\-ticket\-benefit\ package|a\ zouk\-ticket\-benefits\ package|the\ zouk\-ticket\-benefit\ program|the\ zouk\-ticket\-benefits\ program|the\ zouk\-ticket\-benefit\ plan|the\ zouk\-ticket\-benefits\ plan|the\ zouk\-ticket\-benefit\ package|the\ zouk\-ticket\-benefits\ package|complimentary\ zouk\ ticket\ benefit\ for\ volunteers|complimentary\ zouk\ ticket\ benefits\ for\ volunteers|complimentary\ zouk\ ticket\ benefit\ for\ dependents|complimentary\ zouk\ ticket\ benefits\ for\ dependents|complimentary\ zouk\ ticket\ benefit\ for\ staff|complimentary\ zouk\ ticket\ benefits\ for\ staff|complimentary\ zouk\ ticket\ benefit\ for\ employees|complimentary\ zouk\ ticket\ benefits\ for\ employees|complimentary\ zouk\-ticket\-benefit|complimentary\ zouk\-ticket\-benefits|yearly\ zouk\ ticket\ benefit\ for\ volunteers|yearly\ zouk\ ticket\ benefits\ for\ volunteers|yearly\ zouk\ ticket\ benefit\ for\ dependents|yearly\ zouk\ ticket\ benefits\ for\ dependents|yearly\ zouk\ ticket\ benefit\ for\ staff|yearly\ zouk\ ticket\ benefits\ for\ staff|yearly\ zouk\ ticket\ benefit\ for\ employees|yearly\ zouk\ ticket\ benefits\ for\ employees|yearly\ zouk\-ticket\-benefit|yearly\ zouk\-ticket\-benefits|zouk\ ticket\ benefit\ for\ all\ volunteers|zouk\ ticket\ benefits\ for\ all\ volunteers|zouk\ ticket\ benefit\ for\ all\ dependents|zouk\ ticket\ benefits\ for\ all\ dependents|zouk\ ticket\ benefit\ program\ for\ volunteers|zouk\ ticket\ benefits\ program\ for\ volunteers|zouk\ ticket\ benefit\ program\ for\ dependents|zouk\ ticket\ benefits\ program\ for\ dependents|zouk\ ticket\ benefit\ plan\ for\ volunteers|zouk\ ticket\ benefits\ plan\ for\ volunteers|zouk\ ticket\ benefit\ plan\ for\ dependents|zouk\ ticket\ benefits\ plan\ for\ dependents|the\ zouk\ ticket\-benefit|free\ zouk\-ticket\-benefit|free\ zouk\-ticket\-benefits|monthly\ zouk\-ticket\-benefit|monthly\ zouk\-ticket\-benefits|our\ zouk\-ticket\-benefit|our\ zouk\-ticket\-benefits|your\ zouk\-ticket\-benefit|your\ zouk\-ticket\-benefits|with\ zouk\-ticket\-benefit|with\ zouk\-ticket\-benefits|includes\ zouk\-ticket\-benefit|includes\ zouk\-ticket\-benefits|includes\ a\ zouk\-ticket\-benefit|includes\ a\ zouk\-ticket\-benefits|includes\ the\ zouk\-ticket\-benefit|includes\ the\ zouk\-ticket\-benefits|with\ a\ zouk\-ticket\-benefit|with\ a\ zouk\-ticket\-benefits|with\ the\ zouk\-ticket\-benefit|with\ the\ zouk\-ticket\-benefits|free\ zouk\ ticket\-benefit|free\ zouk\ ticket\-benefits|monthly\ zouk\ ticket\-benefit|monthly\ zouk\ ticket\-benefits|our\ zouk\ ticket\-benefit|our\ zouk\ ticket\-benefits|zouk\-ticket\-benefit\ program|zouk\-ticket\-benefits\ program|free\ zouk\-ticket\-benefit\ program|monthly\ zouk\-ticket\-benefit\ program|zouk\-ticket\-benefit\ plan|zouk\-ticket\-benefits\ plan|free\ zouk\-ticket\-benefit\ plan|monthly\ zouk\-ticket\-benefit\ plan|zouk\-ticket\-benefit\ package|zouk\-ticket\-benefits\ package|free\ zouk\-ticket\-benefit\ package|monthly\ zouk\-ticket\-benefit\ package|\(zouk\-ticket\-benefit\)|\(zouk\-ticket\-benefits\)|\(zouk\ ticket\ benefits\)|\(zouk\-ticket\ benefit\)|\(zouk\-ticket\ benefits\)|zouk\-ticket\-benefit\.\.\.|zouk\-ticket\-benefits\.\.\.|excellent\ zouk\ ticket\ benefit|excellent\ zouk\ ticket\ benefits|excellent\ zouk\-ticket\-benefit|excellent\ zouk\-ticket\-benefits|generous\ zouk\-ticket\-benefit|generous\ zouk\-ticket\-benefits|a\ generous\ zouk\ ticket\ benefit|a\ generous\ zouk\ ticket\ benefits|a\ generous\ zouk\-ticket\-benefit|a\ generous\ zouk\-ticket\-benefits|the\ generous\ zouk\ ticket\ benefit|the\ generous\ zouk\ ticket\ benefits|the\ generous\ zouk\-ticket\-benefit|the\ generous\ zouk\-ticket\-benefits|great\ zouk\-ticket\-benefit|great\ zouk\-ticket\-benefits|fantastic\ zouk\ ticket\ benefit|fantastic\ zouk\ ticket\ benefits|fantastic\ zouk\-ticket\-benefit|fantastic\ zouk\-ticket\-benefits|amazing\ zouk\-ticket\-benefit|amazing\ zouk\-ticket\-benefits|superb\ zouk\ ticket\ benefit|superb\ zouk\ ticket\ benefits|superb\ zouk\-ticket\-benefit|superb\ zouk\-ticket\-benefits|outstanding\ zouk\-ticket\-benefit|outstanding\ zouk\-ticket\-benefits|incredible\ zouk\ ticket\ benefit|incredible\ zouk\ ticket\ benefits|incredible\ zouk\-ticket\-benefit|incredible\ zouk\-ticket\-benefits|zouk\ ticket\ benefit\ provided\ to\ staff|zouk\ ticket\ benefits\ provided\ to\ staff|zouk\ ticket\ benefit\ provided\ to\ employees|zouk\ ticket\ benefits\ provided\ to\ employees|zouk\ ticket\ benefit\ provided\ to\ all\ staff|zouk\ ticket\ benefits\ provided\ to\ all\ staff|zouk\ ticket\ benefit\ provided\ to\ all\ employees|zouk\ ticket\ benefits\ provided\ to\ all\ employees|zouk\ ticket\ benefit\ on\ offer|zouk\ ticket\ benefits\ on\ offer|zouk\ ticket\ benefit\ after\ 30\ days|zouk\ ticket\ benefits\ after\ 30\ days|zouk\ ticket\ benefit\ after\ 60\ days|zouk\ ticket\ benefits\ after\ 60\ days|zouk\ ticket\ benefit\ after\ 90\ days|zouk\ ticket\ benefits\ after\ 90\ days|zouk\ ticket\ benefit\ after\ 3\ months|zouk\ ticket\ benefits\ after\ 3\ months|zouk\ ticket\ benefit\ after\ six\ months|zouk\ ticket\ benefits\ after\ six\ months|zouk\ ticket\ benefits\ worth\ \$500|zouk\ ticket\ benefits\ worth\ \$100|zouk\ ticket\ benefit\ valued\ at\ \$500|zouk\ ticket\ benefits\ valued\ at\ \$500|zouk\ ticket\ benefit\ worth\ 500|zouk\ ticket\ benefits\ worth\ 500|zouk\ ticket\ benefit\ worth\ 500\ dollars|zouk\ ticket\ benefits\ worth\ 500\ dollars|a\ zouk\ ticket\ benefit\ on\ offer|the\ zouk\ ticket\ benefit\ on\ offer|zouk﻿ticket﻿benefit|zouk﻿ticket﻿benefits|zouk\ ticket﻿benefit|zouk\ ticket﻿benefits|zouk﻿ticket\ benefit|plus\ a\ zouk\ ticket\ benefit|plus\ a\ zouk\ ticket\ benefits|plus\ a\ zouk\-ticket\-benefit|plus\ a\ zouk\-ticket\-benefits|also\ a\ zouk\ ticket\ benefit|also\ a\ zouk\ ticket\ benefits|also\ a\ zouk\-ticket\-benefit|also\ a\ zouk\-ticket\-benefits|plus\ the\ zouk\ ticket\ benefit|plus\ the\ zouk\ ticket\ benefits|plus\ the\ zouk\-ticket\-benefit|plus\ the\ zouk\-ticket\-benefits|also\ the\ zouk\ ticket\ benefit|also\ the\ zouk\ ticket\ benefits|also\ the\ zouk\-ticket\-benefit|also\ the\ zouk\-ticket\-benefits|plus\ zouk\-ticket\-benefit|plus\ zouk\-ticket\-benefits|also\ zouk\-ticket\-benefit|also\ zouk\-ticket\-benefits|zouk\ ticket\ benefit\ worth\ up\ to\ \$500|zouk\ ticket\ benefits\ worth\ up\ to\ \$500|zouk\ ticket\ benefit\ worth\ up\ to\ \$100|zouk\ ticket\ benefits\ worth\ up\ to\ \$100|zouk\ ticket\ benefit\ worth\ up\ to\ \$250|zouk\ ticket\ benefits\ worth\ up\ to\ \$250|zouk\ ticket\ benefit\ worth\ up\ to\ \$1000|zouk\ ticket\ benefits\ worth\ up\ to\ \$1000|zouk\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|zouk\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|zouk\ ticket\ benefit\ on\ offer\ now|zouk\ ticket\ benefits\ on\ offer\ now|zouk\ ticket\ benefit\ after\ three\ months|zouk\ ticket\ benefits\ after\ three\ months|zouk\ ticket\ benefit\ after\ 6\ months|zouk\ ticket\ benefits\ after\ 6\ months|zouk\ ticket\ benefit\ after\ one\ year|zouk\ ticket\ benefits\ after\ one\ year|zouk\ ticket\ benefit\ after\ 1\ year|zouk\ ticket\ benefits\ after\ 1\ year|zouk\ ticket\ benefit\ after\ 12\ months|zouk\ ticket\ benefits\ after\ 12\ months|zouk\ ticket\ benefit\ from\ day\ 1|zouk\ ticket\ benefits\ from\ day\ 1|zouk\ ticket\ benefit\ starting\ day\ one|zouk\ ticket\ benefits\ starting\ day\ one|zouk\ ticket\ benefit\ after\ 90\ days\ of\ employment|zouk\ ticket\ benefits\ after\ 90\ days\ of\ employment|zouk\ ticket\ benefit\ provided\ to\ all\ team\ members|zouk\ ticket\ benefits\ provided\ to\ all\ team\ members|zouk\ ticket\ benefits\ for\ all\ team\ members|a\ zouk\ ticket\ benefit\ worth\ \$500|the\ zouk\ ticket\ benefit\ worth\ \$500|a\ zouk\ ticket\ benefits\ on\ offer|the\ zouk\ ticket\ benefits\ on\ offer|a\ zouk\ ticket\ benefit\ on\ offer\ now|the\ zouk\ ticket\ benefit\ on\ offer\ now|plus\ a\ zouk\ ticket\ benefit\ program|also\ a\ zouk\ ticket\ benefit\ program|zouk\ ticket\ benefit\ program\ on\ offer|zouk\ ticket\ benefits\ program\ on\ offer|zouk\ ticket\ benefit\ perk\ on\ offer|zouk\ ticket\ benefits\ perk\ on\ offer|zouk\ ticket\ benefit\ etc|zouk\ ticket\ benefits\ etc|zouk\ ticket\ benefit\ etc\.|zouk\ ticket\ benefits\ etc\.|zouk\ ticket\ benefit\ provided!|zouk\ ticket\ benefits\ provided!|zouk\ ticket\ benefit\ as\ standard|zouk\ ticket\ benefits\ as\ standard|zouk\ ticket\ benefit\ included\ now|zouk\ ticket\ benefits\ included\ now|zouk\ ticket\ benefit\ included\ daily|zouk\ ticket\ benefits\ included\ daily|zouk\ ticket\ benefit\ included\ weekly|zouk\ ticket\ benefits\ included\ weekly|zouk\ ticket\ benefit\ included\ monthly|zouk\ ticket\ benefits\ included\ monthly|zouk\ ticket\ benefit\ included\ today|zouk\ ticket\ benefits\ included\ today|zouk\ ticket\ benefit\ provided\ now|zouk\ ticket\ benefits\ provided\ now|zouk\ ticket\ benefit\ provided\ daily|zouk\ ticket\ benefits\ provided\ daily|zouk\ ticket\ benefit\ provided\ today|zouk\ ticket\ benefits\ provided\ today|a\ zouk\ ticket\ benefit!|a\ zouk\ ticket\ benefits!|the\ zouk\ ticket\ benefit!|a\ zouk\ ticket\ benefit\ included\ now|the\ zouk\ ticket\ benefit\ included\ now|a\ zouk\ ticket\ benefit\ etc|the\ zouk\ ticket\ benefit\ etc|zouk\-ticket\-benefit\ etc|zouk\-ticket\-benefits\ etc|zouk\-ticket\-benefit\ included\ now|zouk\-ticket\-benefits\ included\ now)[.!)]?$/.test(x));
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
