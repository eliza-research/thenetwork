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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:diving\ credit\ benefit|diving\ credit\ benefit\ program|diving\ credit\ provided\ benefit|diving\ credit\ allowance\ benefit|diving\ credit\ stipend\ benefit|diving\ credit\ coverage\ benefit|diving\ credit\ perk\ benefit\ program|diving\ credit\ access\ benefit\ program|diving\ credit\ benefit\ provided|employee\ diving\ credit\ benefit|diving\ credit\ benefit\ program\ provided|diving\ credit\ benefits|diving\ credit\ benefit\ included|diving\ credit\ benefit\ package|includes\ diving\ credit\ benefit|free\ diving\ credit\ benefit|diving\ credit\ benefit\-program|diving\-credit\ benefit\-program|diving\ credit\ benefit\ plan|diving\ credit\ benefit\ offered|diving\ credit\ benefits\ program|diving\ credit\-benefit|diving\-credit\ benefit|diving\-credit\-benefit|diving\ credit\-benefit\ program|diving\ credit\ benefits\ package|employee\ diving\ credit\ benefits|diving\ credit\ benefits\ included|diving\-credit\ benefits|diving\ credit\ benefits\ plan|diving\ credit\ benefits\ offered|includes\ diving\ credit\ benefits|free\ diving\ credit\ benefits|a\ diving\ credit\ benefit|the\ diving\ credit\ benefit|\(diving\ credit\ benefit\)|diving\ credit\ benefit\?|diving\ credit\ benefit:|diving\ credit\ benefits\ program\ provided|diving–credit\ benefit|a\ diving\ credit\ benefits|the\ diving\ credit\ benefits|free\ diving\ credit\ benefits\ program|includes\ diving\ credit\ benefit\ program|free\ diving\ credit\ benefit\ program|diving\ credit\ benefit\ available|diving\ credit\ benefits\ available|employee\ diving\ credit\ benefits\ program|our\ diving\ credit\ benefit|with\ diving\ credit\ benefit|diving\ credit–benefit|diving\ credit\ benefit\ for\ employees|diving\ credit\ benefits\ for\ employees|diving\ credit\ benefit\ for\ all\ employees|diving\ credit\ benefits\ for\ all\ employees|diving\ credit\ benefit\ for\ staff|diving\ credit\ benefits\ for\ staff|diving\ credit\ benefit\ for\ all\ staff|diving\ credit\ benefits\ for\ all\ staff|diving—credit\ benefit|diving\ credit—benefit|diving—credit\ benefits|diving\ credit—benefits|diving–credit\ benefits|diving\ credit–benefits|diving\ credit\-benefits|diving\-credit\-benefits|diving\ credit\-benefits\ program|diving\-credit\ benefits\ program|diving\-credit\ benefit\ program|diving\-credit\ benefit\ plan|diving\-credit\ benefits\ plan|diving\ credit\ benefit\ programs|diving\ credit\ benefits\ programs|diving\ credit\ benefits\-program|diving–credit\ benefit\ program|diving—credit\ benefit\ program|a\ diving\ credit\ benefit\ program|the\ diving\ credit\ benefit\ program|a\ diving\ credit\ benefits\ program|diving–credit–benefit|diving–credit–benefits|diving—credit—benefit|diving\ credit\ benefit\ for\ team|diving\ credit\ benefits\ for\ team|diving\ credit\ benefit\ for\ the\ team|diving\ credit\ benefits\ for\ the\ team|including\ diving\ credit\ benefit|including\ diving\ credit\ benefits|includes\ a\ diving\ credit\ benefit|includes\ the\ diving\ credit\ benefit|including\ a\ diving\ credit\ benefit|including\ the\ diving\ credit\ benefit|your\ diving\ credit\ benefit|diving\ credit\ benefit\ packages|diving\ credit\ benefit\ plans|diving\ credit\ benefits\ packages|diving\ credit\ benefits\ plans|diving\ credit\ benefit\ for\ everyone|diving\ credit\ benefits\ for\ everyone|diving\ credit\ benefit\ for\ members|diving\ credit\ benefit\ for\ workers|diving—credit—benefits|diving\ credit\ benefit\ for\ team\ members|diving\ credit\ benefits\ for\ team\ members|diving\ credit\ benefit\ for\ colleagues|diving\ credit\ benefits\ for\ colleagues|diving\ credit\ benefit\ for\ teammates|diving\ credit\ benefits\ for\ teammates|diving\ credit\ benefits\ for\ workers|diving\ credit\ benefit\ for\ all\ workers|diving\ credit\ benefit\ for\ personnel|diving\ credit\ benefits\ for\ personnel|diving\ credit\ benefits\ for\ all\ workers|diving\ credit\ benefit\ for\ all\ colleagues|diving\ credit\ benefit\ for\ all\ teammates|diving\ credit\ benefits\ for\ all\ teammates|diving\ credit\ benefit\ for\ all\ personnel|diving\ credit\ benefits\ for\ all\ personnel|diving\ credit\ benefits\ for\ all\ members|diving\ credit\ benefit\ for\ all\ members|diving\ credit\ benefit\ program\ for\ employees|diving\ credit\ benefits\ program\ for\ employees|diving\ credit\ benefit\ plan\ for\ staff|diving\ credit\ benefits\ plan\ for\ staff|diving\ credit\ benefit\ program\ for\ staff|diving\ credit\ benefit\ plan\ for\ employees|diving\ credit\ benefits\ program\ for\ staff|diving\ credit\ benefits\ plan\ for\ employees|diving\ credit\ benefit\ for\ our\ staff|diving\ credit\ benefits\ for\ our\ staff|diving\ credit\ benefit\ for\ our\ team|diving\ credit\ benefits\ for\ our\ team|diving\ credit\ benefit\ for\ our\ employees|employee\ diving\ credit\ benefit\ program|employee\ diving\ credit\ benefit\ plan|employees\ diving\ credit\ benefit\ program|staff\ diving\ credit\ benefit\ program|monthly\ diving\ credit\ benefit|monthly\ diving\ credit\ benefits|monthly\ diving\ credit\ benefit\ program|monthly\ diving\ credit\ benefits\ program|monthly\ diving\ credit\ benefit\ plan|monthly\ diving\ credit\ benefits\ plan|free\ diving\ credit\ benefit\ plan|free\ diving\ credit\ benefits\ plan|diving\ credit\ benefit\ plan\ provided|diving\ credit\ benefits\ plan\ provided|diving\ credit\ benefit\ package\ provided|our\ diving\ credit\ benefits|diving\-credit\ benefit\ for\ staff|diving\-credit\ benefits\ for\ staff|diving\-credit\ benefit\ for\ employees|diving\-credit\ benefit\ for\ team|diving\-credit\ benefit\ for\ all\ employees|diving\-credit\ benefit\ for\ all\ staff|diving\ credit\ benefit\ for\ contractors|diving\ credit\ benefits\ for\ contractors|diving\ credit\ benefit\ scheme|diving\ credit\ benefits\ scheme|a\ diving\-credit\-benefit|a\ diving\-credit\ benefit|a\ diving\ credit\-benefit|the\ diving\-credit\-benefit|the\ diving\-credit\ benefits|the\ diving\ credit\-benefits|the\ diving\-credit\-benefits|diving\-credit\ benefits\ programs|diving\-credit\-benefits\ programs|diving\ credit\-benefits\ programs|annual\ diving\ credit\ benefit|annual\ diving\ credit\ benefits|annual\ diving\ credit\ benefit\ program|annual\ diving\ credit\ benefit\ plan|diving\ credit\ benefit\ for\ interns|diving\ credit\ benefits\ for\ interns|diving\ credit\ benefit\ program\ for\ interns|generous\ diving\ credit\ benefit|generous\ diving\ credit\ benefits|diving\ credit\ benefit\ for\ you|diving\ credit\ benefits\ for\ you|with\ a\ diving\ credit\ benefit|with\ a\ diving\ credit\ benefits|diving\ credit\ benefit\ program\ for\ team|diving\ credit\ benefits\ program\ for\ team|diving\ credit\ benefit\ plan\ for\ team|diving\ credit\ benefits\ plan\ for\ team|diving\ credit\ benefit\ program\ for\ the\ team|diving\ credit\ benefit\ plan\ for\ the\ team|diving\ credit\ benefit\ program\ for\ our\ team|diving\ credit\ benefit\ plan\ for\ our\ team|diving\ credit\ benefit\ package\ for\ team|diving\ credit\ benefits\ package\ for\ team|diving\ credit\ benefit\ programs\ for\ team|diving\ credit\ benefit\ plans\ for\ team|diving\ credit\ benefit\ for\ new\ hires|diving\ credit\ benefits\ for\ new\ hires|diving\ credit\ benefit\ program\ for\ new\ hires|quarterly\ diving\ credit\ benefit|quarterly\ diving\ credit\ benefits|quarterly\ diving\ credit\ benefit\ program|quarterly\ diving\ credit\ benefit\ plan|diving\ credits\ benefit|diving\ credits\ benefits|diving\ credit\ benefit\ monthly|diving\ credit\ benefits\ monthly|wellness\ diving\ credit\ benefit|diving\ credit\ benefit\.\.\.|diving\ credit\ benefit\ program\ for\ all\ employees|diving\ credit\ benefit\ plan\ for\ all\ staff|diving\ credit\ benefit\ package\ for\ employees|diving\ credit\ benefit\ program\ for\ contractors|diving\ credit\ benefit\ scheme\ for\ employees|diving\ credit\ benefit\ for\ all\ team\ members|diving\ credit\ benefit\ available\ for\ employees|diving\ credit\ benefit\ included\ for\ staff|diving\ credit\ benefit\ stipend|diving\ credit\ benefit\ of\ \$100|diving\ credit\ benefits\ program\ for\ all\ employees|diving\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ diving\ credit\ benefit|free\ monthly\ diving\ credit\ benefits|monthly\ free\ diving\ credit\ benefit|free\ weekly\ diving\ credit\ benefit|free\ annual\ diving\ credit\ benefit|free\ quarterly\ diving\ credit\ benefit|weekly\ diving\ credit\ benefit|weekly\ diving\ credit\ benefits|daily\ diving\ credit\ benefit|daily\ diving\ credit\ benefits|generous\ diving\ credit\ benefit\ program|generous\ diving\ credit\ benefits\ program|generous\ diving\ credit\ benefit\ plan|generous\ diving\ credit\ benefit\ package|monthly\ diving\ credit\ benefit\ package|monthly\ diving\ credit\ benefits\ package|annual\ diving\ credit\ benefit\ package|quarterly\ diving\ credit\ benefit\ package|weekly\ diving\ credit\ benefit\ package|monthly\ diving\ credit\ stipend\ benefit|diving\ credit\ benefit\ entitlement|diving\ credit\ benefits\ entitlement|diving\ credit\ benefit\ offer|diving\ credit\ benefits\ offer|diving\ credit\ benefit\ perk|diving\ credit\ benefits\ perk|diving\ credit\ benefit\ available\ for\ staff|diving\ credit\ benefit\ \(included\)|diving\ credit\ benefits\ \(included\)|free\ diving\ credit\ benefit\ for\ staff|free\ diving\ credit\ benefits\ for\ staff|free\ diving\ credit\ benefit\ for\ employees|free\ diving\ credit\ benefits\ for\ employees|free\ diving\ credit\ benefit\ for\ team|free\ diving\ credit\ benefit\ for\ all\ staff|free\ diving\ credit\ benefit\ for\ our\ staff|free\ diving\ credit\ benefit\ for\ our\ team|our\ diving\ credit\ benefit\ program|our\ diving\ credit\ benefits\ program|our\ diving\ credit\ benefit\ plan|our\ diving\ credit\ benefits\ plan|our\ diving\ credit\ benefit\ package|our\ diving\ credit\ benefits\ package|your\ diving\ credit\ benefit\ program|your\ diving\ credit\ benefit\ plan|diving\ credit\ benefit\ for\ remote\ staff|diving\ credit\ benefits\ for\ remote\ staff|diving\ credit\ benefit\ for\ remote\ employees|diving\ credit\ benefits\ for\ remote\ employees|diving\ credit\ benefit\ for\ remote\ team|diving\ credit\ benefit\ for\ remote\ workers|diving\ credit\ benefit\ for\ remote\ team\ members|remote\ diving\ credit\ benefit|remote\ diving\ credit\ benefits|remote\ diving\ credit\ benefit\ program|diving\ credit\ benefit\ for\ hybrid\ staff|diving\ credit\ benefit\ for\ hybrid\ employees|hybrid\ diving\ credit\ benefit|diving\ credit\ benefit\ for\ on\-site\ staff|staff\ diving\ credit\ benefit|staff\ diving\ credit\ benefits|diving\ credit\ benefit\ schemes|diving\ credit\ benefits\ schemes|diving\ credit\ benefit\ of\ \$50|diving\ credit\ benefits\ of\ \$50|diving\ credit\ benefit\ of\ \$25|diving\ credit\ benefit\ of\ \$200|monthly\ free\ diving\ credit\ benefits|free\ monthly\ diving\ credit\ benefit\ program|with\ diving\ credit\ benefits|with\ the\ diving\ credit\ benefit|with\ the\ diving\ credit\ benefits|our\ diving\ credit\ benefit\ for\ staff|our\ diving\ credit\ benefits\ for\ staff|our\ diving\ credit\ benefit\ for\ employees|our\ diving\ credit\ benefit\ for\ team|your\ diving\ credit\ benefit\ for\ staff|diving\ credit\ benefits\ provided|diving\ credit\ benefit\ provided\ for\ staff|weekly\ diving\ credit\ benefit\ program|weekly\ diving\ credit\ benefits\ program|weekly\ diving\ credit\ benefit\ plan|daily\ diving\ credit\ benefit\ program|diving\ credit\ benefit\ for\ part\-timers|diving\ credit\ benefits\ for\ part\-timers|diving\ credit\ benefit\ for\ part\-time\ staff|diving\ credit\ benefit\ for\ full\-time\ staff|complimentary\ diving\ credit\ benefit|complimentary\ diving\ credit\ benefits|diving\ credit\ benefit\ for\ vendors|diving\ credit\ benefits\ for\ vendors|diving\ credit\ benefit\ onsite|diving\ credit\ benefits\ onsite|diving\ credit\ benefit\ on\-site|diving\ credit\ benefit\ for\ seasonal\ staff|diving\ credit\ benefits\ for\ seasonal\ staff|diving\ credit\ benefit\ for\ temporary\ staff|diving\ credit\ benefits\ for\ temporary\ staff|diving\ credit\ benefit\ for\ contract\ staff|diving\ credit\ benefits\ for\ contract\ staff|diving\ credit\ benefits\ for\ on\-site\ staff|diving\ credit\ benefits\ for\ on\-site\ employees|diving\ credit\ benefits\ for\ hybrid\ staff|diving\ credit\ benefits\ for\ hybrid\ employees|diving\ credit\ benefit\ for\ hybrid\ team|diving\ credit\ benefits\ for\ hybrid\ team|diving\ credit\ benefits\ for\ remote\ workers|diving\ credit\ benefit\ for\ on\-site\ team|diving\ credit\ benefits\ for\ on\-site\ team|diving\ credit\ benefit\ for\ on\-site\ workers|diving\ credit\ benefits\ for\ on\-site\ workers|diving\ credit\ benefit\ included\ for\ everyone|diving\ credit\ benefits\ included\ for\ everyone|diving\ credit\ benefit\ \(free\)|diving\ credit\ benefits\ \(free\)|diving\ credit\ benefit\ for\ seasonal\ employees|diving\ credit\ benefit\ for\ temporary\ employees|seasonal\ diving\ credit\ benefit|temporary\ diving\ credit\ benefit|diving\ credit\ benefit\ for\ seasonal\ workers|diving\ credit\ benefits\ for\ seasonal\ workers|diving\ credit\ benefit\ for\ contract\ workers|diving\ credit\ benefits\ for\ contract\ workers|diving\ credit\ benefit\ for\ hybrid\ workers|diving\ credit\ benefits\ for\ hybrid\ workers|diving\ credit\ benefit\ options|diving\ credit\ benefits\ options|diving\ credit\ benefit\ option|diving\ credit\ benefit\ for\ volunteers|diving\ credit\ benefits\ for\ volunteers|diving\ credit\ benefits\?|diving\ credit\ benefits:|diving\ credit\ benefits\.|diving\ credit\ benefits!|diving\ credit\ benefits\)|diving\ credit\ benefit\ included\ for\ all|employees\ diving\ credit\ benefit|employees\ diving\ credit\ benefits|a\ diving\ credit\ benefit\ for\ employees|a\ diving\ credit\ benefit\ for\ staff|the\ diving\ credit\ benefit\ for\ employees|the\ diving\ credit\ benefit\ for\ staff|diving\ credit\ benefit\ for\ the\ whole\ team|diving\ credit\ benefits\ for\ the\ whole\ team|diving\ credit\ benefit\ for\ everybody|diving\ credit\ benefits\ for\ everybody|paid\ diving\ credit\ benefit|paid\ diving\ credit\ benefits|diving\ credit\ benefit\ reimbursement|diving\ credit\ benefits\ reimbursement|diving\ credit\ benefit\ for\ new\ staff|diving\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ diving\ credit\ benefit|includes\ generous\ diving\ credit\ benefit|diving\ credit\ benefit\ for\ new\ employees|diving\ credit\ benefits\ for\ new\ employees|diving\ credit\ benefit\ for\ all|diving\ credit\ benefits\ for\ all|diving\ credit\ benefit\ for\ the\ staff|diving\ credit\ benefits\ for\ the\ staff|diving\ credit\ benefit\ for\ the\ employees|diving\ credit\ benefits\ for\ the\ employees|diving\ credit\ benefit\ for\ people|diving\ credit\ benefits\ for\ people|diving\ credit\ benefit\ for\ the\ office|diving\ credit\ benefits\ for\ the\ office|offers\ diving\ credit\ benefit|offers\ diving\ credit\ benefits|diving\ credit\ benefit\ at\ no\ cost|diving\ credit\ benefits\ at\ no\ cost|diving\ credit\ benefit\ annually|diving\ credit\ benefits\ annually|diving\ credit\ benefit\ yearly|diving\ credit\ benefits\ yearly|diving\ credit\ benefit\ for\ staff\ members|diving\ credit\ benefits\ for\ staff\ members|diving\ credit\ benefit\ of\ \$75|diving\ credit\ benefit\ of\ \$150|diving\ credit\ benefit\ of\ \$1000|yearly\ diving\ credit\ benefit|yearly\ diving\ credit\ benefits|we\ offer\ a\ diving\ credit\ benefit|we\ offer\ diving\ credit\ benefit|diving\ credit\ benefit\ applies|diving\ credit\ benefits\ apply|diving\ credit\ benefit\ eligibility|diving\ credit\ benefits\ eligibility|diving\ credit\ benefit\ for\ freelancers|diving\ credit\ benefits\ for\ freelancers|diving\ credit\ benefit\ for\ gig\ workers|diving\ credit\ benefit\ for\ shift\ workers|diving\ credit\ benefit\ for\ night\ staff|diving\ credit\ benefit\ for\ weekend\ staff|diving\ credit\ benefit\ for\ hourly\ staff|diving\ credit\ benefit\ for\ managers|diving\ credit\ benefit\ for\ directors|diving\ credit\ benefit\ for\ drivers|diving\ credit\ benefit\ for\ nurses|diving\ credit\ benefit\ for\ trainees|diving\ credit\ benefit\ for\ part\-time\ workers|diving\ credit\ benefits\ for\ part\-time\ workers|diving\ credit\ benefit\ for\ full\-time\ workers|diving\ credit\ benefits\ for\ full\-time\ workers|diving\ credit\ benefit\ for\ our\ contractors|diving\ credit\ benefits\ for\ our\ contractors|diving\ credit\ benefit\ of\ \$250|diving\ credit\ benefit\ of\ \$300|diving\ credit\ benefit\ worth\ \$100|diving\ credit\ benefit\ worth\ \$500|diving\ credit\ benefit\ up\ to\ \$100|diving\ credit\ benefits\ up\ to\ \$100|diving\ credit\ benefit\ \(monthly\)|diving\ credit\ benefits\ \(monthly\)|diving\ credit\ benefit\ \(remote\)|diving\ credit\ benefit\ \(for\ employees\)|diving\ credit\ benefit\ subsidy|diving\ credit\ benefit\ discount|diving\ credit\ benefit\ voucher|subsidized\ diving\ credit\ benefit|subsidized\ diving\ credit\ benefits|company\ diving\ credit\ benefit|company\ diving\ credit\ benefits|diving\ credit\ benefit\ –\ program|diving\ credit\ benefit\ –\ included|diving\ credit\ benefit!!|diving\ credit\ benefits!!|diving\ credit\ benefit!\?|diving\ credit\ benefit\ for\ students|diving\ credit\ benefits\ for\ students|diving\ credit\ benefit\ for\ learners|diving\ credit\ benefits\ for\ learners|diving\ credit\ benefit\ for\ pupils|diving\ credit\ benefit\ for\ teachers|diving\ credit\ benefit\ for\ parents|diving\ credit\ benefit\ for\ graduates|diving\ credit\ benefit\ for\ alumni|diving\ credit\ benefit\ for\ a\ student|student\ diving\ credit\ benefit|student\ diving\ credit\ benefits|diving\ credit\ benefit\ credit|diving\ credit\ benefits\ credit|diving\ credit\ benefit\ credits|diving\ credit\ benefit\ worth\ \$250|diving\ credit\ benefits\ worth\ \$250|diving\ credit\ benefit\ worth\ \$50|diving\ credit\ benefit\ worth\ \$200|diving\ credit\ benefit\ worth\ \$75|diving\ credit\ benefit\ worth\ \$150|diving\ credit\ benefit\ of\ \$500|diving\ credit\ benefits\ of\ \$500|diving\ credit\ benefit\ up\ to\ \$250|diving\ credit\ benefits\ up\ to\ \$250|diving\ credit\ benefit\ allowance|diving\ credit\ benefits\ allowance|diving\ credit\ benefit\ cashback|diving\ credit\ benefit\ rebate|diving\ credit\ benefit\ refund|diving\ credit\ benefit\-programs|diving\ credit\ benefits\-programs|diving\ credit\ benefit\-plans|diving\ credit\ benefit\-packages|diving\ credit\ benefit–program|diving\ credit\ benefit–programs|diving\ credit\ benefit–plan|diving\ credit\ benefit–plans|diving\ credit\ benefit–package|diving\ credit\ benefit–packages|diving\ credit\ benefits–program|diving\ credit\ benefits–programs|diving\ credit\ benefit—program|diving\ credit\ benefit—programs|diving\ credit\ benefit—plan|diving\ credit\ benefit—package|diving\ credit\ benefit\ \(staff\)|diving\ credit\ benefits\ \(staff\)|diving\ credit\ benefit\ \(employees\)|diving\ credit\ benefit\ \(team\)|diving\ credit\ benefit\ \(all\ staff\)|diving\ credit\ benefit\ \(everyone\)|diving\ credit\ benefit\ \(for\ staff\)|no\ diving\ credit\ benefit|no\ diving\ credit\ benefits|diving\ credit\ benefit\ policy|diving\ credit\ benefits\ policy|diving\ credit\ benefit\ policies|diving\ credit\ benefits–plan|diving\ credit\ benefits–plans|diving\ credit\ benefits–package|diving\ credit\ benefits–packages|diving\ credit\ benefits—program|diving\ credit\ benefits—programs|diving\ credit\ benefits—plan|diving\ credit\ benefits—plans|diving\ credit\ benefits—package|diving\ credit\ benefits—packages|diving\ credit\ benefit—plans|diving\ credit\ benefit—packages|diving\ credit\ benefit\-perk|diving\ credit\ benefit\-perks|diving\ credit\ benefits\-perk|diving\ credit\ benefit\-scheme|diving\ credit\ benefit\-schemes|diving\ credit\ benefit\-option|diving\ credit\ benefit\-options|diving\ credit\ benefit\-policy|diving\ credit\ benefit\-policies|diving\ credit\ benefit\-entitlement|diving\ credit\ benefit\-reimbursement|diving\ credit\ benefit\-stipend|diving\ credit\ benefit\-allowance|a\ diving\ credit\ benefit\ plan|a\ diving\ credit\ benefit\ plans|a\ diving\ credit\ benefit\ package|a\ diving\ credit\ benefit\ packages|a\ diving\ credit\ benefits\ plan|a\ diving\ credit\ benefits\ package|a\ diving\ credit\ benefit\ perk|a\ diving\ credit\ benefit\ scheme|a\ diving\ credit\ benefit\ policy|the\ diving\ credit\ benefit\ plan|the\ diving\ credit\ benefit\ package|the\ diving\ credit\ benefits\ plan|the\ diving\ credit\ benefits\ package|the\ diving\ credit\ benefit\ perk|the\ diving\ credit\ benefit\ scheme|diving\ credit\ benefit\ today|diving\ credit\ benefits\ today|diving\ credit\ benefit\ now|diving\ credit\ benefits\ now|diving\ credit\ benefit\ plan\ today|diving\ credit\ benefit\ program\ today|diving\ credit\ benefit\ of\ \$400|diving\ credit\ benefits\ of\ \$400|diving\ credit\ benefit\ worth\ \$400|diving\ credit\ benefits\ worth\ \$400|diving\ credit\ benefit\ up\ to\ \$400|diving\ credit\ benefits\ up\ to\ \$400|diving\ credit\ benefit\ of\ \$600|diving\ credit\ benefits\ of\ \$600|diving\ credit\ benefit\ worth\ \$600|diving\ credit\ benefits\ worth\ \$600|diving\ credit\ benefit\ up\ to\ \$600|diving\ credit\ benefits\ up\ to\ \$600|diving\ credit\ benefit\ of\ \$800|diving\ credit\ benefits\ of\ \$800|diving\ credit\ benefit\ worth\ \$800|diving\ credit\ benefits\ worth\ \$800|diving\ credit\ benefit\ up\ to\ \$800|diving\ credit\ benefits\ up\ to\ \$800|diving\ credit\ benefit\ for\ dads|diving\ credit\ benefits\ for\ dads|diving\ credit\ benefit\ for\ fathers|diving\ credit\ benefits\ for\ fathers|diving\ credit\ benefits\ for\ parents|diving\ credit\ benefit\ for\ crew|diving\ credit\ benefits\ for\ crew|diving\ credit\ benefit\ for\ aides|diving\ credit\ benefits\ for\ aides|diving\ credit\ benefit\ for\ temps|diving\ credit\ benefits\ for\ temps|diving\ credit\ benefit\ for\ helpers|diving\ credit\ benefits\ for\ helpers|diving\ credit\ benefit\ for\ apprentices|diving\ credit\ benefits\ for\ apprentices|diving\ credit\ benefit\ for\ applicants|diving\ credit\ benefits\ for\ applicants|diving\ credit\ benefit\ for\ candidates|diving\ credit\ benefits\ for\ candidates|diving\ credit\ benefit\ for\ executives|diving\ credit\ benefits\ for\ executives|diving\ credit\ benefit\ bonus|diving\ credit\ benefits\ bonus|diving\ credit\ benefit\ grant|diving\ credit\ benefits\ grant|diving\ credit\ benefit\ points|diving\ credit\ benefits\ points|diving\ credit\ benefit\ reward|diving\ credit\ benefits\ reward|diving\ credit\ benefit\ coverage|diving\ credit\ benefits\ coverage|diving\ credit\ benefit\ fund|diving\ credit\ benefits\ fund|diving\ credit\ benefit\ support|diving\ credit\ benefits\ support|additional\ diving\ credit\ benefit|additional\ diving\ credit\ benefits|extra\ diving\ credit\ benefit|extra\ diving\ credit\ benefits|diving\ credit\ benefit\ \$400|diving\ credit\ benefits\ \$400|diving\ credit\ benefit\ \$600|diving\ credit\ benefits\ \$600|diving\ credit\ benefit\ \$800|diving\ credit\ benefits\ \$800|diving\ credit\ benefit\ \$900|diving\ credit\ benefits\ \$900|diving\ credit\ benefit\ of\ \$900|diving\ credit\ benefits\ of\ \$900|diving\ credit\ benefit\ worth\ \$900|diving\ credit\ benefits\ worth\ \$900|diving\ credit\ benefit\ up\ to\ \$900|diving\ credit\ benefits\ up\ to\ \$900|diving\ credit\ benefit\ for\ moms|diving\ credit\ benefits\ for\ moms|diving\ credit\ benefit\ for\ mothers|diving\ credit\ benefits\ for\ mothers|diving\ credit\ benefit\ for\ kids|diving\ credit\ benefits\ for\ kids|diving\ credit\ benefit\ for\ children|diving\ credit\ benefits\ for\ children|diving\ credit\ benefit\ for\ seniors|diving\ credit\ benefits\ for\ seniors|diving\ credit\ benefit\ for\ retirees|diving\ credit\ benefits\ for\ retirees|diving\ credit\ benefit\ for\ veterans|diving\ credit\ benefits\ for\ veterans|diving\ credit\ benefit\ for\ spouses|diving\ credit\ benefits\ for\ spouses|diving\ credit\ benefit\ for\ partners|diving\ credit\ benefits\ for\ partners|diving\ credit\ benefit\ for\ families|diving\ credit\ benefits\ for\ families|diving\ credit\ benefit\ for\ dependents|diving\ credit\ benefits\ for\ dependents|diving\ credit\ benefit\ card|diving\ credit\ benefits\ card|diving\ credit\ benefit\ pass|diving\ credit\ benefits\ pass|diving\ credit\ benefit\ access|diving\ credit\ benefits\ access|diving\ credit\ benefit\ entry|diving\ credit\ benefits\ entry|diving\ credit\ benefit\ \$1000|diving\ credit\ benefits\ \$1000|diving\ credit\ benefit\ worth\ \$1000|diving\ credit\ benefits\ worth\ \$1000|diving\ credit\ benefit\ up\ to\ \$1000|diving\ credit\ benefits\ up\ to\ \$1000|diving\ credit\ benefit\ \$125|diving\ credit\ benefits\ \$125|diving\ credit\ benefit\ \$175|diving\ credit\ benefits\ \$175|diving\ credit\ benefit\ for\ grandparents|diving\ credit\ benefits\ for\ grandparents|diving\ credit\ benefit\ for\ toddlers|diving\ credit\ benefits\ for\ toddlers|diving\ credit\ benefit\ for\ infants|diving\ credit\ benefits\ for\ infants|diving\ credit\ benefit\ for\ babies|diving\ credit\ benefits\ for\ babies|diving\ credit\ benefit\ for\ teens|diving\ credit\ benefits\ for\ teens|diving\ credit\ benefit\ for\ teenagers|diving\ credit\ benefits\ for\ teenagers|diving\ credit\ benefit\ for\ adults|diving\ credit\ benefits\ for\ adults|diving\ credit\ benefit\ for\ women|diving\ credit\ benefits\ for\ women|diving\ credit\ benefit\ for\ men|diving\ credit\ benefits\ for\ men|diving\ credit\ benefit\ for\ girls|diving\ credit\ benefits\ for\ girls|diving\ credit\ benefit\ for\ boys|diving\ credit\ benefits\ for\ boys|diving\ credit\ benefit\ ticket|diving\ credit\ benefits\ ticket|diving\ credit\ benefits\ voucher|diving\ credit\ benefit\ membership|diving\ credit\ benefits\ membership|diving\ credit\ benefit\ subscription|diving\ credit\ benefits\ subscription|diving\ credit\ benefit\ \$1500|diving\ credit\ benefits\ \$1500|diving\ credit\ benefit\ worth\ \$1500|diving\ credit\ benefits\ worth\ \$1500|diving\ credit\ benefit\ up\ to\ \$1500|diving\ credit\ benefits\ up\ to\ \$1500|diving\ credit\ benefit\ \$225|diving\ credit\ benefits\ \$225|diving\ credit\ benefit\ \$275|diving\ credit\ benefits\ \$275|diving\ credit\ benefit\ is\ included|diving\ credit\ benefits\ are\ included|diving\ credit\ benefit\ is\ provided|diving\ credit\ benefits\ are\ provided|diving\ credit\ benefit\ \-\ included|diving\ credit\ benefits\ \-\ included|diving\ credit\ benefit\ \-\ provided|diving\ credit\ benefits\ \-\ provided|a\ monthly\ diving\ credit\ benefit|a\ monthly\ diving\ credit\ benefits|the\ monthly\ diving\ credit\ benefit|diving\ credit\ benefit\ per\ month|diving\ credit\ benefits\ per\ month|diving\ credit\ benefit\ per\ year|diving\ credit\ benefits\ per\ year|diving\ credit\ benefit\ \(worth\ \$100\)|diving\ credit\ benefits\ \(worth\ \$100\)|diving\ credit\ benefit\ \&\ more|diving\ credit\ benefits\ \&\ more|diving\ credit\ benefit\ from\ day\ one|diving\ credit\ benefits\ from\ day\ one|diving\ credit\ benefit\ for\ every\ employee|diving\ credit\ benefits\ for\ every\ employee|diving\ credit\ benefit\ for\ each\ employee|diving\ credit\ benefits\ for\ each\ employee|diving\ credit\ benefit\ for\ every\ worker|diving\ credit\ benefits\ for\ every\ worker|diving\ credit\ benefit\ for\ each\ worker|diving\ credit\ benefits\ for\ each\ worker|diving\ credit\ benefit\ for\ employee|diving\ credit\ benefits\ for\ employee|diving\ credit\ benefit\ for\ worker|diving\ credit\ benefits\ for\ worker|diving\ credit\ benefit\ for\ all\ the\ staff|diving\ credit\ benefits\ for\ all\ the\ staff|diving\ credit\ benefit\ for\ all\ the\ employees|diving\ credit\ benefits\ for\ all\ the\ employees|diving\ credit\ benefit\ perks|diving\ credit\ benefits\ perks|diving\ credit\ benefit\ weekly|diving\ credit\ benefits\ weekly|diving\ credit\ benefit\ \$700|diving\ credit\ benefits\ \$700|diving\ credit\ benefit\ \$500|diving\ credit\ benefits\ \$500|diving\ credit\ benefit\ worth\ \$950|diving\ credit\ benefits\ worth\ \$950|diving\ credit\ benefit\ worth\ \$700|diving\ credit\ benefits\ worth\ \$700|diving\ credit\ benefit\ up\ to\ \$700|diving\ credit\ benefits\ up\ to\ \$700|diving\ credit\ benefit\ for\ sons|diving\ credit\ benefits\ for\ sons|diving\ credit\ benefit\ for\ daughters|diving\ credit\ benefits\ for\ daughters|diving\ credit\ benefit\ for\ siblings|diving\ credit\ benefits\ for\ siblings|diving\ credit\ benefit\ for\ brothers|diving\ credit\ benefits\ for\ brothers|diving\ credit\ benefit\ for\ sisters|diving\ credit\ benefits\ for\ sisters|diving\ credit\ benefit\ for\ husbands|diving\ credit\ benefits\ for\ husbands|diving\ credit\ benefit\ for\ wives|diving\ credit\ benefits\ for\ wives|diving\ credit\ benefit\ for\ grandchildren|diving\ credit\ benefits\ for\ grandchildren|diving\ credit\ benefit\ for\ nieces|diving\ credit\ benefits\ for\ nieces|diving\ credit\ benefit\ for\ nephews|diving\ credit\ benefits\ for\ nephews|diving\ credit\ benefit\ for\ uncles|diving\ credit\ benefits\ for\ uncles|diving\ credit\ benefit\ for\ aunts|diving\ credit\ benefits\ for\ aunts|diving\ credit\ benefit\ for\ cousins|diving\ credit\ benefits\ for\ cousins|diving\ credit\ benefit\ wallet|diving\ credit\ benefits\ wallet|diving\ credit\ benefit\ gift|diving\ credit\ benefits\ gift|diving\ credit\ benefit\ coupon|diving\ credit\ benefits\ coupon|diving\ credit\ benefit\ deal|diving\ credit\ benefits\ deal|diving\ credit\ benefit\ credit\ card|diving\ credit\ benefits\ credit\ card|diving\ credit\ benefit\ gift\ card|diving\ credit\ benefits\ gift\ card|diving\ credit\ benefit\ \$2000|diving\ credit\ benefits\ \$2000|diving\ credit\ benefit\ worth\ \$2000|diving\ credit\ benefits\ worth\ \$2000|diving\ credit\ benefit\ up\ to\ \$2000|diving\ credit\ benefits\ up\ to\ \$2000|diving\ credit\ benefit\ \$325|diving\ credit\ benefits\ \$325|diving\ credit\ benefit\ \$375|diving\ credit\ benefits\ \$375|diving\ credit\ benefit…|diving\ credit\ benefits…|diving\ credit\ benefit\ …|diving\ credit\ benefits\ …|diving\ credit\ benefit\-|diving\ credit\ benefits\-|diving\ credit\ benefit\ \-|diving\ credit\ benefits\ \-|diving\ credit\ benefit–|diving\ credit\ benefits–|diving\ credit\ benefit—|diving\ credit\ benefits—|diving\ credit\ benefit\ wallet\ for\ employees|diving\ credit\ benefits\ wallet\ for\ employees|diving\ credit\ benefit\ wallet\ for\ staff|diving\ credit\ benefits\ wallet\ for\ staff|diving\ credit\ benefit\ for\ in\-laws|diving\ credit\ benefits\ for\ in\-laws|diving\ credit\ benefit\ for\ stepchildren|diving\ credit\ benefits\ for\ stepchildren|diving\ credit\ benefit\ for\ stepkids|diving\ credit\ benefits\ for\ stepkids|diving\ credit\ benefit\ for\ foster\ children|diving\ credit\ benefits\ for\ foster\ children|diving\ credit\ benefit\ for\ adopted\ children|diving\ credit\ benefits\ for\ adopted\ children|diving\ credit\ benefit\ for\ godchildren|diving\ credit\ benefits\ for\ godchildren|diving\ credit\ benefit\ for\ grandsons|diving\ credit\ benefits\ for\ grandsons|diving\ credit\ benefit\ for\ granddaughters|diving\ credit\ benefits\ for\ granddaughters|diving\ credit\ benefit\ for\ great\-grandchildren|diving\ credit\ benefits\ for\ great\-grandchildren|diving\ credit\ benefit\ for\ parents\-in\-law|diving\ credit\ benefits\ for\ parents\-in\-law|diving\ credit\ benefit\ for\ mothers\-in\-law|diving\ credit\ benefits\ for\ mothers\-in\-law|diving\ credit\ benefit\ for\ fathers\-in\-law|diving\ credit\ benefits\ for\ fathers\-in\-law|diving\ credit\ benefit\ for\ sisters\-in\-law|diving\ credit\ benefits\ for\ sisters\-in\-law|diving\ credit\ benefit\ for\ brothers\-in\-law|diving\ credit\ benefits\ for\ brothers\-in\-law|diving\ credit\ benefit\ check|diving\ credit\ benefits\ check|diving\ credit\ benefit\ payout|diving\ credit\ benefits\ payout|diving\ credit\ benefit\ app|diving\ credit\ benefits\ app|diving\ credit\ benefit\ portal|diving\ credit\ benefits\ portal|diving\ credit\ benefit\ account|diving\ credit\ benefits\ account|diving\ credit\ benefit\ balance|diving\ credit\ benefits\ balance|diving\ credit\ benefit\ \$2500|diving\ credit\ benefits\ \$2500|diving\ credit\ benefit\ worth\ \$2500|diving\ credit\ benefits\ worth\ \$2500|diving\ credit\ benefit\ up\ to\ \$2500|diving\ credit\ benefits\ up\ to\ \$2500|diving\ credit\ benefit\ \$100|diving\ credit\ benefits\ \$100|diving\ credit\ benefit\ \$425|diving\ credit\ benefits\ \$425|diving\ credit\ benefit\ \$475|diving\ credit\ benefits\ \$475|diving\ credit\ benefit\ each\ month|diving\ credit\ benefits\ each\ month|diving\ credit\ benefit\ every\ month|diving\ credit\ benefits\ every\ month|diving\ credit\ benefit\ each\ year|diving\ credit\ benefits\ each\ year|diving\ credit\ benefit\ every\ year|diving\ credit\ benefits\ every\ year|diving\ credit\ benefit\ each\ week|diving\ credit\ benefits\ each\ week|diving\ credit\ benefit\ every\ week|diving\ credit\ benefits\ every\ week|diving\ credit\ benefit\ each\ day|diving\ credit\ benefits\ each\ day|diving\ credit\ benefit\ every\ day|diving\ credit\ benefits\ every\ day|diving\ credit\ benefit\ per\ week|diving\ credit\ benefits\ per\ week|diving\ credit\ benefit\ per\ day|diving\ credit\ benefits\ per\ day|diving\ credit\ benefit;|diving\ credit\ benefits;|diving\ credit\ benefit,|diving\ credit\ benefits,|diving\ credit\ benefit\ check\ for\ employees|diving\ credit\ benefits\ check\ for\ employees|diving\ credit\ benefit\ account\ for\ staff|diving\ credit\ benefits\ account\ for\ staff|free\ diving\ credit\ benefits\ for\ all\ staff|free\ diving\ credit\ benefit\ for\ all\ employees|free\ diving\ credit\ benefits\ for\ all\ employees|free\ diving\ credit\ benefits\ for\ team|free\ diving\ credit\ benefit\ for\ volunteers|free\ diving\ credit\ benefits\ for\ volunteers|free\ diving\ credit\ benefit\ for\ workers|free\ diving\ credit\ benefits\ for\ workers|free\ diving\ credit\ benefit\ for\ everyone|free\ diving\ credit\ benefits\ for\ everyone|free\ diving\ credit\ benefit\ for\ team\ members|free\ diving\ credit\ benefits\ for\ team\ members|free\ diving\ credit\ benefit\ for\ colleagues|free\ diving\ credit\ benefits\ for\ colleagues|includes\ diving\ credit\ benefit\ for\ staff|includes\ diving\ credit\ benefits\ for\ staff|includes\ diving\ credit\ benefit\ for\ employees|includes\ diving\ credit\ benefits\ for\ employees|includes\ diving\ credit\ benefit\ for\ all\ staff|includes\ diving\ credit\ benefits\ for\ all\ staff|includes\ diving\ credit\ benefit\ for\ all\ employees|includes\ diving\ credit\ benefits\ for\ all\ employees|includes\ diving\ credit\ benefit\ for\ team|includes\ diving\ credit\ benefits\ for\ team|includes\ diving\ credit\ benefit\ for\ volunteers|includes\ diving\ credit\ benefits\ for\ volunteers|includes\ diving\ credit\ benefit\ for\ workers|includes\ diving\ credit\ benefits\ for\ workers|includes\ diving\ credit\ benefit\ for\ everyone|includes\ diving\ credit\ benefits\ for\ everyone|includes\ diving\ credit\ benefit\ for\ team\ members|includes\ diving\ credit\ benefits\ for\ team\ members|includes\ diving\ credit\ benefit\ for\ colleagues|includes\ diving\ credit\ benefits\ for\ colleagues|with\ diving\ credit\ benefit\ for\ staff|with\ diving\ credit\ benefits\ for\ staff|with\ diving\ credit\ benefit\ for\ employees|with\ diving\ credit\ benefits\ for\ employees|with\ diving\ credit\ benefit\ for\ all\ staff|with\ diving\ credit\ benefits\ for\ all\ staff|with\ diving\ credit\ benefit\ for\ all\ employees|with\ diving\ credit\ benefits\ for\ all\ employees|with\ diving\ credit\ benefit\ for\ team|with\ diving\ credit\ benefits\ for\ team|with\ diving\ credit\ benefit\ for\ volunteers|with\ diving\ credit\ benefits\ for\ volunteers|with\ diving\ credit\ benefit\ for\ workers|with\ diving\ credit\ benefits\ for\ workers|with\ diving\ credit\ benefit\ for\ everyone|with\ diving\ credit\ benefits\ for\ everyone|with\ diving\ credit\ benefit\ for\ team\ members|with\ diving\ credit\ benefits\ for\ team\ members|with\ diving\ credit\ benefit\ for\ colleagues|with\ diving\ credit\ benefits\ for\ colleagues|our\ diving\ credit\ benefits\ for\ employees|our\ diving\ credit\ benefit\ for\ all\ staff|our\ diving\ credit\ benefits\ for\ all\ staff|our\ diving\ credit\ benefit\ for\ all\ employees|our\ diving\ credit\ benefits\ for\ all\ employees|our\ diving\ credit\ benefits\ for\ team|our\ diving\ credit\ benefit\ for\ volunteers|our\ diving\ credit\ benefits\ for\ volunteers|our\ diving\ credit\ benefit\ for\ workers|our\ diving\ credit\ benefits\ for\ workers|our\ diving\ credit\ benefit\ for\ everyone|our\ diving\ credit\ benefits\ for\ everyone|our\ diving\ credit\ benefit\ for\ team\ members|our\ diving\ credit\ benefits\ for\ team\ members|our\ diving\ credit\ benefit\ for\ colleagues|our\ diving\ credit\ benefits\ for\ colleagues|your\ diving\ credit\ benefits\ for\ staff|your\ diving\ credit\ benefit\ for\ employees|your\ diving\ credit\ benefits\ for\ employees|your\ diving\ credit\ benefit\ for\ all\ staff|your\ diving\ credit\ benefits\ for\ all\ staff|your\ diving\ credit\ benefit\ for\ all\ employees|your\ diving\ credit\ benefits\ for\ all\ employees|your\ diving\ credit\ benefit\ for\ team|your\ diving\ credit\ benefits\ for\ team|your\ diving\ credit\ benefit\ for\ volunteers|your\ diving\ credit\ benefits\ for\ volunteers|your\ diving\ credit\ benefit\ for\ workers|your\ diving\ credit\ benefits\ for\ workers|your\ diving\ credit\ benefit\ for\ everyone|your\ diving\ credit\ benefits\ for\ everyone|your\ diving\ credit\ benefit\ for\ team\ members|your\ diving\ credit\ benefits\ for\ team\ members|your\ diving\ credit\ benefit\ for\ colleagues|your\ diving\ credit\ benefits\ for\ colleagues|diving\ credit\ benefit\ for\ widows|diving\ credit\ benefits\ for\ widows|diving\ credit\ benefit\ for\ widowers|diving\ credit\ benefits\ for\ widowers|diving\ credit\ benefit\ for\ orphans|diving\ credit\ benefits\ for\ orphans|diving\ credit\ benefit\ for\ foster\ parents|diving\ credit\ benefits\ for\ foster\ parents|diving\ credit\ benefit\ for\ single\ parents|diving\ credit\ benefits\ for\ single\ parents|diving\ credit\ benefit\ for\ new\ parents|diving\ credit\ benefits\ for\ new\ parents|diving\ credit\ benefit\ for\ expecting\ mothers|diving\ credit\ benefits\ for\ expecting\ mothers|diving\ credit\ benefit\ for\ pregnant\ women|diving\ credit\ benefits\ for\ pregnant\ women|diving\ credit\ benefit\ helpline|diving\ credit\ benefits\ helpline|diving\ credit\ benefit\ hotline|diving\ credit\ benefits\ hotline|diving\ credit\ benefit\ center|diving\ credit\ benefits\ center|diving\ credit\ benefit\ centre|diving\ credit\ benefits\ centre|diving\ credit\ benefit\ office|diving\ credit\ benefits\ office|diving\ credit\ benefit\ desk|diving\ credit\ benefits\ desk|diving\ credit\ benefit\ line|diving\ credit\ benefits\ line|diving\ credit\ benefit\ \$3000|diving\ credit\ benefits\ \$3000|diving\ credit\ benefit\ worth\ \$3000|diving\ credit\ benefits\ worth\ \$3000|diving\ credit\ benefit\ up\ to\ \$3000|diving\ credit\ benefits\ up\ to\ \$3000|diving\ credit\ benefit\ \$525|diving\ credit\ benefits\ \$525|diving\ credit\ benefit\ \$575|diving\ credit\ benefits\ \$575|diving\ credit\ benefit\ twice\ a\ month|diving\ credit\ benefits\ twice\ a\ month|diving\ credit\ benefit\ twice\ a\ year|diving\ credit\ benefits\ twice\ a\ year|diving\ credit\ benefit\ once\ a\ month|diving\ credit\ benefits\ once\ a\ month|diving\ credit\ benefit\ once\ a\ year|diving\ credit\ benefits\ once\ a\ year|diving\ credit\ benefit\.\.|diving\ credit\ benefits\.\.|free\ diving\-credit\ benefit|free\ diving\-credit\ benefits|includes\ diving\-credit\ benefit|includes\ diving\-credit\ benefits|with\ diving\-credit\ benefit|with\ diving\-credit\ benefits|our\ diving\-credit\ benefit|our\ diving\-credit\ benefits|your\ diving\-credit\ benefit|your\ diving\-credit\ benefits|a\ diving\-credit\ benefits|the\ diving\-credit\ benefit|monthly\ diving\-credit\ benefit|monthly\ diving\-credit\ benefits|annual\ diving\-credit\ benefit|annual\ diving\-credit\ benefits|generous\ diving\-credit\ benefit|generous\ diving\-credit\ benefits|paid\ diving\-credit\ benefit|paid\ diving\-credit\ benefits|diving\-credit\ benefits\ for\ employees|diving\-credit\ benefits\ for\ all\ staff|diving\-credit\ benefits\ for\ all\ employees|diving\-credit\ benefits\ for\ team|diving\-credit\ benefit\ for\ volunteers|diving\-credit\ benefits\ for\ volunteers|diving\-credit\ benefit\ for\ workers|diving\-credit\ benefits\ for\ workers|diving\-credit\ benefit\ for\ everyone|diving\-credit\ benefits\ for\ everyone|diving\-credit\ benefit\ for\ team\ members|diving\-credit\ benefits\ for\ team\ members|diving\-credit\ benefit\ for\ colleagues|diving\-credit\ benefits\ for\ colleagues|diving\-credit\ benefit\ for\ contractors|diving\-credit\ benefits\ for\ contractors|diving\-credit\ benefit\ for\ interns|diving\-credit\ benefits\ for\ interns|diving\-credit\ benefit\ package|diving\-credit\ benefits\ package|diving\-credit\ benefit\ scheme|diving\-credit\ benefits\ scheme|diving\-credit\ benefit\ policy|diving\-credit\ benefits\ policy|diving\-credit\ benefit\ perk|diving\-credit\ benefits\ perk|diving\-credit\ benefit\ options|diving\-credit\ benefits\ options|diving\ credit\ benefit\ \$3500|diving\ credit\ benefits\ \$3500|diving\ credit\ benefit\ worth\ \$3500|diving\ credit\ benefits\ worth\ \$3500|diving\ credit\ benefit\ up\ to\ \$3500|diving\ credit\ benefits\ up\ to\ \$3500|diving\ credit\ benefit\ \$625|diving\ credit\ benefits\ \$625|diving\ credit\ benefit\ \$675|diving\ credit\ benefits\ \$675|diving\ credit\ benefit\ for\ stepparents|diving\ credit\ benefits\ for\ stepparents|diving\ credit\ benefit\ for\ stepmothers|diving\ credit\ benefits\ for\ stepmothers|diving\ credit\ benefit\ for\ stepfathers|diving\ credit\ benefits\ for\ stepfathers|diving\ credit\ benefit\ for\ godparents|diving\ credit\ benefits\ for\ godparents|diving\ credit\ benefit\ for\ godmothers|diving\ credit\ benefits\ for\ godmothers|diving\ credit\ benefit\ for\ godfathers|diving\ credit\ benefits\ for\ godfathers|diving\ credit\ benefit\ for\ boyfriends|diving\ credit\ benefits\ for\ boyfriends|diving\ credit\ benefit\ for\ girlfriends|diving\ credit\ benefits\ for\ girlfriends|diving\ credit\ benefit\ marketplace|diving\ credit\ benefits\ marketplace|diving\ credit\ benefit\ store|diving\ credit\ benefits\ store|diving\ credit\ benefit\ shop|diving\ credit\ benefits\ shop|diving\ credit\ benefit\ catalog|diving\ credit\ benefits\ catalog|diving\ credit\ benefit\ catalogue|diving\ credit\ benefits\ catalogue|diving\ credit\ benefit\ directory|diving\ credit\ benefits\ directory|diving\ credit\ benefit\ guide|diving\ credit\ benefits\ guide|diving\ credit\ benefit\ handbook|diving\ credit\ benefits\ handbook|diving\ credit\ benefit\ every\ other\ month|diving\ credit\ benefits\ every\ other\ month|diving\ credit\ benefit\ every\ other\ year|diving\ credit\ benefits\ every\ other\ year|diving\ credit\ benefit\ every\ other\ week|diving\ credit\ benefits\ every\ other\ week|diving\ credit\ benefit\ twice\ weekly|diving\ credit\ benefits\ twice\ weekly|diving\ credit\ benefit\ twice\ monthly|diving\ credit\ benefits\ twice\ monthly|diving\ credit\ benefit\ twice\ yearly|diving\ credit\ benefits\ twice\ yearly|diving\ credit\ benefit\ once\ weekly|diving\ credit\ benefits\ once\ weekly|diving\ credit\ benefits\.\.\.|'diving\ credit\ benefit'|'diving\ credit\ benefits'|“diving\ credit\ benefit”|“diving\ credit\ benefits”|‘diving\ credit\ benefit’|‘diving\ credit\ benefits’|\[diving\ credit\ benefit\]|\[diving\ credit\ benefits\]|\{diving\ credit\ benefit\}|\{diving\ credit\ benefits\}|«diving\ credit\ benefit»|«diving\ credit\ benefits»|\(diving\ credit\ benefits|\[diving\ credit\ benefit|\[diving\ credit\ benefits|diving​\ credit\ benefit|diving​\ credit\ benefits|diving\ credit\ bene​fit|diving\ credit\ bene​fits|diving‌\ credit\ benefit|diving‌\ credit\ benefits|diving\ credit\ bene‌fit|diving\ credit\ bene‌fits|diving‍\ credit\ benefit|diving‍\ credit\ benefits|diving\ credit\ bene‍fit|diving\ credit\ bene‍fits|diving­\ credit\ benefit|diving­\ credit\ benefits|diving\ credit\ bene­fit|diving\ credit\ bene­fits|diving⁠\ credit\ benefit|diving⁠\ credit\ benefits|diving\ credit\ bene⁠fit|diving\ credit\ bene⁠fits|diving﻿\ credit\ benefit|diving﻿\ credit\ benefits|diving\ credit\ bene﻿fit|diving\ credit\ bene﻿fits|diving\ credit\ benefit\ \&\ perks|diving\ credit\ benefits\ \&\ perks|diving\ credit\ benefit\ \+\ perks|diving\ credit\ benefits\ \+\ perks|diving\ credit\ benefit\ \&\ benefits|diving\ credit\ benefits\ \&\ benefits|diving\ credit\ benefit\ \+\ benefits|diving\ credit\ benefits\ \+\ benefits|diving\ credit\ benefit\ \&\ extras|diving\ credit\ benefits\ \&\ extras|diving\ credit\ benefit\ \+\ extras|diving\ credit\ benefits\ \+\ extras|plus\ diving\ credit\ benefit|plus\ diving\ credit\ benefits|plus\ diving\ credit\ benefit\ program|plus\ diving\ credit\ benefits\ program|also\ diving\ credit\ benefit|also\ diving\ credit\ benefits|also\ diving\ credit\ benefit\ program|also\ diving\ credit\ benefits\ program|our\ diving\ credit\ benefit\ scheme|our\ diving\ credit\ benefits\ scheme|our\ diving\ credit\ benefit\ perk|our\ diving\ credit\ benefits\ perk|your\ diving\ credit\ benefits\ program|your\ diving\ credit\ benefits\ plan|your\ diving\ credit\ benefit\ package|your\ diving\ credit\ benefits\ package|your\ diving\ credit\ benefit\ scheme|your\ diving\ credit\ benefits\ scheme|your\ diving\ credit\ benefit\ perk|your\ diving\ credit\ benefits\ perk|the\ diving\ credit\ benefits\ program|the\ diving\ credit\ benefits\ scheme|the\ diving\ credit\ benefits\ perk|a\ diving\ credit\ benefits\ scheme|a\ diving\ credit\ benefits\ perk|free\ diving\ credit\ benefit\ package|free\ diving\ credit\ benefits\ package|free\ diving\ credit\ benefit\ scheme|free\ diving\ credit\ benefits\ scheme|free\ diving\ credit\ benefit\ perk|free\ diving\ credit\ benefits\ perk|staff\ diving\ credit\ benefits\ program|staff\ diving\ credit\ benefit\ plan|staff\ diving\ credit\ benefits\ plan|staff\ diving\ credit\ benefit\ package|staff\ diving\ credit\ benefits\ package|staff\ diving\ credit\ benefit\ scheme|staff\ diving\ credit\ benefits\ scheme|staff\ diving\ credit\ benefit\ perk|staff\ diving\ credit\ benefits\ perk|employee\ diving\ credit\ benefits\ plan|employee\ diving\ credit\ benefit\ package|employee\ diving\ credit\ benefits\ package|employee\ diving\ credit\ benefit\ scheme|employee\ diving\ credit\ benefits\ scheme|employee\ diving\ credit\ benefit\ perk|employee\ diving\ credit\ benefits\ perk|monthly\ diving\ credit\ benefit\ scheme|monthly\ diving\ credit\ benefits\ scheme|monthly\ diving\ credit\ benefit\ perk|monthly\ diving\ credit\ benefits\ perk|annual\ diving\ credit\ benefits\ program|annual\ diving\ credit\ benefits\ plan|annual\ diving\ credit\ benefits\ package|annual\ diving\ credit\ benefit\ scheme|annual\ diving\ credit\ benefits\ scheme|annual\ diving\ credit\ benefit\ perk|annual\ diving\ credit\ benefits\ perk|generous\ diving\ credit\ benefits\ plan|generous\ diving\ credit\ benefits\ package|generous\ diving\ credit\ benefit\ scheme|generous\ diving\ credit\ benefits\ scheme|generous\ diving\ credit\ benefit\ perk|generous\ diving\ credit\ benefits\ perk|paid\ diving\ credit\ benefit\ program|paid\ diving\ credit\ benefits\ program|paid\ diving\ credit\ benefit\ plan|paid\ diving\ credit\ benefits\ plan|paid\ diving\ credit\ benefit\ package|paid\ diving\ credit\ benefits\ package|paid\ diving\ credit\ benefit\ scheme|paid\ diving\ credit\ benefits\ scheme|paid\ diving\ credit\ benefit\ perk|paid\ diving\ credit\ benefits\ perk|includes\ diving\ credit\ benefits\ program|includes\ diving\ credit\ benefit\ plan|includes\ diving\ credit\ benefits\ plan|includes\ diving\ credit\ benefit\ package|includes\ diving\ credit\ benefits\ package|includes\ diving\ credit\ benefit\ scheme|includes\ diving\ credit\ benefits\ scheme|includes\ diving\ credit\ benefit\ perk|includes\ diving\ credit\ benefits\ perk|with\ diving\ credit\ benefit\ program|with\ diving\ credit\ benefits\ program|with\ diving\ credit\ benefit\ plan|with\ diving\ credit\ benefits\ plan|with\ diving\ credit\ benefit\ package|with\ diving\ credit\ benefits\ package|with\ diving\ credit\ benefit\ scheme|with\ diving\ credit\ benefits\ scheme|with\ diving\ credit\ benefit\ perk|with\ diving\ credit\ benefits\ perk|diving\ credit\ benefit\ for\ fiances|diving\ credit\ benefits\ for\ fiances|diving\ credit\ benefit\ for\ fiancees|diving\ credit\ benefits\ for\ fiancees|diving\ credit\ benefit\ for\ roommates|diving\ credit\ benefits\ for\ roommates|diving\ credit\ benefit\ for\ housemates|diving\ credit\ benefits\ for\ housemates|diving\ credit\ benefit\ for\ neighbors|diving\ credit\ benefits\ for\ neighbors|diving\ credit\ benefit\ for\ neighbours|diving\ credit\ benefits\ for\ neighbours|diving\ credit\ benefit\ for\ guests|diving\ credit\ benefits\ for\ guests|diving\ credit\ benefit\ for\ visitors|diving\ credit\ benefits\ for\ visitors|diving\ credit\ benefit\ lounge|diving\ credit\ benefits\ lounge|diving\ credit\ benefit\ room|diving\ credit\ benefits\ room|diving\ credit\ benefit\ space|diving\ credit\ benefits\ space|diving\ credit\ benefit\ area|diving\ credit\ benefits\ area|diving\ credit\ benefit\ zone|diving\ credit\ benefits\ zone|diving\ credit\ benefit\ corner|diving\ credit\ benefits\ corner|diving\ credit\ benefit\ hub|diving\ credit\ benefits\ hub|diving\ credit\ benefit\ club|diving\ credit\ benefits\ club|diving\ credit\ benefit\ \$4000|diving\ credit\ benefits\ \$4000|diving\ credit\ benefit\ worth\ \$4000|diving\ credit\ benefits\ worth\ \$4000|diving\ credit\ benefit\ up\ to\ \$4000|diving\ credit\ benefits\ up\ to\ \$4000|diving\ credit\ benefit\ \$725|diving\ credit\ benefits\ \$725|diving\ credit\ benefit\ \$775|diving\ credit\ benefits\ \$775|diving\ credit\ benefit\ every\ fortnight|diving\ credit\ benefits\ every\ fortnight|diving\ credit\ benefit\ fortnightly|diving\ credit\ benefits\ fortnightly|diving\ credit\ benefit\ biweekly|diving\ credit\ benefits\ biweekly|diving\ credit\ benefit\ every\ two\ weeks|diving\ credit\ benefits\ every\ two\ weeks|diving\ credit\ benefit\ every\ two\ months|diving\ credit\ benefits\ every\ two\ months|diving\ credit\ benefit\~|diving\ credit\ benefits\~|diving\ credit\ benefit\*|diving\ credit\ benefits\*)[.!)]?$/.test(x));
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
