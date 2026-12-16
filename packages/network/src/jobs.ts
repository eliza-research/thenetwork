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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:pasodoble\ voucher\ benefit|pasodoble\ voucher\ benefit\ program|pasodoble\ voucher\ provided\ benefit|pasodoble\ voucher\ allowance\ benefit|pasodoble\ voucher\ stipend\ benefit|pasodoble\ voucher\ coverage\ benefit|pasodoble\ voucher\ perk\ benefit\ program|pasodoble\ voucher\ access\ benefit\ program|pasodoble\ voucher\ benefit\ provided|employee\ pasodoble\ voucher\ benefit|pasodoble\ voucher\ benefits|pasodoble\ voucher\ benefit\ included|pasodoble\ voucher\ benefit\ package|includes\ pasodoble\ voucher\ benefit|free\ pasodoble\ voucher\ benefit|pasodoble\ voucher\ benefit\-program|pasodoble\-voucher\ benefit\-program|pasodoble\ voucher\ benefit\ plan|pasodoble\ voucher\ benefit\ offered|pasodoble\ voucher\ benefits\ program|pasodoble\ voucher\-benefit|pasodoble\-voucher\ benefit|pasodoble\-voucher\-benefit|pasodoble\ voucher\-benefit\ program|pasodoble\ voucher\ benefits\ package|employee\ pasodoble\ voucher\ benefits|pasodoble\ voucher\ benefits\ included|pasodoble\-voucher\ benefits|pasodoble\ voucher\ benefits\ plan|pasodoble\ voucher\ benefits\ offered|includes\ pasodoble\ voucher\ benefits|free\ pasodoble\ voucher\ benefits|a\ pasodoble\ voucher\ benefit|the\ pasodoble\ voucher\ benefit|\(pasodoble\ voucher\ benefit\)|pasodoble\ voucher\ benefit\?|pasodoble\ voucher\ benefit:|pasodoble–voucher\ benefit|a\ pasodoble\ voucher\ benefits|the\ pasodoble\ voucher\ benefits|free\ pasodoble\ voucher\ benefits\ program|free\ pasodoble\ voucher\ benefit\ program|pasodoble\ voucher\ benefit\ available|pasodoble\ voucher\ benefits\ available|our\ pasodoble\ voucher\ benefit|with\ pasodoble\ voucher\ benefit|pasodoble\ voucher–benefit|pasodoble\ voucher\ benefit\ for\ employees|pasodoble\ voucher\ benefits\ for\ employees|pasodoble\ voucher\ benefit\ for\ staff|pasodoble\ voucher\ benefits\ for\ staff|pasodoble\ voucher\ benefit\ for\ all\ staff|pasodoble\ voucher\ benefits\ for\ all\ staff|pasodoble—voucher\ benefit|pasodoble\ voucher—benefit|pasodoble—voucher\ benefits|pasodoble\ voucher—benefits|pasodoble–voucher\ benefits|pasodoble\ voucher–benefits|pasodoble\ voucher\-benefits|pasodoble\-voucher\-benefits|pasodoble\ voucher\-benefits\ program|pasodoble\-voucher\ benefits\ program|pasodoble\ voucher\ benefit\ for\ all\ employees|pasodoble\ voucher\ benefits\ for\ all\ employees|pasodoble\-voucher\ benefit\ program|pasodoble\-voucher\ benefit\ plan|pasodoble\-voucher\ benefits\ plan|pasodoble\ voucher\ benefit\ programs|pasodoble\ voucher\ benefits\ programs|pasodoble\ voucher\ benefits\-program|pasodoble–voucher\ benefit\ program|pasodoble—voucher\ benefit\ program|a\ pasodoble\ voucher\ benefit\ program|the\ pasodoble\ voucher\ benefit\ program|a\ pasodoble\ voucher\ benefits\ program|pasodoble–voucher–benefit|pasodoble–voucher–benefits|pasodoble—voucher—benefit|pasodoble\ voucher\ benefit\ for\ team|pasodoble\ voucher\ benefits\ for\ team|pasodoble\ voucher\ benefit\ for\ the\ team|pasodoble\ voucher\ benefits\ for\ the\ team|including\ pasodoble\ voucher\ benefit|including\ pasodoble\ voucher\ benefits|includes\ a\ pasodoble\ voucher\ benefit|includes\ the\ pasodoble\ voucher\ benefit|including\ a\ pasodoble\ voucher\ benefit|including\ the\ pasodoble\ voucher\ benefit|your\ pasodoble\ voucher\ benefit|pasodoble\ voucher\ benefit\ packages|pasodoble\ voucher\ benefit\ plans|pasodoble\ voucher\ benefits\ packages|pasodoble\ voucher\ benefits\ plans|pasodoble\ voucher\ benefit\ for\ everyone|pasodoble\ voucher\ benefits\ for\ everyone|pasodoble\ voucher\ benefit\ for\ members|pasodoble\ voucher\ benefit\ for\ workers|pasodoble—voucher—benefits|pasodoble\ voucher\ benefit\ for\ colleagues|pasodoble\ voucher\ benefit\ for\ teammates|pasodoble\ voucher\ benefits\ for\ teammates|pasodoble\ voucher\ benefits\ for\ workers|pasodoble\ voucher\ benefit\ for\ personnel|pasodoble\ voucher\ benefits\ for\ personnel|pasodoble\ voucher\ benefit\ program\ for\ employees|pasodoble\ voucher\ benefits\ program\ for\ employees|pasodoble\ voucher\ benefit\ plan\ for\ staff|pasodoble\ voucher\ benefits\ plan\ for\ staff|pasodoble\ voucher\ benefit\ program\ for\ staff|pasodoble\ voucher\ benefit\ plan\ for\ employees|pasodoble\ voucher\ benefits\ program\ for\ staff|pasodoble\ voucher\ benefits\ plan\ for\ employees|pasodoble\ voucher\ benefit\ for\ our\ staff|pasodoble\ voucher\ benefits\ for\ our\ staff|pasodoble\ voucher\ benefit\ for\ our\ team|pasodoble\ voucher\ benefits\ for\ our\ team|pasodoble\ voucher\ benefit\ for\ our\ employees|employee\ pasodoble\ voucher\ benefit\ program|employee\ pasodoble\ voucher\ benefits\ program|employee\ pasodoble\ voucher\ benefit\ plan|employees\ pasodoble\ voucher\ benefit\ program|staff\ pasodoble\ voucher\ benefit\ program|monthly\ pasodoble\ voucher\ benefit|monthly\ pasodoble\ voucher\ benefits|monthly\ pasodoble\ voucher\ benefit\ program|monthly\ pasodoble\ voucher\ benefits\ program|monthly\ pasodoble\ voucher\ benefit\ plan|monthly\ pasodoble\ voucher\ benefits\ plan|free\ pasodoble\ voucher\ benefit\ plan|free\ pasodoble\ voucher\ benefits\ plan|pasodoble\ voucher\ benefit\ plan\ provided|pasodoble\ voucher\ benefits\ plan\ provided|pasodoble\ voucher\ benefit\ program\ provided|pasodoble\ voucher\ benefit\ package\ provided|our\ pasodoble\ voucher\ benefits|pasodoble\-voucher\ benefit\ for\ staff|pasodoble\-voucher\ benefits\ for\ staff|pasodoble\-voucher\ benefit\ for\ employees|pasodoble\-voucher\ benefit\ for\ team|pasodoble\-voucher\ benefit\ for\ all\ employees|pasodoble\-voucher\ benefit\ for\ all\ staff|pasodoble\ voucher\ benefit\ for\ contractors|pasodoble\ voucher\ benefits\ for\ contractors|pasodoble\ voucher\ benefit\ scheme|pasodoble\ voucher\ benefits\ scheme|a\ pasodoble\-voucher\-benefit|a\ pasodoble\-voucher\ benefit|a\ pasodoble\ voucher\-benefit|the\ pasodoble\-voucher\-benefit|the\ pasodoble\-voucher\ benefits|the\ pasodoble\ voucher\-benefits|the\ pasodoble\-voucher\-benefits|pasodoble\-voucher\ benefits\ programs|pasodoble\-voucher\-benefits\ programs|pasodoble\ voucher\-benefits\ programs|annual\ pasodoble\ voucher\ benefit|annual\ pasodoble\ voucher\ benefits|annual\ pasodoble\ voucher\ benefit\ program|annual\ pasodoble\ voucher\ benefit\ plan|pasodoble\ voucher\ benefit\ for\ interns|pasodoble\ voucher\ benefits\ for\ interns|pasodoble\ voucher\ benefit\ program\ for\ interns|generous\ pasodoble\ voucher\ benefit|generous\ pasodoble\ voucher\ benefits|pasodoble\ voucher\ benefit\ for\ you|pasodoble\ voucher\ benefits\ for\ you|with\ a\ pasodoble\ voucher\ benefit|with\ a\ pasodoble\ voucher\ benefits|pasodoble\ voucher\ benefit\ program\ for\ team|pasodoble\ voucher\ benefits\ program\ for\ team|pasodoble\ voucher\ benefit\ plan\ for\ team|pasodoble\ voucher\ benefits\ plan\ for\ team|pasodoble\ voucher\ benefit\ program\ for\ the\ team|pasodoble\ voucher\ benefit\ plan\ for\ the\ team|pasodoble\ voucher\ benefit\ program\ for\ our\ team|pasodoble\ voucher\ benefit\ plan\ for\ our\ team|pasodoble\ voucher\ benefit\ package\ for\ team|pasodoble\ voucher\ benefits\ package\ for\ team|pasodoble\ voucher\ benefit\ programs\ for\ team|pasodoble\ voucher\ benefit\ plans\ for\ team|pasodoble\ voucher\ benefit\ for\ new\ hires|pasodoble\ voucher\ benefits\ for\ new\ hires|pasodoble\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ pasodoble\ voucher\ benefit|quarterly\ pasodoble\ voucher\ benefits|quarterly\ pasodoble\ voucher\ benefit\ program|quarterly\ pasodoble\ voucher\ benefit\ plan|pasodoble\ vouchers\ benefit|pasodoble\ vouchers\ benefits|pasodoble\ voucher\ benefit\ monthly|pasodoble\ voucher\ benefits\ monthly|wellness\ pasodoble\ voucher\ benefit|pasodoble\ voucher\ benefit\.\.\.|pasodoble\ voucher\ benefit\ program\ for\ all\ employees|pasodoble\ voucher\ benefit\ plan\ for\ all\ staff|pasodoble\ voucher\ benefit\ package\ for\ employees|pasodoble\ voucher\ benefit\ program\ for\ contractors|pasodoble\ voucher\ benefit\ scheme\ for\ employees|pasodoble\ voucher\ benefit\ for\ all\ team\ members|pasodoble\ voucher\ benefit\ available\ for\ employees|pasodoble\ voucher\ benefit\ included\ for\ staff|pasodoble\ voucher\ benefit\ stipend|pasodoble\ voucher\ benefit\ of\ \$100|pasodoble\ voucher\ benefits\ program\ for\ all\ employees|pasodoble\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ pasodoble\ voucher\ benefit|free\ monthly\ pasodoble\ voucher\ benefits|monthly\ free\ pasodoble\ voucher\ benefit|free\ weekly\ pasodoble\ voucher\ benefit|free\ annual\ pasodoble\ voucher\ benefit|free\ quarterly\ pasodoble\ voucher\ benefit|weekly\ pasodoble\ voucher\ benefit|weekly\ pasodoble\ voucher\ benefits|daily\ pasodoble\ voucher\ benefit|daily\ pasodoble\ voucher\ benefits|generous\ pasodoble\ voucher\ benefit\ program|generous\ pasodoble\ voucher\ benefits\ program|generous\ pasodoble\ voucher\ benefit\ plan|generous\ pasodoble\ voucher\ benefit\ package|monthly\ pasodoble\ voucher\ benefit\ package|monthly\ pasodoble\ voucher\ benefits\ package|annual\ pasodoble\ voucher\ benefit\ package|quarterly\ pasodoble\ voucher\ benefit\ package|weekly\ pasodoble\ voucher\ benefit\ package|monthly\ pasodoble\ voucher\ stipend\ benefit|pasodoble\ voucher\ benefit\ entitlement|pasodoble\ voucher\ benefits\ entitlement|pasodoble\ voucher\ benefit\ offer|pasodoble\ voucher\ benefits\ offer|pasodoble\ voucher\ benefit\ perk|pasodoble\ voucher\ benefits\ perk|pasodoble\ voucher\ benefit\ available\ for\ staff|pasodoble\ voucher\ benefit\ \(included\)|pasodoble\ voucher\ benefits\ \(included\)|free\ pasodoble\ voucher\ benefit\ for\ staff|free\ pasodoble\ voucher\ benefits\ for\ staff|free\ pasodoble\ voucher\ benefit\ for\ employees|free\ pasodoble\ voucher\ benefits\ for\ employees|free\ pasodoble\ voucher\ benefit\ for\ team|free\ pasodoble\ voucher\ benefit\ for\ all\ staff|free\ pasodoble\ voucher\ benefit\ for\ our\ staff|free\ pasodoble\ voucher\ benefit\ for\ our\ team|our\ pasodoble\ voucher\ benefit\ program|our\ pasodoble\ voucher\ benefits\ program|our\ pasodoble\ voucher\ benefit\ plan|our\ pasodoble\ voucher\ benefits\ plan|our\ pasodoble\ voucher\ benefit\ package|our\ pasodoble\ voucher\ benefits\ package|your\ pasodoble\ voucher\ benefit\ program|your\ pasodoble\ voucher\ benefit\ plan|pasodoble\ voucher\ benefit\ for\ remote\ staff|pasodoble\ voucher\ benefits\ for\ remote\ staff|pasodoble\ voucher\ benefit\ for\ remote\ employees|pasodoble\ voucher\ benefits\ for\ remote\ employees|pasodoble\ voucher\ benefit\ for\ remote\ team|pasodoble\ voucher\ benefit\ for\ remote\ workers|pasodoble\ voucher\ benefit\ for\ remote\ team\ members|remote\ pasodoble\ voucher\ benefit|remote\ pasodoble\ voucher\ benefits|remote\ pasodoble\ voucher\ benefit\ program|pasodoble\ voucher\ benefit\ for\ hybrid\ staff|pasodoble\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ pasodoble\ voucher\ benefit|pasodoble\ voucher\ benefit\ for\ on\-site\ staff|staff\ pasodoble\ voucher\ benefit|staff\ pasodoble\ voucher\ benefits|pasodoble\ voucher\ benefit\ schemes|pasodoble\ voucher\ benefits\ schemes|pasodoble\ voucher\ benefit\ of\ \$50|pasodoble\ voucher\ benefits\ of\ \$50|pasodoble\ voucher\ benefit\ of\ \$25|pasodoble\ voucher\ benefit\ of\ \$200|monthly\ free\ pasodoble\ voucher\ benefits|free\ monthly\ pasodoble\ voucher\ benefit\ program|with\ pasodoble\ voucher\ benefits|with\ the\ pasodoble\ voucher\ benefit|with\ the\ pasodoble\ voucher\ benefits|our\ pasodoble\ voucher\ benefit\ for\ staff|our\ pasodoble\ voucher\ benefits\ for\ staff|our\ pasodoble\ voucher\ benefit\ for\ employees|our\ pasodoble\ voucher\ benefit\ for\ team|your\ pasodoble\ voucher\ benefit\ for\ staff|pasodoble\ voucher\ benefits\ provided|pasodoble\ voucher\ benefit\ provided\ for\ staff|weekly\ pasodoble\ voucher\ benefit\ program|weekly\ pasodoble\ voucher\ benefits\ program|weekly\ pasodoble\ voucher\ benefit\ plan|daily\ pasodoble\ voucher\ benefit\ program|pasodoble\ voucher\ benefit\ for\ part\-timers|pasodoble\ voucher\ benefits\ for\ part\-timers|pasodoble\ voucher\ benefit\ for\ part\-time\ staff|pasodoble\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ pasodoble\ voucher\ benefit|complimentary\ pasodoble\ voucher\ benefits|pasodoble\ voucher\ benefit\ for\ vendors|pasodoble\ voucher\ benefits\ for\ vendors|pasodoble\ voucher\ benefit\ onsite|pasodoble\ voucher\ benefits\ onsite|pasodoble\ voucher\ benefit\ on\-site|pasodoble\ voucher\ benefit\ for\ seasonal\ staff|pasodoble\ voucher\ benefits\ for\ seasonal\ staff|pasodoble\ voucher\ benefit\ for\ temporary\ staff|pasodoble\ voucher\ benefits\ for\ temporary\ staff|pasodoble\ voucher\ benefit\ for\ contract\ staff|pasodoble\ voucher\ benefits\ for\ contract\ staff|pasodoble\ voucher\ benefits\ for\ on\-site\ staff|pasodoble\ voucher\ benefits\ for\ on\-site\ employees|pasodoble\ voucher\ benefits\ for\ hybrid\ staff|pasodoble\ voucher\ benefits\ for\ hybrid\ employees|pasodoble\ voucher\ benefit\ for\ hybrid\ team|pasodoble\ voucher\ benefits\ for\ hybrid\ team|pasodoble\ voucher\ benefits\ for\ remote\ workers|pasodoble\ voucher\ benefit\ for\ on\-site\ team|pasodoble\ voucher\ benefits\ for\ on\-site\ team|pasodoble\ voucher\ benefit\ for\ on\-site\ workers|pasodoble\ voucher\ benefits\ for\ on\-site\ workers|pasodoble\ voucher\ benefit\ included\ for\ everyone|pasodoble\ voucher\ benefits\ included\ for\ everyone|pasodoble\ voucher\ benefit\ \(free\)|pasodoble\ voucher\ benefits\ \(free\)|pasodoble\ voucher\ benefit\ for\ seasonal\ employees|pasodoble\ voucher\ benefit\ for\ temporary\ employees|seasonal\ pasodoble\ voucher\ benefit|temporary\ pasodoble\ voucher\ benefit|pasodoble\ voucher\ benefit\ for\ seasonal\ workers|pasodoble\ voucher\ benefits\ for\ seasonal\ workers|pasodoble\ voucher\ benefit\ for\ contract\ workers|pasodoble\ voucher\ benefits\ for\ contract\ workers|pasodoble\ voucher\ benefit\ for\ hybrid\ workers|pasodoble\ voucher\ benefits\ for\ hybrid\ workers|pasodoble\ voucher\ benefit\ for\ all\ workers|pasodoble\ voucher\ benefits\ for\ all\ workers|pasodoble\ voucher\ benefit\ options|pasodoble\ voucher\ benefits\ options|pasodoble\ voucher\ benefit\ option|pasodoble\ voucher\ benefit\ for\ volunteers|pasodoble\ voucher\ benefits\ for\ volunteers|pasodoble\ voucher\ benefits\?|pasodoble\ voucher\ benefits:|pasodoble\ voucher\ benefits\.|pasodoble\ voucher\ benefits!|pasodoble\ voucher\ benefits\)|pasodoble\ voucher\ benefit\ included\ for\ all|employees\ pasodoble\ voucher\ benefit|employees\ pasodoble\ voucher\ benefits|a\ pasodoble\ voucher\ benefit\ for\ employees|a\ pasodoble\ voucher\ benefit\ for\ staff|the\ pasodoble\ voucher\ benefit\ for\ employees|the\ pasodoble\ voucher\ benefit\ for\ staff|pasodoble\ voucher\ benefit\ for\ the\ whole\ team|pasodoble\ voucher\ benefits\ for\ the\ whole\ team|pasodoble\ voucher\ benefit\ for\ everybody|pasodoble\ voucher\ benefits\ for\ everybody|paid\ pasodoble\ voucher\ benefit|paid\ pasodoble\ voucher\ benefits|pasodoble\ voucher\ benefit\ reimbursement|pasodoble\ voucher\ benefits\ reimbursement|pasodoble\ voucher\ benefit\ for\ new\ staff|pasodoble\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ pasodoble\ voucher\ benefit|includes\ generous\ pasodoble\ voucher\ benefit|pasodoble\ voucher\ benefit\ for\ new\ employees|pasodoble\ voucher\ benefits\ for\ new\ employees|pasodoble\ voucher\ benefit\ for\ all|pasodoble\ voucher\ benefits\ for\ all|pasodoble\ voucher\ benefit\ for\ the\ staff|pasodoble\ voucher\ benefits\ for\ the\ staff|pasodoble\ voucher\ benefit\ for\ the\ employees|pasodoble\ voucher\ benefits\ for\ the\ employees|pasodoble\ voucher\ benefit\ for\ people|pasodoble\ voucher\ benefits\ for\ people|pasodoble\ voucher\ benefit\ for\ the\ office|pasodoble\ voucher\ benefits\ for\ the\ office|offers\ pasodoble\ voucher\ benefit|offers\ pasodoble\ voucher\ benefits|pasodoble\ voucher\ benefit\ at\ no\ cost|pasodoble\ voucher\ benefits\ at\ no\ cost|pasodoble\ voucher\ benefit\ annually|pasodoble\ voucher\ benefits\ annually|pasodoble\ voucher\ benefit\ yearly|pasodoble\ voucher\ benefits\ yearly|pasodoble\ voucher\ benefit\ for\ staff\ members|pasodoble\ voucher\ benefits\ for\ staff\ members|pasodoble\ voucher\ benefit\ of\ \$75|pasodoble\ voucher\ benefit\ of\ \$150|pasodoble\ voucher\ benefit\ of\ \$1000|yearly\ pasodoble\ voucher\ benefit|yearly\ pasodoble\ voucher\ benefits|we\ offer\ a\ pasodoble\ voucher\ benefit|we\ offer\ pasodoble\ voucher\ benefit|pasodoble\ voucher\ benefit\ applies|pasodoble\ voucher\ benefits\ apply|pasodoble\ voucher\ benefit\ eligibility|pasodoble\ voucher\ benefits\ eligibility|pasodoble\ voucher\ benefit\ for\ freelancers|pasodoble\ voucher\ benefits\ for\ freelancers|pasodoble\ voucher\ benefit\ for\ gig\ workers|pasodoble\ voucher\ benefit\ for\ shift\ workers|pasodoble\ voucher\ benefit\ for\ night\ staff|pasodoble\ voucher\ benefit\ for\ weekend\ staff|pasodoble\ voucher\ benefit\ for\ hourly\ staff|pasodoble\ voucher\ benefit\ for\ managers|pasodoble\ voucher\ benefit\ for\ directors|pasodoble\ voucher\ benefit\ for\ drivers|pasodoble\ voucher\ benefit\ for\ nurses|pasodoble\ voucher\ benefit\ for\ trainees|pasodoble\ voucher\ benefit\ for\ part\-time\ workers|pasodoble\ voucher\ benefits\ for\ part\-time\ workers|pasodoble\ voucher\ benefit\ for\ full\-time\ workers|pasodoble\ voucher\ benefits\ for\ full\-time\ workers|pasodoble\ voucher\ benefit\ for\ our\ contractors|pasodoble\ voucher\ benefits\ for\ our\ contractors|pasodoble\ voucher\ benefit\ of\ \$250|pasodoble\ voucher\ benefit\ of\ \$300|pasodoble\ voucher\ benefit\ worth\ \$100|pasodoble\ voucher\ benefit\ worth\ \$500|pasodoble\ voucher\ benefit\ up\ to\ \$100|pasodoble\ voucher\ benefits\ up\ to\ \$100|pasodoble\ voucher\ benefit\ \(monthly\)|pasodoble\ voucher\ benefits\ \(monthly\)|pasodoble\ voucher\ benefit\ \(remote\)|pasodoble\ voucher\ benefit\ \(for\ employees\)|pasodoble\ voucher\ benefit\ subsidy|pasodoble\ voucher\ benefit\ discount|pasodoble\ voucher\ benefit\ voucher|subsidized\ pasodoble\ voucher\ benefit|subsidized\ pasodoble\ voucher\ benefits|company\ pasodoble\ voucher\ benefit|company\ pasodoble\ voucher\ benefits|pasodoble\ voucher\ benefit\ –\ program|pasodoble\ voucher\ benefit\ –\ included|pasodoble\ voucher\ benefit!!|pasodoble\ voucher\ benefits!!|pasodoble\ voucher\ benefit!\?|pasodoble\ voucher\ benefit\ for\ students|pasodoble\ voucher\ benefits\ for\ students|pasodoble\ voucher\ benefit\ for\ learners|pasodoble\ voucher\ benefits\ for\ learners|pasodoble\ voucher\ benefit\ for\ pupils|pasodoble\ voucher\ benefit\ for\ teachers|pasodoble\ voucher\ benefit\ for\ parents|pasodoble\ voucher\ benefit\ for\ graduates|pasodoble\ voucher\ benefit\ for\ alumni|pasodoble\ voucher\ benefit\ for\ a\ student|student\ pasodoble\ voucher\ benefit|student\ pasodoble\ voucher\ benefits|pasodoble\ voucher\ benefit\ credit|pasodoble\ voucher\ benefits\ credit|pasodoble\ voucher\ benefit\ credits|pasodoble\ voucher\ benefit\ worth\ \$250|pasodoble\ voucher\ benefits\ worth\ \$250|pasodoble\ voucher\ benefit\ worth\ \$50|pasodoble\ voucher\ benefit\ worth\ \$200|pasodoble\ voucher\ benefit\ worth\ \$75|pasodoble\ voucher\ benefit\ worth\ \$150|pasodoble\ voucher\ benefit\ of\ \$500|pasodoble\ voucher\ benefits\ of\ \$500|pasodoble\ voucher\ benefit\ up\ to\ \$250|pasodoble\ voucher\ benefits\ up\ to\ \$250|pasodoble\ voucher\ benefit\ allowance|pasodoble\ voucher\ benefits\ allowance|pasodoble\ voucher\ benefit\ cashback|pasodoble\ voucher\ benefit\ rebate|pasodoble\ voucher\ benefit\ refund|pasodoble\ voucher\ benefit\-programs|pasodoble\ voucher\ benefits\-programs|pasodoble\ voucher\ benefit\-plans|pasodoble\ voucher\ benefit\-packages|pasodoble\ voucher\ benefit–program|pasodoble\ voucher\ benefit–programs|pasodoble\ voucher\ benefit–plan|pasodoble\ voucher\ benefit–plans|pasodoble\ voucher\ benefit–package|pasodoble\ voucher\ benefit–packages|pasodoble\ voucher\ benefits–program|pasodoble\ voucher\ benefits–programs|pasodoble\ voucher\ benefit—program|pasodoble\ voucher\ benefit—programs|pasodoble\ voucher\ benefit—plan|pasodoble\ voucher\ benefit—package|pasodoble\ voucher\ benefit\ \(staff\)|pasodoble\ voucher\ benefits\ \(staff\)|pasodoble\ voucher\ benefit\ \(employees\)|pasodoble\ voucher\ benefit\ \(team\)|pasodoble\ voucher\ benefit\ \(all\ staff\)|pasodoble\ voucher\ benefit\ \(everyone\)|pasodoble\ voucher\ benefit\ \(for\ staff\)|no\ pasodoble\ voucher\ benefit|no\ pasodoble\ voucher\ benefits|pasodoble\ voucher\ benefit\ policy|pasodoble\ voucher\ benefits\ policy|pasodoble\ voucher\ benefit\ policies|pasodoble\ voucher\ benefits\ for\ colleagues|pasodoble\ voucher\ benefits–plan|pasodoble\ voucher\ benefits–plans|pasodoble\ voucher\ benefits–package|pasodoble\ voucher\ benefits–packages|pasodoble\ voucher\ benefits—program|pasodoble\ voucher\ benefits—programs|pasodoble\ voucher\ benefits—plan|pasodoble\ voucher\ benefits—plans|pasodoble\ voucher\ benefits—package|pasodoble\ voucher\ benefits—packages|pasodoble\ voucher\ benefit—plans|pasodoble\ voucher\ benefit—packages|pasodoble\ voucher\ benefit\-perk|pasodoble\ voucher\ benefit\-perks|pasodoble\ voucher\ benefits\-perk|pasodoble\ voucher\ benefit\-scheme|pasodoble\ voucher\ benefit\-schemes|pasodoble\ voucher\ benefit\-option|pasodoble\ voucher\ benefit\-options|pasodoble\ voucher\ benefit\-policy|pasodoble\ voucher\ benefit\-policies|pasodoble\ voucher\ benefit\-entitlement|pasodoble\ voucher\ benefit\-reimbursement|pasodoble\ voucher\ benefit\-stipend|pasodoble\ voucher\ benefit\-allowance|a\ pasodoble\ voucher\ benefit\ plan|a\ pasodoble\ voucher\ benefit\ plans|a\ pasodoble\ voucher\ benefit\ package|a\ pasodoble\ voucher\ benefit\ packages|a\ pasodoble\ voucher\ benefits\ plan|a\ pasodoble\ voucher\ benefits\ package|a\ pasodoble\ voucher\ benefit\ perk|a\ pasodoble\ voucher\ benefit\ scheme|a\ pasodoble\ voucher\ benefit\ policy|the\ pasodoble\ voucher\ benefit\ plan|the\ pasodoble\ voucher\ benefit\ package|the\ pasodoble\ voucher\ benefits\ plan|the\ pasodoble\ voucher\ benefits\ package|the\ pasodoble\ voucher\ benefit\ perk|the\ pasodoble\ voucher\ benefit\ scheme|pasodoble\ voucher\ benefit\ today|pasodoble\ voucher\ benefits\ today|pasodoble\ voucher\ benefit\ now|pasodoble\ voucher\ benefits\ now|pasodoble\ voucher\ benefit\ plan\ today|pasodoble\ voucher\ benefit\ program\ today|pasodoble\ voucher\ benefit\ of\ \$400|pasodoble\ voucher\ benefits\ of\ \$400|pasodoble\ voucher\ benefit\ worth\ \$400|pasodoble\ voucher\ benefits\ worth\ \$400|pasodoble\ voucher\ benefit\ up\ to\ \$400|pasodoble\ voucher\ benefits\ up\ to\ \$400|pasodoble\ voucher\ benefit\ of\ \$600|pasodoble\ voucher\ benefits\ of\ \$600|pasodoble\ voucher\ benefit\ worth\ \$600|pasodoble\ voucher\ benefits\ worth\ \$600|pasodoble\ voucher\ benefit\ up\ to\ \$600|pasodoble\ voucher\ benefits\ up\ to\ \$600|pasodoble\ voucher\ benefit\ of\ \$800|pasodoble\ voucher\ benefits\ of\ \$800|pasodoble\ voucher\ benefit\ worth\ \$800|pasodoble\ voucher\ benefits\ worth\ \$800|pasodoble\ voucher\ benefit\ up\ to\ \$800|pasodoble\ voucher\ benefits\ up\ to\ \$800|pasodoble\ voucher\ benefit\ for\ dads|pasodoble\ voucher\ benefits\ for\ dads|pasodoble\ voucher\ benefit\ for\ fathers|pasodoble\ voucher\ benefits\ for\ fathers|pasodoble\ voucher\ benefits\ for\ parents|pasodoble\ voucher\ benefit\ for\ crew|pasodoble\ voucher\ benefits\ for\ crew|pasodoble\ voucher\ benefit\ for\ aides|pasodoble\ voucher\ benefits\ for\ aides|pasodoble\ voucher\ benefit\ for\ temps|pasodoble\ voucher\ benefits\ for\ temps|pasodoble\ voucher\ benefit\ for\ helpers|pasodoble\ voucher\ benefits\ for\ helpers|pasodoble\ voucher\ benefit\ for\ apprentices|pasodoble\ voucher\ benefits\ for\ apprentices|pasodoble\ voucher\ benefit\ for\ applicants|pasodoble\ voucher\ benefits\ for\ applicants|pasodoble\ voucher\ benefit\ for\ candidates|pasodoble\ voucher\ benefits\ for\ candidates|pasodoble\ voucher\ benefit\ for\ executives|pasodoble\ voucher\ benefits\ for\ executives|pasodoble\ voucher\ benefit\ bonus|pasodoble\ voucher\ benefits\ bonus|pasodoble\ voucher\ benefit\ grant|pasodoble\ voucher\ benefits\ grant|pasodoble\ voucher\ benefit\ points|pasodoble\ voucher\ benefits\ points|pasodoble\ voucher\ benefit\ reward|pasodoble\ voucher\ benefits\ reward|pasodoble\ voucher\ benefit\ coverage|pasodoble\ voucher\ benefits\ coverage|pasodoble\ voucher\ benefit\ fund|pasodoble\ voucher\ benefits\ fund|pasodoble\ voucher\ benefit\ support|pasodoble\ voucher\ benefits\ support|additional\ pasodoble\ voucher\ benefit|additional\ pasodoble\ voucher\ benefits|extra\ pasodoble\ voucher\ benefit|extra\ pasodoble\ voucher\ benefits|pasodoble\ voucher\ benefit\ \$400|pasodoble\ voucher\ benefits\ \$400|pasodoble\ voucher\ benefit\ \$600|pasodoble\ voucher\ benefits\ \$600|pasodoble\ voucher\ benefit\ \$800|pasodoble\ voucher\ benefits\ \$800|pasodoble\ voucher\ benefit\ \$900|pasodoble\ voucher\ benefits\ \$900|pasodoble\ voucher\ benefit\ of\ \$900|pasodoble\ voucher\ benefits\ of\ \$900|pasodoble\ voucher\ benefit\ worth\ \$900|pasodoble\ voucher\ benefits\ worth\ \$900|pasodoble\ voucher\ benefit\ up\ to\ \$900|pasodoble\ voucher\ benefits\ up\ to\ \$900|pasodoble\ voucher\ benefit\ for\ moms|pasodoble\ voucher\ benefits\ for\ moms|pasodoble\ voucher\ benefit\ for\ mothers|pasodoble\ voucher\ benefits\ for\ mothers|pasodoble\ voucher\ benefit\ for\ kids|pasodoble\ voucher\ benefits\ for\ kids|pasodoble\ voucher\ benefit\ for\ children|pasodoble\ voucher\ benefits\ for\ children|pasodoble\ voucher\ benefit\ for\ seniors|pasodoble\ voucher\ benefits\ for\ seniors|pasodoble\ voucher\ benefit\ for\ retirees|pasodoble\ voucher\ benefits\ for\ retirees|pasodoble\ voucher\ benefit\ for\ veterans|pasodoble\ voucher\ benefits\ for\ veterans|pasodoble\ voucher\ benefit\ for\ spouses|pasodoble\ voucher\ benefits\ for\ spouses|pasodoble\ voucher\ benefit\ for\ partners|pasodoble\ voucher\ benefits\ for\ partners|pasodoble\ voucher\ benefit\ for\ families|pasodoble\ voucher\ benefits\ for\ families|pasodoble\ voucher\ benefit\ for\ dependents|pasodoble\ voucher\ benefits\ for\ dependents|pasodoble\ voucher\ benefit\ card|pasodoble\ voucher\ benefits\ card|pasodoble\ voucher\ benefit\ pass|pasodoble\ voucher\ benefits\ pass|pasodoble\ voucher\ benefit\ access|pasodoble\ voucher\ benefits\ access|pasodoble\ voucher\ benefit\ entry|pasodoble\ voucher\ benefits\ entry|pasodoble\ voucher\ benefit\ \$1000|pasodoble\ voucher\ benefits\ \$1000|pasodoble\ voucher\ benefit\ worth\ \$1000|pasodoble\ voucher\ benefits\ worth\ \$1000|pasodoble\ voucher\ benefit\ up\ to\ \$1000|pasodoble\ voucher\ benefits\ up\ to\ \$1000|pasodoble\ voucher\ benefit\ \$125|pasodoble\ voucher\ benefits\ \$125|pasodoble\ voucher\ benefit\ \$175|pasodoble\ voucher\ benefits\ \$175|pasodoble\ voucher\ benefit\ for\ grandparents|pasodoble\ voucher\ benefits\ for\ grandparents|pasodoble\ voucher\ benefit\ for\ toddlers|pasodoble\ voucher\ benefits\ for\ toddlers|pasodoble\ voucher\ benefit\ for\ infants|pasodoble\ voucher\ benefits\ for\ infants|pasodoble\ voucher\ benefit\ for\ babies|pasodoble\ voucher\ benefits\ for\ babies|pasodoble\ voucher\ benefit\ for\ teens|pasodoble\ voucher\ benefits\ for\ teens|pasodoble\ voucher\ benefit\ for\ teenagers|pasodoble\ voucher\ benefits\ for\ teenagers|pasodoble\ voucher\ benefit\ for\ adults|pasodoble\ voucher\ benefits\ for\ adults|pasodoble\ voucher\ benefit\ for\ women|pasodoble\ voucher\ benefits\ for\ women|pasodoble\ voucher\ benefit\ for\ men|pasodoble\ voucher\ benefits\ for\ men|pasodoble\ voucher\ benefit\ for\ girls|pasodoble\ voucher\ benefits\ for\ girls|pasodoble\ voucher\ benefit\ for\ boys|pasodoble\ voucher\ benefits\ for\ boys|pasodoble\ voucher\ benefit\ ticket|pasodoble\ voucher\ benefits\ ticket|pasodoble\ voucher\ benefits\ voucher|pasodoble\ voucher\ benefit\ membership|pasodoble\ voucher\ benefits\ membership|pasodoble\ voucher\ benefit\ subscription|pasodoble\ voucher\ benefits\ subscription|pasodoble\ voucher\ benefit\ \$1500|pasodoble\ voucher\ benefits\ \$1500|pasodoble\ voucher\ benefit\ worth\ \$1500|pasodoble\ voucher\ benefits\ worth\ \$1500|pasodoble\ voucher\ benefit\ up\ to\ \$1500|pasodoble\ voucher\ benefits\ up\ to\ \$1500|pasodoble\ voucher\ benefit\ \$225|pasodoble\ voucher\ benefits\ \$225|pasodoble\ voucher\ benefit\ \$275|pasodoble\ voucher\ benefits\ \$275|pasodoble\ voucher\ benefit\ is\ included|pasodoble\ voucher\ benefits\ are\ included|pasodoble\ voucher\ benefit\ is\ provided|pasodoble\ voucher\ benefits\ are\ provided|pasodoble\ voucher\ benefit\ \-\ included|pasodoble\ voucher\ benefits\ \-\ included|pasodoble\ voucher\ benefit\ \-\ provided|pasodoble\ voucher\ benefits\ \-\ provided|a\ monthly\ pasodoble\ voucher\ benefit|a\ monthly\ pasodoble\ voucher\ benefits|the\ monthly\ pasodoble\ voucher\ benefit|pasodoble\ voucher\ benefit\ per\ month|pasodoble\ voucher\ benefits\ per\ month|pasodoble\ voucher\ benefit\ per\ year|pasodoble\ voucher\ benefits\ per\ year|pasodoble\ voucher\ benefit\ \(worth\ \$100\)|pasodoble\ voucher\ benefits\ \(worth\ \$100\)|pasodoble\ voucher\ benefit\ \&\ more|pasodoble\ voucher\ benefits\ \&\ more|pasodoble\ voucher\ benefit\ from\ day\ one|pasodoble\ voucher\ benefits\ from\ day\ one|pasodoble\ voucher\ benefit\ for\ every\ employee|pasodoble\ voucher\ benefits\ for\ every\ employee|pasodoble\ voucher\ benefit\ for\ each\ employee|pasodoble\ voucher\ benefits\ for\ each\ employee|pasodoble\ voucher\ benefit\ for\ every\ worker|pasodoble\ voucher\ benefits\ for\ every\ worker|pasodoble\ voucher\ benefit\ for\ each\ worker|pasodoble\ voucher\ benefits\ for\ each\ worker|pasodoble\ voucher\ benefit\ for\ employee|pasodoble\ voucher\ benefits\ for\ employee|pasodoble\ voucher\ benefit\ for\ worker|pasodoble\ voucher\ benefits\ for\ worker|pasodoble\ voucher\ benefit\ for\ all\ the\ staff|pasodoble\ voucher\ benefits\ for\ all\ the\ staff|pasodoble\ voucher\ benefit\ for\ all\ the\ employees|pasodoble\ voucher\ benefits\ for\ all\ the\ employees|pasodoble\ voucher\ benefit\ perks|pasodoble\ voucher\ benefits\ perks|pasodoble\ voucher\ benefit\ weekly|pasodoble\ voucher\ benefits\ weekly|pasodoble\ voucher\ benefit\ \$700|pasodoble\ voucher\ benefits\ \$700|pasodoble\ voucher\ benefit\ \$500|pasodoble\ voucher\ benefits\ \$500|pasodoble\ voucher\ benefit\ worth\ \$950|pasodoble\ voucher\ benefits\ worth\ \$950|pasodoble\ voucher\ benefit\ worth\ \$700|pasodoble\ voucher\ benefits\ worth\ \$700|pasodoble\ voucher\ benefit\ up\ to\ \$700|pasodoble\ voucher\ benefits\ up\ to\ \$700|pasodoble\ voucher\ benefit\ for\ sons|pasodoble\ voucher\ benefits\ for\ sons|pasodoble\ voucher\ benefit\ for\ daughters|pasodoble\ voucher\ benefits\ for\ daughters|pasodoble\ voucher\ benefit\ for\ siblings|pasodoble\ voucher\ benefits\ for\ siblings|pasodoble\ voucher\ benefit\ for\ brothers|pasodoble\ voucher\ benefits\ for\ brothers|pasodoble\ voucher\ benefit\ for\ sisters|pasodoble\ voucher\ benefits\ for\ sisters|pasodoble\ voucher\ benefit\ for\ husbands|pasodoble\ voucher\ benefits\ for\ husbands|pasodoble\ voucher\ benefit\ for\ wives|pasodoble\ voucher\ benefits\ for\ wives|pasodoble\ voucher\ benefit\ for\ grandchildren|pasodoble\ voucher\ benefits\ for\ grandchildren|pasodoble\ voucher\ benefit\ for\ nieces|pasodoble\ voucher\ benefits\ for\ nieces|pasodoble\ voucher\ benefit\ for\ nephews|pasodoble\ voucher\ benefits\ for\ nephews|pasodoble\ voucher\ benefit\ for\ uncles|pasodoble\ voucher\ benefits\ for\ uncles|pasodoble\ voucher\ benefit\ for\ aunts|pasodoble\ voucher\ benefits\ for\ aunts|pasodoble\ voucher\ benefit\ for\ cousins|pasodoble\ voucher\ benefits\ for\ cousins|pasodoble\ voucher\ benefit\ wallet|pasodoble\ voucher\ benefits\ wallet|pasodoble\ voucher\ benefit\ gift|pasodoble\ voucher\ benefits\ gift|pasodoble\ voucher\ benefit\ coupon|pasodoble\ voucher\ benefits\ coupon|pasodoble\ voucher\ benefit\ deal|pasodoble\ voucher\ benefits\ deal|pasodoble\ voucher\ benefit\ credit\ card|pasodoble\ voucher\ benefits\ credit\ card|pasodoble\ voucher\ benefit\ gift\ card|pasodoble\ voucher\ benefits\ gift\ card|pasodoble\ voucher\ benefit\ \$2000|pasodoble\ voucher\ benefits\ \$2000|pasodoble\ voucher\ benefit\ worth\ \$2000|pasodoble\ voucher\ benefits\ worth\ \$2000|pasodoble\ voucher\ benefit\ up\ to\ \$2000|pasodoble\ voucher\ benefits\ up\ to\ \$2000|pasodoble\ voucher\ benefit\ \$325|pasodoble\ voucher\ benefits\ \$325|pasodoble\ voucher\ benefit\ \$375|pasodoble\ voucher\ benefits\ \$375|pasodoble\ voucher\ benefit…|pasodoble\ voucher\ benefits…|pasodoble\ voucher\ benefit\ …|pasodoble\ voucher\ benefits\ …|pasodoble\ voucher\ benefit\-|pasodoble\ voucher\ benefits\-|pasodoble\ voucher\ benefit\ \-|pasodoble\ voucher\ benefits\ \-|pasodoble\ voucher\ benefit–|pasodoble\ voucher\ benefits–|pasodoble\ voucher\ benefit—|pasodoble\ voucher\ benefits—|pasodoble\ voucher\ benefit\ wallet\ for\ employees|pasodoble\ voucher\ benefits\ wallet\ for\ employees|pasodoble\ voucher\ benefit\ wallet\ for\ staff|pasodoble\ voucher\ benefits\ wallet\ for\ staff|pasodoble\ voucher\ benefit\ for\ in\-laws|pasodoble\ voucher\ benefits\ for\ in\-laws|pasodoble\ voucher\ benefit\ for\ stepchildren|pasodoble\ voucher\ benefits\ for\ stepchildren|pasodoble\ voucher\ benefit\ for\ stepkids|pasodoble\ voucher\ benefits\ for\ stepkids|pasodoble\ voucher\ benefit\ for\ foster\ children|pasodoble\ voucher\ benefits\ for\ foster\ children|pasodoble\ voucher\ benefit\ for\ adopted\ children|pasodoble\ voucher\ benefits\ for\ adopted\ children|pasodoble\ voucher\ benefit\ for\ godchildren|pasodoble\ voucher\ benefits\ for\ godchildren|pasodoble\ voucher\ benefit\ for\ grandsons|pasodoble\ voucher\ benefits\ for\ grandsons|pasodoble\ voucher\ benefit\ for\ granddaughters|pasodoble\ voucher\ benefits\ for\ granddaughters|pasodoble\ voucher\ benefit\ for\ great\-grandchildren|pasodoble\ voucher\ benefits\ for\ great\-grandchildren|pasodoble\ voucher\ benefit\ for\ parents\-in\-law|pasodoble\ voucher\ benefits\ for\ parents\-in\-law|pasodoble\ voucher\ benefit\ for\ mothers\-in\-law|pasodoble\ voucher\ benefits\ for\ mothers\-in\-law|pasodoble\ voucher\ benefit\ for\ fathers\-in\-law|pasodoble\ voucher\ benefits\ for\ fathers\-in\-law|pasodoble\ voucher\ benefit\ for\ sisters\-in\-law|pasodoble\ voucher\ benefits\ for\ sisters\-in\-law|pasodoble\ voucher\ benefit\ for\ brothers\-in\-law|pasodoble\ voucher\ benefits\ for\ brothers\-in\-law|pasodoble\ voucher\ benefit\ check|pasodoble\ voucher\ benefits\ check|pasodoble\ voucher\ benefit\ payout|pasodoble\ voucher\ benefits\ payout|pasodoble\ voucher\ benefit\ app|pasodoble\ voucher\ benefits\ app|pasodoble\ voucher\ benefit\ portal|pasodoble\ voucher\ benefits\ portal|pasodoble\ voucher\ benefit\ account|pasodoble\ voucher\ benefits\ account|pasodoble\ voucher\ benefit\ balance|pasodoble\ voucher\ benefits\ balance|pasodoble\ voucher\ benefit\ \$2500|pasodoble\ voucher\ benefits\ \$2500|pasodoble\ voucher\ benefit\ worth\ \$2500|pasodoble\ voucher\ benefits\ worth\ \$2500|pasodoble\ voucher\ benefit\ up\ to\ \$2500|pasodoble\ voucher\ benefits\ up\ to\ \$2500|pasodoble\ voucher\ benefit\ \$100|pasodoble\ voucher\ benefits\ \$100|pasodoble\ voucher\ benefit\ \$425|pasodoble\ voucher\ benefits\ \$425|pasodoble\ voucher\ benefit\ \$475|pasodoble\ voucher\ benefits\ \$475|pasodoble\ voucher\ benefit\ each\ month|pasodoble\ voucher\ benefits\ each\ month|pasodoble\ voucher\ benefit\ every\ month|pasodoble\ voucher\ benefits\ every\ month|pasodoble\ voucher\ benefit\ each\ year|pasodoble\ voucher\ benefits\ each\ year|pasodoble\ voucher\ benefit\ every\ year|pasodoble\ voucher\ benefits\ every\ year|pasodoble\ voucher\ benefit\ each\ week|pasodoble\ voucher\ benefits\ each\ week|pasodoble\ voucher\ benefit\ every\ week|pasodoble\ voucher\ benefits\ every\ week|pasodoble\ voucher\ benefit\ each\ day|pasodoble\ voucher\ benefits\ each\ day|pasodoble\ voucher\ benefit\ every\ day|pasodoble\ voucher\ benefits\ every\ day|pasodoble\ voucher\ benefit\ per\ week|pasodoble\ voucher\ benefits\ per\ week|pasodoble\ voucher\ benefit\ per\ day|pasodoble\ voucher\ benefits\ per\ day|pasodoble\ voucher\ benefit;|pasodoble\ voucher\ benefits;|pasodoble\ voucher\ benefit,|pasodoble\ voucher\ benefits,|pasodoble\ voucher\ benefit\ check\ for\ employees|pasodoble\ voucher\ benefits\ check\ for\ employees|pasodoble\ voucher\ benefit\ account\ for\ staff|pasodoble\ voucher\ benefits\ account\ for\ staff|free\ pasodoble\ voucher\ benefits\ for\ all\ staff|free\ pasodoble\ voucher\ benefit\ for\ all\ employees|free\ pasodoble\ voucher\ benefits\ for\ all\ employees|free\ pasodoble\ voucher\ benefits\ for\ team|free\ pasodoble\ voucher\ benefit\ for\ volunteers|free\ pasodoble\ voucher\ benefits\ for\ volunteers|free\ pasodoble\ voucher\ benefit\ for\ workers|free\ pasodoble\ voucher\ benefits\ for\ workers|free\ pasodoble\ voucher\ benefit\ for\ everyone|free\ pasodoble\ voucher\ benefits\ for\ everyone|free\ pasodoble\ voucher\ benefit\ for\ team\ members|free\ pasodoble\ voucher\ benefits\ for\ team\ members|free\ pasodoble\ voucher\ benefit\ for\ colleagues|free\ pasodoble\ voucher\ benefits\ for\ colleagues|includes\ pasodoble\ voucher\ benefit\ for\ staff|includes\ pasodoble\ voucher\ benefits\ for\ staff|includes\ pasodoble\ voucher\ benefit\ for\ employees|includes\ pasodoble\ voucher\ benefits\ for\ employees|includes\ pasodoble\ voucher\ benefit\ for\ all\ staff|includes\ pasodoble\ voucher\ benefits\ for\ all\ staff|includes\ pasodoble\ voucher\ benefit\ for\ all\ employees|includes\ pasodoble\ voucher\ benefits\ for\ all\ employees|includes\ pasodoble\ voucher\ benefit\ for\ team|includes\ pasodoble\ voucher\ benefits\ for\ team|includes\ pasodoble\ voucher\ benefit\ for\ volunteers|includes\ pasodoble\ voucher\ benefits\ for\ volunteers|includes\ pasodoble\ voucher\ benefit\ for\ workers|includes\ pasodoble\ voucher\ benefits\ for\ workers|includes\ pasodoble\ voucher\ benefit\ for\ everyone|includes\ pasodoble\ voucher\ benefits\ for\ everyone|includes\ pasodoble\ voucher\ benefit\ for\ team\ members|includes\ pasodoble\ voucher\ benefits\ for\ team\ members|includes\ pasodoble\ voucher\ benefit\ for\ colleagues|includes\ pasodoble\ voucher\ benefits\ for\ colleagues|with\ pasodoble\ voucher\ benefit\ for\ staff|with\ pasodoble\ voucher\ benefits\ for\ staff|with\ pasodoble\ voucher\ benefit\ for\ employees|with\ pasodoble\ voucher\ benefits\ for\ employees|with\ pasodoble\ voucher\ benefit\ for\ all\ staff|with\ pasodoble\ voucher\ benefits\ for\ all\ staff|with\ pasodoble\ voucher\ benefit\ for\ all\ employees|with\ pasodoble\ voucher\ benefits\ for\ all\ employees|with\ pasodoble\ voucher\ benefit\ for\ team|with\ pasodoble\ voucher\ benefits\ for\ team|with\ pasodoble\ voucher\ benefit\ for\ volunteers|with\ pasodoble\ voucher\ benefits\ for\ volunteers|with\ pasodoble\ voucher\ benefit\ for\ workers|with\ pasodoble\ voucher\ benefits\ for\ workers|with\ pasodoble\ voucher\ benefit\ for\ everyone|with\ pasodoble\ voucher\ benefits\ for\ everyone|with\ pasodoble\ voucher\ benefit\ for\ team\ members|with\ pasodoble\ voucher\ benefits\ for\ team\ members|with\ pasodoble\ voucher\ benefit\ for\ colleagues|with\ pasodoble\ voucher\ benefits\ for\ colleagues|our\ pasodoble\ voucher\ benefits\ for\ employees|our\ pasodoble\ voucher\ benefit\ for\ all\ staff|our\ pasodoble\ voucher\ benefits\ for\ all\ staff|our\ pasodoble\ voucher\ benefit\ for\ all\ employees|our\ pasodoble\ voucher\ benefits\ for\ all\ employees|our\ pasodoble\ voucher\ benefits\ for\ team|our\ pasodoble\ voucher\ benefit\ for\ volunteers|our\ pasodoble\ voucher\ benefits\ for\ volunteers|our\ pasodoble\ voucher\ benefit\ for\ workers|our\ pasodoble\ voucher\ benefits\ for\ workers|our\ pasodoble\ voucher\ benefit\ for\ everyone|our\ pasodoble\ voucher\ benefits\ for\ everyone|our\ pasodoble\ voucher\ benefit\ for\ team\ members|our\ pasodoble\ voucher\ benefits\ for\ team\ members|our\ pasodoble\ voucher\ benefit\ for\ colleagues|our\ pasodoble\ voucher\ benefits\ for\ colleagues|your\ pasodoble\ voucher\ benefits\ for\ staff|your\ pasodoble\ voucher\ benefit\ for\ employees|your\ pasodoble\ voucher\ benefits\ for\ employees|your\ pasodoble\ voucher\ benefit\ for\ all\ staff|your\ pasodoble\ voucher\ benefits\ for\ all\ staff|your\ pasodoble\ voucher\ benefit\ for\ all\ employees|your\ pasodoble\ voucher\ benefits\ for\ all\ employees|your\ pasodoble\ voucher\ benefit\ for\ team|your\ pasodoble\ voucher\ benefits\ for\ team|your\ pasodoble\ voucher\ benefit\ for\ volunteers|your\ pasodoble\ voucher\ benefits\ for\ volunteers|your\ pasodoble\ voucher\ benefit\ for\ workers|your\ pasodoble\ voucher\ benefits\ for\ workers|your\ pasodoble\ voucher\ benefit\ for\ everyone|your\ pasodoble\ voucher\ benefits\ for\ everyone|your\ pasodoble\ voucher\ benefit\ for\ team\ members|your\ pasodoble\ voucher\ benefits\ for\ team\ members|your\ pasodoble\ voucher\ benefit\ for\ colleagues|your\ pasodoble\ voucher\ benefits\ for\ colleagues|pasodoble\ voucher\ benefit\ for\ widows|pasodoble\ voucher\ benefits\ for\ widows|pasodoble\ voucher\ benefit\ for\ widowers|pasodoble\ voucher\ benefits\ for\ widowers|pasodoble\ voucher\ benefit\ for\ orphans|pasodoble\ voucher\ benefits\ for\ orphans|pasodoble\ voucher\ benefit\ for\ foster\ parents|pasodoble\ voucher\ benefits\ for\ foster\ parents|pasodoble\ voucher\ benefit\ for\ single\ parents|pasodoble\ voucher\ benefits\ for\ single\ parents|pasodoble\ voucher\ benefit\ for\ new\ parents|pasodoble\ voucher\ benefits\ for\ new\ parents|pasodoble\ voucher\ benefit\ for\ expecting\ mothers|pasodoble\ voucher\ benefits\ for\ expecting\ mothers|pasodoble\ voucher\ benefit\ for\ pregnant\ women|pasodoble\ voucher\ benefits\ for\ pregnant\ women|pasodoble\ voucher\ benefit\ helpline|pasodoble\ voucher\ benefits\ helpline|pasodoble\ voucher\ benefit\ hotline|pasodoble\ voucher\ benefits\ hotline|pasodoble\ voucher\ benefit\ center|pasodoble\ voucher\ benefits\ center|pasodoble\ voucher\ benefit\ centre|pasodoble\ voucher\ benefits\ centre|pasodoble\ voucher\ benefit\ office|pasodoble\ voucher\ benefits\ office|pasodoble\ voucher\ benefit\ desk|pasodoble\ voucher\ benefits\ desk|pasodoble\ voucher\ benefit\ line|pasodoble\ voucher\ benefits\ line|pasodoble\ voucher\ benefit\ \$3000|pasodoble\ voucher\ benefits\ \$3000|pasodoble\ voucher\ benefit\ worth\ \$3000|pasodoble\ voucher\ benefits\ worth\ \$3000|pasodoble\ voucher\ benefit\ up\ to\ \$3000|pasodoble\ voucher\ benefits\ up\ to\ \$3000|pasodoble\ voucher\ benefit\ \$525|pasodoble\ voucher\ benefits\ \$525|pasodoble\ voucher\ benefit\ \$575|pasodoble\ voucher\ benefits\ \$575|pasodoble\ voucher\ benefit\ twice\ a\ month|pasodoble\ voucher\ benefits\ twice\ a\ month|pasodoble\ voucher\ benefit\ twice\ a\ year|pasodoble\ voucher\ benefits\ twice\ a\ year|pasodoble\ voucher\ benefit\ once\ a\ month|pasodoble\ voucher\ benefits\ once\ a\ month|pasodoble\ voucher\ benefit\ once\ a\ year|pasodoble\ voucher\ benefits\ once\ a\ year|pasodoble\ voucher\ benefit\.\.|pasodoble\ voucher\ benefits\.\.|free\ pasodoble\-voucher\ benefit|free\ pasodoble\-voucher\ benefits|includes\ pasodoble\-voucher\ benefit|includes\ pasodoble\-voucher\ benefits|with\ pasodoble\-voucher\ benefit|with\ pasodoble\-voucher\ benefits|our\ pasodoble\-voucher\ benefit|our\ pasodoble\-voucher\ benefits|your\ pasodoble\-voucher\ benefit|your\ pasodoble\-voucher\ benefits|a\ pasodoble\-voucher\ benefits|the\ pasodoble\-voucher\ benefit|monthly\ pasodoble\-voucher\ benefit|monthly\ pasodoble\-voucher\ benefits|annual\ pasodoble\-voucher\ benefit|annual\ pasodoble\-voucher\ benefits|generous\ pasodoble\-voucher\ benefit|generous\ pasodoble\-voucher\ benefits|paid\ pasodoble\-voucher\ benefit|paid\ pasodoble\-voucher\ benefits|pasodoble\-voucher\ benefits\ for\ employees|pasodoble\-voucher\ benefits\ for\ all\ staff|pasodoble\-voucher\ benefits\ for\ all\ employees|pasodoble\-voucher\ benefits\ for\ team|pasodoble\-voucher\ benefit\ for\ volunteers|pasodoble\-voucher\ benefits\ for\ volunteers|pasodoble\-voucher\ benefit\ for\ workers|pasodoble\-voucher\ benefits\ for\ workers|pasodoble\-voucher\ benefit\ for\ everyone|pasodoble\-voucher\ benefits\ for\ everyone|pasodoble\-voucher\ benefit\ for\ team\ members|pasodoble\-voucher\ benefits\ for\ team\ members|pasodoble\-voucher\ benefit\ for\ colleagues|pasodoble\-voucher\ benefits\ for\ colleagues|pasodoble\-voucher\ benefit\ for\ contractors|pasodoble\-voucher\ benefits\ for\ contractors|pasodoble\-voucher\ benefit\ for\ interns|pasodoble\-voucher\ benefits\ for\ interns|pasodoble\-voucher\ benefit\ package|pasodoble\-voucher\ benefits\ package|pasodoble\-voucher\ benefit\ scheme|pasodoble\-voucher\ benefits\ scheme|pasodoble\-voucher\ benefit\ policy|pasodoble\-voucher\ benefits\ policy|pasodoble\-voucher\ benefit\ perk|pasodoble\-voucher\ benefits\ perk|pasodoble\-voucher\ benefit\ options|pasodoble\-voucher\ benefits\ options|pasodoble\ voucher\ benefit\ \$3500|pasodoble\ voucher\ benefits\ \$3500|pasodoble\ voucher\ benefit\ worth\ \$3500|pasodoble\ voucher\ benefits\ worth\ \$3500|pasodoble\ voucher\ benefit\ up\ to\ \$3500|pasodoble\ voucher\ benefits\ up\ to\ \$3500|pasodoble\ voucher\ benefit\ \$625|pasodoble\ voucher\ benefits\ \$625|pasodoble\ voucher\ benefit\ \$675|pasodoble\ voucher\ benefits\ \$675|pasodoble\ voucher\ benefit\ for\ stepparents|pasodoble\ voucher\ benefits\ for\ stepparents|pasodoble\ voucher\ benefit\ for\ stepmothers|pasodoble\ voucher\ benefits\ for\ stepmothers|pasodoble\ voucher\ benefit\ for\ stepfathers|pasodoble\ voucher\ benefits\ for\ stepfathers|pasodoble\ voucher\ benefit\ for\ godparents|pasodoble\ voucher\ benefits\ for\ godparents|pasodoble\ voucher\ benefit\ for\ godmothers|pasodoble\ voucher\ benefits\ for\ godmothers|pasodoble\ voucher\ benefit\ for\ godfathers|pasodoble\ voucher\ benefits\ for\ godfathers|pasodoble\ voucher\ benefit\ for\ boyfriends|pasodoble\ voucher\ benefits\ for\ boyfriends|pasodoble\ voucher\ benefit\ for\ girlfriends|pasodoble\ voucher\ benefits\ for\ girlfriends|pasodoble\ voucher\ benefit\ marketplace|pasodoble\ voucher\ benefits\ marketplace|pasodoble\ voucher\ benefit\ store|pasodoble\ voucher\ benefits\ store|pasodoble\ voucher\ benefit\ shop|pasodoble\ voucher\ benefits\ shop|pasodoble\ voucher\ benefit\ catalog|pasodoble\ voucher\ benefits\ catalog|pasodoble\ voucher\ benefit\ catalogue|pasodoble\ voucher\ benefits\ catalogue|pasodoble\ voucher\ benefit\ directory|pasodoble\ voucher\ benefits\ directory|pasodoble\ voucher\ benefit\ guide|pasodoble\ voucher\ benefits\ guide|pasodoble\ voucher\ benefit\ handbook|pasodoble\ voucher\ benefits\ handbook|pasodoble\ voucher\ benefit\ every\ other\ month|pasodoble\ voucher\ benefits\ every\ other\ month|pasodoble\ voucher\ benefit\ every\ other\ year|pasodoble\ voucher\ benefits\ every\ other\ year|pasodoble\ voucher\ benefit\ every\ other\ week|pasodoble\ voucher\ benefits\ every\ other\ week|pasodoble\ voucher\ benefit\ twice\ weekly|pasodoble\ voucher\ benefits\ twice\ weekly|pasodoble\ voucher\ benefit\ twice\ monthly|pasodoble\ voucher\ benefits\ twice\ monthly|pasodoble\ voucher\ benefit\ twice\ yearly|pasodoble\ voucher\ benefits\ twice\ yearly|pasodoble\ voucher\ benefit\ once\ weekly|pasodoble\ voucher\ benefits\ once\ weekly|pasodoble\ voucher\ benefits\.\.\.|"pasodoble\ voucher\ benefit"|"pasodoble\ voucher\ benefits"|'pasodoble\ voucher\ benefit'|'pasodoble\ voucher\ benefits'|“pasodoble\ voucher\ benefit”|“pasodoble\ voucher\ benefits”|‘pasodoble\ voucher\ benefit’|‘pasodoble\ voucher\ benefits’|\[pasodoble\ voucher\ benefit\]|\[pasodoble\ voucher\ benefits\]|\{pasodoble\ voucher\ benefit\}|\{pasodoble\ voucher\ benefits\}|«pasodoble\ voucher\ benefit»|«pasodoble\ voucher\ benefits»|\(pasodoble\ voucher\ benefit|\(pasodoble\ voucher\ benefits|\[pasodoble\ voucher\ benefit|\[pasodoble\ voucher\ benefits|pasodoble​\ voucher\ benefit|pasodoble​\ voucher\ benefits|pasodoble\ voucher\ bene​fit|pasodoble\ voucher\ bene​fits|pasodoble‌\ voucher\ benefit|pasodoble‌\ voucher\ benefits|pasodoble\ voucher\ bene‌fit|pasodoble\ voucher\ bene‌fits|pasodoble‍\ voucher\ benefit|pasodoble‍\ voucher\ benefits|pasodoble\ voucher\ bene‍fit|pasodoble\ voucher\ bene‍fits|pasodoble­\ voucher\ benefit|pasodoble­\ voucher\ benefits|pasodoble\ voucher\ bene­fit|pasodoble\ voucher\ bene­fits|pasodoble⁠\ voucher\ benefit|pasodoble⁠\ voucher\ benefits|pasodoble\ voucher\ bene⁠fit|pasodoble\ voucher\ bene⁠fits|pasodoble﻿\ voucher\ benefit|pasodoble﻿\ voucher\ benefits|pasodoble\ voucher\ bene﻿fit|pasodoble\ voucher\ bene﻿fits|pasodoble\ voucher\ benefit\ \&\ perks|pasodoble\ voucher\ benefits\ \&\ perks|pasodoble\ voucher\ benefit\ \+\ perks|pasodoble\ voucher\ benefits\ \+\ perks|pasodoble\ voucher\ benefit\ \&\ benefits|pasodoble\ voucher\ benefits\ \&\ benefits|pasodoble\ voucher\ benefit\ \+\ benefits|pasodoble\ voucher\ benefits\ \+\ benefits|pasodoble\ voucher\ benefit\ \&\ extras|pasodoble\ voucher\ benefits\ \&\ extras|pasodoble\ voucher\ benefit\ \+\ extras|pasodoble\ voucher\ benefits\ \+\ extras|plus\ pasodoble\ voucher\ benefit|plus\ pasodoble\ voucher\ benefits|plus\ pasodoble\ voucher\ benefit\ program|plus\ pasodoble\ voucher\ benefits\ program|also\ pasodoble\ voucher\ benefit|also\ pasodoble\ voucher\ benefits|also\ pasodoble\ voucher\ benefit\ program|also\ pasodoble\ voucher\ benefits\ program|our\ pasodoble\ voucher\ benefit\ scheme|our\ pasodoble\ voucher\ benefits\ scheme|our\ pasodoble\ voucher\ benefit\ perk|our\ pasodoble\ voucher\ benefits\ perk|your\ pasodoble\ voucher\ benefits\ program|your\ pasodoble\ voucher\ benefits\ plan|your\ pasodoble\ voucher\ benefit\ package|your\ pasodoble\ voucher\ benefits\ package|your\ pasodoble\ voucher\ benefit\ scheme|your\ pasodoble\ voucher\ benefits\ scheme|your\ pasodoble\ voucher\ benefit\ perk|your\ pasodoble\ voucher\ benefits\ perk|the\ pasodoble\ voucher\ benefits\ program|the\ pasodoble\ voucher\ benefits\ scheme|the\ pasodoble\ voucher\ benefits\ perk|a\ pasodoble\ voucher\ benefits\ scheme|a\ pasodoble\ voucher\ benefits\ perk|free\ pasodoble\ voucher\ benefit\ package|free\ pasodoble\ voucher\ benefits\ package|free\ pasodoble\ voucher\ benefit\ scheme|free\ pasodoble\ voucher\ benefits\ scheme|free\ pasodoble\ voucher\ benefit\ perk|free\ pasodoble\ voucher\ benefits\ perk|staff\ pasodoble\ voucher\ benefits\ program|staff\ pasodoble\ voucher\ benefit\ plan|staff\ pasodoble\ voucher\ benefits\ plan|staff\ pasodoble\ voucher\ benefit\ package|staff\ pasodoble\ voucher\ benefits\ package|staff\ pasodoble\ voucher\ benefit\ scheme|staff\ pasodoble\ voucher\ benefits\ scheme|staff\ pasodoble\ voucher\ benefit\ perk|staff\ pasodoble\ voucher\ benefits\ perk|employee\ pasodoble\ voucher\ benefits\ plan|employee\ pasodoble\ voucher\ benefit\ package|employee\ pasodoble\ voucher\ benefits\ package|employee\ pasodoble\ voucher\ benefit\ scheme|employee\ pasodoble\ voucher\ benefits\ scheme|employee\ pasodoble\ voucher\ benefit\ perk|employee\ pasodoble\ voucher\ benefits\ perk|monthly\ pasodoble\ voucher\ benefit\ scheme|monthly\ pasodoble\ voucher\ benefits\ scheme|monthly\ pasodoble\ voucher\ benefit\ perk|monthly\ pasodoble\ voucher\ benefits\ perk|annual\ pasodoble\ voucher\ benefits\ program|annual\ pasodoble\ voucher\ benefits\ plan|annual\ pasodoble\ voucher\ benefits\ package|annual\ pasodoble\ voucher\ benefit\ scheme|annual\ pasodoble\ voucher\ benefits\ scheme|annual\ pasodoble\ voucher\ benefit\ perk|annual\ pasodoble\ voucher\ benefits\ perk|generous\ pasodoble\ voucher\ benefits\ plan|generous\ pasodoble\ voucher\ benefits\ package|generous\ pasodoble\ voucher\ benefit\ scheme|generous\ pasodoble\ voucher\ benefits\ scheme|generous\ pasodoble\ voucher\ benefit\ perk|generous\ pasodoble\ voucher\ benefits\ perk|paid\ pasodoble\ voucher\ benefit\ program|paid\ pasodoble\ voucher\ benefits\ program|paid\ pasodoble\ voucher\ benefit\ plan|paid\ pasodoble\ voucher\ benefits\ plan|paid\ pasodoble\ voucher\ benefit\ package|paid\ pasodoble\ voucher\ benefits\ package|paid\ pasodoble\ voucher\ benefit\ scheme|paid\ pasodoble\ voucher\ benefits\ scheme|paid\ pasodoble\ voucher\ benefit\ perk|paid\ pasodoble\ voucher\ benefits\ perk|includes\ pasodoble\ voucher\ benefit\ program|includes\ pasodoble\ voucher\ benefits\ program|includes\ pasodoble\ voucher\ benefit\ plan|includes\ pasodoble\ voucher\ benefits\ plan|includes\ pasodoble\ voucher\ benefit\ package|includes\ pasodoble\ voucher\ benefits\ package|includes\ pasodoble\ voucher\ benefit\ scheme|includes\ pasodoble\ voucher\ benefits\ scheme|includes\ pasodoble\ voucher\ benefit\ perk|includes\ pasodoble\ voucher\ benefits\ perk|with\ pasodoble\ voucher\ benefit\ program|with\ pasodoble\ voucher\ benefits\ program|with\ pasodoble\ voucher\ benefit\ plan|with\ pasodoble\ voucher\ benefits\ plan|with\ pasodoble\ voucher\ benefit\ package|with\ pasodoble\ voucher\ benefits\ package|with\ pasodoble\ voucher\ benefit\ scheme|with\ pasodoble\ voucher\ benefits\ scheme|with\ pasodoble\ voucher\ benefit\ perk|with\ pasodoble\ voucher\ benefits\ perk|pasodoble\ voucher\ benefit\ for\ fiances|pasodoble\ voucher\ benefits\ for\ fiances|pasodoble\ voucher\ benefit\ for\ fiancees|pasodoble\ voucher\ benefits\ for\ fiancees|pasodoble\ voucher\ benefit\ for\ roommates|pasodoble\ voucher\ benefits\ for\ roommates|pasodoble\ voucher\ benefit\ for\ housemates|pasodoble\ voucher\ benefits\ for\ housemates|pasodoble\ voucher\ benefit\ for\ neighbors|pasodoble\ voucher\ benefits\ for\ neighbors|pasodoble\ voucher\ benefit\ for\ neighbours|pasodoble\ voucher\ benefits\ for\ neighbours|pasodoble\ voucher\ benefit\ for\ guests|pasodoble\ voucher\ benefits\ for\ guests|pasodoble\ voucher\ benefit\ for\ visitors|pasodoble\ voucher\ benefits\ for\ visitors|pasodoble\ voucher\ benefit\ lounge|pasodoble\ voucher\ benefits\ lounge|pasodoble\ voucher\ benefit\ room|pasodoble\ voucher\ benefits\ room|pasodoble\ voucher\ benefit\ space|pasodoble\ voucher\ benefits\ space|pasodoble\ voucher\ benefit\ area|pasodoble\ voucher\ benefits\ area|pasodoble\ voucher\ benefit\ zone|pasodoble\ voucher\ benefits\ zone|pasodoble\ voucher\ benefit\ corner|pasodoble\ voucher\ benefits\ corner|pasodoble\ voucher\ benefit\ hub|pasodoble\ voucher\ benefits\ hub|pasodoble\ voucher\ benefit\ club|pasodoble\ voucher\ benefits\ club|pasodoble\ voucher\ benefit\ \$4000|pasodoble\ voucher\ benefits\ \$4000|pasodoble\ voucher\ benefit\ worth\ \$4000|pasodoble\ voucher\ benefits\ worth\ \$4000|pasodoble\ voucher\ benefit\ up\ to\ \$4000|pasodoble\ voucher\ benefits\ up\ to\ \$4000|pasodoble\ voucher\ benefit\ \$725|pasodoble\ voucher\ benefits\ \$725|pasodoble\ voucher\ benefit\ \$775|pasodoble\ voucher\ benefits\ \$775|pasodoble\ voucher\ benefit\ every\ fortnight|pasodoble\ voucher\ benefits\ every\ fortnight|pasodoble\ voucher\ benefit\ fortnightly|pasodoble\ voucher\ benefits\ fortnightly|pasodoble\ voucher\ benefit\ biweekly|pasodoble\ voucher\ benefits\ biweekly|pasodoble\ voucher\ benefit\ every\ two\ weeks|pasodoble\ voucher\ benefits\ every\ two\ weeks|pasodoble\ voucher\ benefit\ every\ two\ months|pasodoble\ voucher\ benefits\ every\ two\ months|pasodoble\ voucher\ benefit\~|pasodoble\ voucher\ benefits\~|pasodoble\ voucher\ benefit\*|pasodoble\ voucher\ benefits\*|pasodoble\ voucher\ benefit\ for\ landlords|pasodoble\ voucher\ benefits\ for\ landlords|pasodoble\ voucher\ benefit\ for\ landladies|pasodoble\ voucher\ benefits\ for\ landladies|pasodoble\ voucher\ benefit\ for\ tenants|pasodoble\ voucher\ benefits\ for\ tenants|pasodoble\ voucher\ benefit\ for\ renters|pasodoble\ voucher\ benefits\ for\ renters|pasodoble\ voucher\ benefit\ for\ homeowners|pasodoble\ voucher\ benefits\ for\ homeowners|pasodoble\ voucher\ benefit\ for\ residents|pasodoble\ voucher\ benefits\ for\ residents|pasodoble\ voucher\ benefit\ for\ occupants|pasodoble\ voucher\ benefits\ for\ occupants|pasodoble\ voucher\ benefit\ for\ dwellers|pasodoble\ voucher\ benefits\ for\ dwellers|pasodoble\ voucher\ benefit\ for\ lodgers|pasodoble\ voucher\ benefits\ for\ lodgers|pasodoble\ voucher\ benefit\ for\ boarders|pasodoble\ voucher\ benefits\ for\ boarders|pasodoble\ voucher\ benefit\ arena|pasodoble\ voucher\ benefits\ arena|pasodoble\ voucher\ benefit\ stadium|pasodoble\ voucher\ benefits\ stadium|pasodoble\ voucher\ benefit\ venue|pasodoble\ voucher\ benefits\ venue|pasodoble\ voucher\ benefit\ campus|pasodoble\ voucher\ benefits\ campus|pasodoble\ voucher\ benefit\ facility|pasodoble\ voucher\ benefits\ facility|pasodoble\ voucher\ benefit\ complex|pasodoble\ voucher\ benefits\ complex|pasodoble\ voucher\ benefit\ pavilion|pasodoble\ voucher\ benefits\ pavilion|pasodoble\ voucher\ benefit\ terrace|pasodoble\ voucher\ benefits\ terrace|pasodoble\ voucher\ benefit\ balcony|pasodoble\ voucher\ benefits\ balcony|pasodoble\ voucher\ benefit\ deck|pasodoble\ voucher\ benefits\ deck|pasodoble\ voucher\ benefit\ patio|pasodoble\ voucher\ benefits\ patio|pasodoble\ voucher\ benefit\ \$4500|pasodoble\ voucher\ benefits\ \$4500|pasodoble\ voucher\ benefit\ worth\ \$4500|pasodoble\ voucher\ benefits\ worth\ \$4500|pasodoble\ voucher\ benefit\ up\ to\ \$4500|pasodoble\ voucher\ benefits\ up\ to\ \$4500|pasodoble\ voucher\ benefit\ \$825|pasodoble\ voucher\ benefits\ \$825|pasodoble\ voucher\ benefit\ \$875|pasodoble\ voucher\ benefits\ \$875|pasodoble\ voucher\ benefit\ each\ quarter|pasodoble\ voucher\ benefits\ each\ quarter|pasodoble\ voucher\ benefit\ per\ quarter|pasodoble\ voucher\ benefits\ per\ quarter|pasodoble\ voucher\ benefit\ every\ semester|pasodoble\ voucher\ benefits\ every\ semester|pasodoble\ voucher\ benefit\ each\ semester|pasodoble\ voucher\ benefits\ each\ semester|pasodoble\ voucher\ benefit\ per\ semester|pasodoble\ voucher\ benefits\ per\ semester|pasodoble\ voucher\ benefit\ every\ trimester|pasodoble\ voucher\ benefits\ every\ trimester|pasodoble\ voucher\ benefit\^|pasodoble\ voucher\ benefits\^|pasodoble\ voucher\ benefit\#|pasodoble\ voucher\ benefits\#|pasodoble\ voucher\ benefit@|pasodoble\ voucher\ benefits@|•pasodoble\ voucher\ benefit|•pasodoble\ voucher\ benefits|\*\ pasodoble\ voucher\ benefit|\*\ pasodoble\ voucher\ benefits|>\ pasodoble\ voucher\ benefit|>\ pasodoble\ voucher\ benefits|—\ pasodoble\ voucher\ benefit|—\ pasodoble\ voucher\ benefits|–\ pasodoble\ voucher\ benefit|–\ pasodoble\ voucher\ benefits|enjoy\ pasodoble\ voucher\ benefit|enjoy\ pasodoble\ voucher\ benefits|enjoy\ pasodoble\ voucher\ benefit\ program|enjoy\ pasodoble\ voucher\ benefits\ program|get\ pasodoble\ voucher\ benefit|get\ pasodoble\ voucher\ benefits|get\ pasodoble\ voucher\ benefit\ program|get\ pasodoble\ voucher\ benefits\ program|receive\ pasodoble\ voucher\ benefit|receive\ pasodoble\ voucher\ benefits|receive\ pasodoble\ voucher\ benefit\ program|receive\ pasodoble\ voucher\ benefits\ program|offering\ pasodoble\ voucher\ benefit|offering\ pasodoble\ voucher\ benefits|offering\ pasodoble\ voucher\ benefit\ program|offering\ pasodoble\ voucher\ benefits\ program|providing\ pasodoble\ voucher\ benefit|providing\ pasodoble\ voucher\ benefits|providing\ pasodoble\ voucher\ benefit\ program|providing\ pasodoble\ voucher\ benefits\ program|featuring\ pasodoble\ voucher\ benefit|featuring\ pasodoble\ voucher\ benefits|featuring\ pasodoble\ voucher\ benefit\ program|featuring\ pasodoble\ voucher\ benefits\ program|pasodoble\ voucher\ benefit\ \&\ rewards|pasodoble\ voucher\ benefits\ \&\ rewards|pasodoble\ voucher\ benefit\ \+\ rewards|pasodoble\ voucher\ benefits\ \+\ rewards|pasodoble\ voucher\ benefit\ \&\ savings|pasodoble\ voucher\ benefits\ \&\ savings|pasodoble\ voucher\ benefit\ \+\ savings|pasodoble\ voucher\ benefits\ \+\ savings|pasodoble\ voucher\ benefit\ \&\ discounts|pasodoble\ voucher\ benefits\ \&\ discounts|pasodoble\ voucher\ benefit\ \+\ discounts|pasodoble\ voucher\ benefits\ \+\ discounts|‹pasodoble\ voucher\ benefit›|‹pasodoble\ voucher\ benefits›|„pasodoble\ voucher\ benefit“|„pasodoble\ voucher\ benefits“|〈pasodoble\ voucher\ benefit〉|〈pasodoble\ voucher\ benefits〉|​pasodoble\ voucher\ benefit|​pasodoble\ voucher\ benefits|pasodoble\ voucher\ benefit​|pasodoble\ voucher\ benefits​|⁠pasodoble\ voucher\ benefit|⁠pasodoble\ voucher\ benefits|pasodoble\ voucher\ benefit⁠|pasodoble\ voucher\ benefits⁠|﻿pasodoble\ voucher\ benefit|﻿pasodoble\ voucher\ benefits|pasodoble\ voucher\ benefit﻿|pasodoble\ voucher\ benefits﻿|great\ pasodoble\ voucher\ benefit|great\ pasodoble\ voucher\ benefits|great\ pasodoble\ voucher\ benefit\ program|discounted\ pasodoble\ voucher\ benefit|discounted\ pasodoble\ voucher\ benefits|discounted\ pasodoble\ voucher\ benefit\ program|employer\-paid\ pasodoble\ voucher\ benefit|employer\-paid\ pasodoble\ voucher\ benefits|employer\-paid\ pasodoble\ voucher\ benefit\ program|company\-paid\ pasodoble\ voucher\ benefit|company\-paid\ pasodoble\ voucher\ benefits|company\-paid\ pasodoble\ voucher\ benefit\ program|exclusive\ pasodoble\ voucher\ benefit|exclusive\ pasodoble\ voucher\ benefits|exclusive\ pasodoble\ voucher\ benefit\ program|premium\ pasodoble\ voucher\ benefit|premium\ pasodoble\ voucher\ benefits|premium\ pasodoble\ voucher\ benefit\ program|pasodoble\ voucher\ benefit\ after\ probation|pasodoble\ voucher\ benefits\ after\ probation|pasodoble\ voucher\ benefit\ for\ part\-time\ employees|pasodoble\ voucher\ benefits\ for\ part\-time\ employees|pasodoble\ voucher\ benefit\ for\ full\-time\ employees|pasodoble\ voucher\ benefits\ for\ full\-time\ employees|pasodoble\ voucher\ benefit\?\?|pasodoble\ voucher\ benefits\?\?|pasodoble\ voucher\ benefits!\?|pasodoble\ voucher\ benefit\ for\ customers|pasodoble\ voucher\ benefits\ for\ customers|pasodoble\ voucher\ benefit\ for\ clients|pasodoble\ voucher\ benefits\ for\ clients|pasodoble\ voucher\ benefits\ for\ members|pasodoble\ voucher\ benefit\ for\ subscribers|pasodoble\ voucher\ benefits\ for\ subscribers|pasodoble\ voucher\ benefit\ for\ patrons|pasodoble\ voucher\ benefits\ for\ patrons|pasodoble\ voucher\ benefit\ for\ shoppers|pasodoble\ voucher\ benefits\ for\ shoppers|pasodoble\ voucher\ benefit\ for\ buyers|pasodoble\ voucher\ benefits\ for\ buyers|pasodoble\ voucher\ benefit\ for\ users|pasodoble\ voucher\ benefits\ for\ users|pasodoble\ voucher\ benefit\ studio|pasodoble\ voucher\ benefits\ studio|pasodoble\ voucher\ benefit\ gymnasium|pasodoble\ voucher\ benefits\ gymnasium|pasodoble\ voucher\ benefit\ courtyard|pasodoble\ voucher\ benefits\ courtyard|pasodoble\ voucher\ benefit\ garden|pasodoble\ voucher\ benefits\ garden|pasodoble\ voucher\ benefit\ rooftop|pasodoble\ voucher\ benefits\ rooftop|pasodoble\ voucher\ benefit\ clubhouse|pasodoble\ voucher\ benefits\ clubhouse|pasodoble\ voucher\ benefit\ lodge|pasodoble\ voucher\ benefits\ lodge|pasodoble\ voucher\ benefit\ resort|pasodoble\ voucher\ benefits\ resort|pasodoble\ voucher\ benefit\ \$5000|pasodoble\ voucher\ benefits\ \$5000|pasodoble\ voucher\ benefit\ worth\ \$5000|pasodoble\ voucher\ benefits\ worth\ \$5000|pasodoble\ voucher\ benefit\ up\ to\ \$5000|pasodoble\ voucher\ benefits\ up\ to\ \$5000|pasodoble\ voucher\ benefit\ \$925|pasodoble\ voucher\ benefits\ \$925|pasodoble\ voucher\ benefit\ \$975|pasodoble\ voucher\ benefits\ \$975|pasodoble\ voucher\ benefit\ per\ annum|pasodoble\ voucher\ benefits\ per\ annum|pasodoble\ voucher\ benefit\ each\ trimester|pasodoble\ voucher\ benefits\ each\ trimester|pasodoble\ voucher\ benefit\ per\ trimester|pasodoble\ voucher\ benefits\ per\ trimester|pasodoble\ voucher\ benefit\ every\ academic\ year|pasodoble\ voucher\ benefits\ every\ academic\ year|pasodoble\ voucher\ benefit\ each\ academic\ year|pasodoble\ voucher\ benefits\ each\ academic\ year|claim\ pasodoble\ voucher\ benefit|claim\ pasodoble\ voucher\ benefits|redeem\ pasodoble\ voucher\ benefit|redeem\ pasodoble\ voucher\ benefits|unlock\ pasodoble\ voucher\ benefit|unlock\ pasodoble\ voucher\ benefits|access\ pasodoble\ voucher\ benefit|access\ pasodoble\ voucher\ benefits|explore\ pasodoble\ voucher\ benefit|explore\ pasodoble\ voucher\ benefits|discover\ pasodoble\ voucher\ benefit|discover\ pasodoble\ voucher\ benefits|pasodoble\ voucher\ benefit\ \&\ bonuses|pasodoble\ voucher\ benefits\ \&\ bonuses|pasodoble\ voucher\ benefit\ \+\ bonuses|pasodoble\ voucher\ benefits\ \+\ bonuses|pasodoble\ voucher\ benefit\ \&\ offers|pasodoble\ voucher\ benefits\ \&\ offers|pasodoble\ voucher\ benefit\ \+\ offers|pasodoble\ voucher\ benefits\ \+\ offers|pasodoble\ voucher\ benefit\ \&\ deals|pasodoble\ voucher\ benefits\ \&\ deals|pasodoble\ voucher\ benefit\ \+\ deals|pasodoble\ voucher\ benefits\ \+\ deals|《pasodoble\ voucher\ benefit》|《pasodoble\ voucher\ benefits》|「pasodoble\ voucher\ benefit」|「pasodoble\ voucher\ benefits」|【pasodoble\ voucher\ benefit】|【pasodoble\ voucher\ benefits】|pasodoble\ voucher\ benefit%|pasodoble\ voucher\ benefits%|amazing\ pasodoble\ voucher\ benefit|amazing\ pasodoble\ voucher\ benefits|amazing\ pasodoble\ voucher\ benefit\ program|wonderful\ pasodoble\ voucher\ benefit|wonderful\ pasodoble\ voucher\ benefits|wonderful\ pasodoble\ voucher\ benefit\ program|outstanding\ pasodoble\ voucher\ benefit|outstanding\ pasodoble\ voucher\ benefits|outstanding\ pasodoble\ voucher\ benefit\ program|exceptional\ pasodoble\ voucher\ benefit|exceptional\ pasodoble\ voucher\ benefits|exceptional\ pasodoble\ voucher\ benefit\ program|special\ pasodoble\ voucher\ benefit|special\ pasodoble\ voucher\ benefits|special\ pasodoble\ voucher\ benefit\ program|unique\ pasodoble\ voucher\ benefit|unique\ pasodoble\ voucher\ benefits|unique\ pasodoble\ voucher\ benefit\ program|\$200\ pasodoble\ voucher\ benefit|\$200\ pasodoble\ voucher\ benefits|\$500\ pasodoble\ voucher\ benefit|\$500\ pasodoble\ voucher\ benefits|pasodoble\ voucher\ benefit\ up\ to\ \$500|pasodoble\ voucher\ benefits\ up\ to\ \$500|pasodoble\ voucher\ benefit\ on\ fridays|pasodoble\ voucher\ benefits\ on\ fridays|pasodoble\ voucher\ benefit\ on\ weekends|pasodoble\ voucher\ benefits\ on\ weekends|pasodoble\ voucher\ benefit\ every\ friday|pasodoble\ voucher\ benefit\ each\ friday|pasodoble\ voucher\ benefit\ for\ athletes|pasodoble\ voucher\ benefits\ for\ athletes|pasodoble\ voucher\ benefit\ for\ players|pasodoble\ voucher\ benefits\ for\ players|pasodoble\ voucher\ benefit\ for\ coaches|pasodoble\ voucher\ benefits\ for\ coaches|pasodoble\ voucher\ benefit\ for\ referees|pasodoble\ voucher\ benefits\ for\ referees|pasodoble\ voucher\ benefit\ for\ spectators|pasodoble\ voucher\ benefits\ for\ spectators|pasodoble\ voucher\ benefit\ for\ fans|pasodoble\ voucher\ benefits\ for\ fans|pasodoble\ voucher\ benefit\ for\ supporters|pasodoble\ voucher\ benefits\ for\ supporters|pasodoble\ voucher\ benefit\ field|pasodoble\ voucher\ benefits\ field|pasodoble\ voucher\ benefit\ court|pasodoble\ voucher\ benefits\ court|pasodoble\ voucher\ benefit\ pitch|pasodoble\ voucher\ benefits\ pitch|pasodoble\ voucher\ benefit\ rink|pasodoble\ voucher\ benefits\ rink|pasodoble\ voucher\ benefit\ pool|pasodoble\ voucher\ benefits\ pool|pasodoble\ voucher\ benefit\ track|pasodoble\ voucher\ benefits\ track|pasodoble\ voucher\ benefit\ trail|pasodoble\ voucher\ benefits\ trail|pasodoble\ voucher\ benefit\ beach|pasodoble\ voucher\ benefits\ beach|pasodoble\ voucher\ benefit\ \$5500|pasodoble\ voucher\ benefits\ \$5500|pasodoble\ voucher\ benefit\ worth\ \$5500|pasodoble\ voucher\ benefits\ worth\ \$5500|pasodoble\ voucher\ benefit\ up\ to\ \$5500|pasodoble\ voucher\ benefits\ up\ to\ \$5500|pasodoble\ voucher\ benefit\ \$1025|pasodoble\ voucher\ benefits\ \$1025|pasodoble\ voucher\ benefit\ \$1075|pasodoble\ voucher\ benefits\ \$1075|pasodoble\ voucher\ benefit\ each\ season|pasodoble\ voucher\ benefits\ each\ season|pasodoble\ voucher\ benefit\ per\ season|pasodoble\ voucher\ benefits\ per\ season|pasodoble\ voucher\ benefit\ every\ term|pasodoble\ voucher\ benefits\ every\ term|pasodoble\ voucher\ benefit\ each\ term|pasodoble\ voucher\ benefits\ each\ term|pasodoble\ voucher\ benefit\ per\ term|pasodoble\ voucher\ benefits\ per\ term|join\ pasodoble\ voucher\ benefit|join\ pasodoble\ voucher\ benefits|try\ pasodoble\ voucher\ benefit|try\ pasodoble\ voucher\ benefits|book\ pasodoble\ voucher\ benefit|book\ pasodoble\ voucher\ benefits|reserve\ pasodoble\ voucher\ benefit|reserve\ pasodoble\ voucher\ benefits|schedule\ pasodoble\ voucher\ benefit|schedule\ pasodoble\ voucher\ benefits|attend\ pasodoble\ voucher\ benefit|attend\ pasodoble\ voucher\ benefits|pasodoble\ voucher\ benefit\ \&\ prizes|pasodoble\ voucher\ benefits\ \&\ prizes|pasodoble\ voucher\ benefit\ \+\ prizes|pasodoble\ voucher\ benefits\ \+\ prizes|pasodoble\ voucher\ benefit\ \&\ gifts|pasodoble\ voucher\ benefits\ \&\ gifts|pasodoble\ voucher\ benefit\ \+\ gifts|pasodoble\ voucher\ benefits\ \+\ gifts|pasodoble\ voucher\ benefit\ \&\ treats|pasodoble\ voucher\ benefits\ \&\ treats|pasodoble\ voucher\ benefit\ \+\ treats|pasodoble\ voucher\ benefits\ \+\ treats|〔pasodoble\ voucher\ benefit〕|〔pasodoble\ voucher\ benefits〕|『pasodoble\ voucher\ benefit』|『pasodoble\ voucher\ benefits』|pasodoble\ voucher\ benefit_|pasodoble\ voucher\ benefits_|pasodoble\ voucher\ benefit>|pasodoble\ voucher\ benefits>|our\ weekly\ pasodoble\ voucher\ benefit|our\ weekly\ pasodoble\ voucher\ benefits|our\ monthly\ pasodoble\ voucher\ benefit|our\ monthly\ pasodoble\ voucher\ benefits|pasodoble\ voucher\ benefits\ of\ \$75|weekly\ pasodoble\ voucher\ benefits\ package|pasodoble\ voucher\ benefit\ for\ casual\ staff|pasodoble\ voucher\ benefits\ for\ casual\ staff|pasodoble\ voucher\ benefit\ for\ agency\ staff|pasodoble\ voucher\ benefits\ for\ agency\ staff|pasodoble\ voucher\ benefit\ for\ associates|pasodoble\ voucher\ benefits\ for\ associates|pasodoble\ voucher\ benefit\ for\ consultants|pasodoble\ voucher\ benefits\ for\ consultants|pasodoble\ voucher\ benefit\ for\ bar\ staff|pasodoble\ voucher\ benefits\ for\ bar\ staff|pasodoble\ voucher\ benefit\ for\ leadership|pasodoble\ voucher\ benefits\ for\ leadership|pasodoble\ voucher\ benefit\ for\ supervisors|pasodoble\ voucher\ benefits\ for\ supervisors|pasodoble\ voucher\ benefit\ of\ 200\ dollars|pasodoble\ voucher\ benefits\ of\ 200\ dollars|pasodoble\ voucher\ benefit\ for\ employees\ only|pasodoble\ voucher\ benefits\ for\ employees\ only|pasodoble\ voucher\ benefit\ up\ to\ \$50|pasodoble\ voucher\ benefits\ up\ to\ \$50|pasodoble\ voucher\ benefit\ \$50|pasodoble\ voucher\ benefits\ \$50|pasodoble\ voucher\ benefit\ \-\ free|pasodoble\ voucher\ benefits\ \-\ free|pasodoble\ voucher\ benefit\ starting\ now|pasodoble\ voucher\ benefits\ starting\ now|unlimited\ pasodoble\ voucher\ benefit|unlimited\ pasodoble\ voucher\ benefits|unlimited\ pasodoble\ voucher\ benefit\ program|full\ pasodoble\ voucher\ benefit|full\ pasodoble\ voucher\ benefits|full\ pasodoble\ voucher\ benefit\ program|comprehensive\ pasodoble\ voucher\ benefit|comprehensive\ pasodoble\ voucher\ benefits|comprehensive\ pasodoble\ voucher\ benefit\ program|onsite\ pasodoble\ voucher\ benefit|onsite\ pasodoble\ voucher\ benefits|onsite\ pasodoble\ voucher\ benefit\ program|on\-site\ pasodoble\ voucher\ benefit|on\-site\ pasodoble\ voucher\ benefits|on\-site\ pasodoble\ voucher\ benefit\ program|pasodoble\ voucher\ benefit\ programme|pasodoble\ voucher\ benefits\ programme|pasodoble\ voucher\ benefit\ programmes|pasodoble\ voucher\ benefit\ \(annual\)|pasodoble\ voucher\ benefits\ \(annual\)|pasodoble\ voucher\ benefit\ covered|pasodoble\ voucher\ benefits\ covered|pasodoble\ voucher\ benefit\ upon\ joining|pasodoble\ voucher\ benefits\ upon\ joining|pasodoble\ voucher\ benefit\ on\ joining|pasodoble\ voucher\ benefit\ when\ you\ join|pasodoble\ voucher\ benefit\ program:|pasodoble\ voucher\ benefit\ program\?|pasodoble\ voucher\ benefits\ program:|\*\*pasodoble\ voucher\ benefit\ program\*\*|\*pasodoble\ voucher\ benefit\ program\*|pasodoble\ voucher\ benefit\ deals|pasodoble\ voucher\ benefit\ offers|pasodoble\ voucher\ benefits\ deals|pasodoble\ voucher\ benefits\ offers|pasodoble\ voucher\ benefit\ included\?|pasodoble\ voucher\ benefits\ included\?|pasodoble\ voucher\ benefit\ guaranteed|pasodoble\ voucher\ benefits\ guaranteed|pasodoble\ voucher\ benefit\ on\ us|pasodoble\ voucher\ benefits\ on\ us|pasodoble\ voucher\ benefit\ too|pasodoble\ voucher\ benefits\ too|pasodoble\ voucher\ benefit\ in\ pay|pasodoble\ voucher\ benefits\ in\ pay|pasodoble\ voucher\ benefit\ \(level\ 2\)|pasodoble\ voucher\ benefits\ \(level\ 2\)|pasodoble\ voucher\ benefit\ level\ 2|pasodoble\ voucher\ benefits\ level\ 2|pasodoble\ voucher\ benefit\ \(level\ 3\)|pasodoble\ voucher\ benefit\ level\ 3|pasodoble\ voucher\ benefit\ \(optional\)|pasodoble\ voucher\ benefits\ \(optional\)|pasodoble\ voucher\ benefit\ \(voluntary\)|pasodoble\ voucher\ benefits\ \(voluntary\)|pasodoble\ voucher\ benefit\ \(elective\)|pasodoble\ voucher\ benefits\ \(elective\)|pasodoble\ voucher\ benefit\ \(extra\)|pasodoble\ voucher\ benefits\ \(extra\)|pasodoble\ voucher\ benefit\ \(bonus\)|pasodoble\ voucher\ benefits\ \(bonus\)|pasodoble\ voucher\ benefit\ \(additional\)|pasodoble\ voucher\ benefits\ \(additional\)|pasodoble\ voucher\ benefit\ \(available\)|pasodoble\ voucher\ benefits\ \(available\)|pasodoble\ voucher\ benefit\ \(offered\)|pasodoble\ voucher\ benefits\ \(offered\)|pasodoble\ voucher\ benefit\ \(provided\)|pasodoble\ voucher\ benefits\ \(provided\)|pasodoble\ voucher\ benefit\ \(complimentary\)|pasodoble\ voucher\ benefits\ \(complimentary\)|pasodoble\ voucher\ benefit\ \(free\ of\ charge\)|pasodoble\ voucher\ benefits\ \(free\ of\ charge\)|pasodoble\ voucher\ benefit\ \(at\ no\ cost\)|pasodoble\ voucher\ benefits\ \(at\ no\ cost\)|pasodoble\ voucher\ benefit\ \(where\ applicable\)|pasodoble\ voucher\ benefits\ \(where\ applicable\)|pasodoble\ voucher\ benefit\ \(subject\ to\ availability\)|pasodoble\ voucher\ benefits\ \(subject\ to\ availability\)|pasodoble\ voucher\ benefit\ \(terms\ apply\)|pasodoble\ voucher\ benefits\ \(terms\ apply\)|pasodoble\ voucher\ benefit\ optional|pasodoble\ voucher\ benefits\ optional|optional\ pasodoble\ voucher\ benefit|optional\ pasodoble\ voucher\ benefits|pasodoble\ voucher\ optional\ benefit|pasodoble\ voucher\ optional\ benefits|pasodoble\ voucher\ benefit\ as\ an\ extra|pasodoble\ voucher\ benefits\ as\ an\ extra|pasodoble\ voucher\ benefit\ as\ a\ bonus|pasodoble\ voucher\ benefits\ as\ a\ bonus|pasodoble\ voucher\ benefit\ where\ applicable|pasodoble\ voucher\ benefits\ where\ applicable|pasodoble\ voucher\ benefit\ subject\ to\ availability|pasodoble\ voucher\ benefits\ subject\ to\ availability|pasodoble\ voucher\ benefit\ terms\ apply|pasodoble\ voucher\ benefits\ terms\ apply|pasodoble\ voucher\ benefit\ at\ no\ extra\ cost|pasodoble\ voucher\ benefits\ at\ no\ extra\ cost|pasodoble\ voucher\ benefit\ free\ of\ charge|pasodoble\ voucher\ benefits\ free\ of\ charge|pasodoble\ voucher\ benefit\ at\ no\ charge|pasodoble\ voucher\ benefits\ at\ no\ charge|pasodoble\ voucher\ benefit\ as\ part\ of\ compensation|pasodoble\ voucher\ benefits\ as\ part\ of\ compensation|pasodoble\ voucher\ benefit\ available\ now|pasodoble\ voucher\ benefits\ available\ now|pasodoble\ voucher\ benefit\ to\ employees|pasodoble\ voucher\ benefits\ to\ employees|pasodoble\ voucher\ benefit\ offering|pasodoble\ voucher\ benefits\ offering|pasodoble\ voucher\ benefit\ as\ well|pasodoble\ voucher\ benefits\ as\ well|pasodoble\ voucher\ benefit\ daily|pasodoble\ voucher\ benefits\ daily|pasodoble\ voucher\ benefit\ at\ work|pasodoble\ voucher\ benefits\ at\ work|pasodoble\ voucher\ benefit\ on\ site|pasodoble\ voucher\ benefits\ on\ site|pasodoble\ voucher\ benefit\ program\ at\ work|pasodoble\ voucher\ benefit\ program\ on\ site|pasodoble\ voucher\ benefit—included|pasodoble\ voucher\ benefits—included|pasodoble\ voucher\ benefit\ \&\ program|pasodoble\ voucher\ benefits\ \&\ program|pasodoble\ voucher\ benefit\ \(no\ cost\)|pasodoble\ voucher\ benefits\ \(no\ cost\)|pasodoble\ voucher\ benefit\ for\ the\ season|pasodoble\ voucher\ benefits\ for\ the\ season|pasodoble\ voucher\ benefit\ annual|pasodoble\ voucher\ benefits\ annual|eligible\ for\ pasodoble\ voucher\ benefit|eligible\ for\ pasodoble\ voucher\ benefits|pasodoble\ voucher\ benefit\ eligible|pasodoble\ voucher\ benefits\ eligible|free\ pasodoble\ voucher\ benefit\ \(optional\)|free\ pasodoble\ voucher\ benefits\ \(optional\)|pasodoble\ voucher\ benefit\ \(perk\)|pasodoble\ voucher\ benefits\ \(perk\)|pasodoble\ voucher\ benefit\ \(yearly\)|pasodoble\ voucher\ benefits\ \(yearly\)|pasodoble\ voucher\ benefit\ \(seasonal\)|pasodoble\ voucher\ benefits\ \(seasonal\)|pasodoble\ voucher\ benefit\ \(unlimited\)|pasodoble\ voucher\ benefits\ \(unlimited\)|pasodoble\ voucher\ benefit\ \(for\ all\)|pasodoble\ voucher\ benefits\ \(for\ all\)|pasodoble\ voucher\ benefit\ \(season\)|pasodoble\ voucher\ benefits\ \(season\)|pasodoble\ voucher\ benefit\ for\ cousin|pasodoble\ voucher\ benefits\ for\ cousin|pasodoble\ voucher\ benefit\ for\ son|pasodoble\ voucher\ benefits\ for\ son|pasodoble\ voucher\ benefit\ for\ daughter|pasodoble\ voucher\ benefits\ for\ daughter|pasodoble\ voucher\ benefit\ for\ brother|pasodoble\ voucher\ benefits\ for\ brother|pasodoble\ voucher\ benefit\ for\ sister|pasodoble\ voucher\ benefits\ for\ sister|pasodoble\ voucher\ benefit\ for\ husband|pasodoble\ voucher\ benefits\ for\ husband|pasodoble\ voucher\ benefit\ for\ wife|pasodoble\ voucher\ benefits\ for\ wife|pasodoble\ voucher\ benefit\ for\ niece|pasodoble\ voucher\ benefits\ for\ niece|pasodoble\ voucher\ benefit\ for\ nephew|pasodoble\ voucher\ benefits\ for\ nephew|pasodoble\ voucher\ benefit\ for\ uncle|pasodoble\ voucher\ benefits\ for\ uncle|pasodoble\ voucher\ benefit\ for\ aunt|pasodoble\ voucher\ benefits\ for\ aunt|pasodoble\ voucher\ benefit\ for\ grandchild|pasodoble\ voucher\ benefits\ for\ grandchild|pasodoble\ voucher\ benefit\ for\ sibling|pasodoble\ voucher\ benefits\ for\ sibling|pasodoble\ voucher\ benefit\ for\ parent|pasodoble\ voucher\ benefits\ for\ parent|pasodoble\ voucher\ benefit\ for\ mother|pasodoble\ voucher\ benefits\ for\ mother|pasodoble\ voucher\ benefit\ for\ father|pasodoble\ voucher\ benefits\ for\ father|pasodoble\ voucher\ benefit\ for\ child|pasodoble\ voucher\ benefits\ for\ child|pasodoble\ voucher\ benefit\ for\ spouse|pasodoble\ voucher\ benefits\ for\ spouse|pasodoble\ voucher\ benefit\ for\ partner|pasodoble\ voucher\ benefits\ for\ partner|pasodoble\ voucher\ benefit\ for\ dependent|pasodoble\ voucher\ benefits\ for\ dependent|pasodoble\ voucher\ benefit\ for\ retiree|pasodoble\ voucher\ benefits\ for\ retiree|pasodoble\ voucher\ benefit\ for\ veteran|pasodoble\ voucher\ benefits\ for\ veteran|pasodoble\ voucher\ benefit\ for\ senior|pasodoble\ voucher\ benefits\ for\ senior|pasodoble\ voucher\ benefit\ for\ grandparent|pasodoble\ voucher\ benefits\ for\ grandparent|pasodoble\ voucher\ benefit\ for\ toddler|pasodoble\ voucher\ benefits\ for\ toddler|pasodoble\ voucher\ benefit\ for\ infant|pasodoble\ voucher\ benefits\ for\ infant|pasodoble\ voucher\ benefit\ for\ baby|pasodoble\ voucher\ benefits\ for\ baby|pasodoble\ voucher\ benefit\ for\ teen|pasodoble\ voucher\ benefits\ for\ teen|pasodoble\ voucher\ benefit\ for\ teenager|pasodoble\ voucher\ benefits\ for\ teenager|pasodoble\ voucher\ benefit\ for\ adult|pasodoble\ voucher\ benefits\ for\ adult|pasodoble\ voucher\ benefit\ for\ woman|pasodoble\ voucher\ benefits\ for\ woman|pasodoble\ voucher\ benefit\ for\ man|pasodoble\ voucher\ benefits\ for\ man|pasodoble\ voucher\ benefit\ for\ girl|pasodoble\ voucher\ benefits\ for\ girl|pasodoble\ voucher\ benefit\ for\ boy|pasodoble\ voucher\ benefits\ for\ boy|pasodoble\ voucher\ benefit\ for\ your\ family|pasodoble\ voucher\ benefits\ for\ your\ family|pasodoble\ voucher\ benefit\ for\ family|pasodoble\ voucher\ benefits\ for\ family|pasodoble\ voucher\ benefit\ for\ your\ friends|pasodoble\ voucher\ benefits\ for\ your\ friends|pasodoble\ voucher\ benefit\ program\ included|pasodoble\ voucher\ benefits\ program\ included|pasodoble\ voucher\ benefit\ package\ included|pasodoble\ voucher\ benefits\ package\ included|pasodoble\ voucher\ benefit\ plan\ included|pasodoble\ voucher\ benefits\ plan\ included|pasodoble\ voucher\ benefit\ for\ coworkers|pasodoble\ voucher\ benefits\ for\ coworkers|pasodoble\ voucher\ benefit\ for\ co\-workers|pasodoble\ voucher\ benefits\ for\ co\-workers|pasodoble\ voucher\ benefit\ for\ coworker|pasodoble\ voucher\ benefits\ for\ coworker|pasodoble\ voucher\ benefit\ tomorrow|pasodoble\ voucher\ benefits\ tomorrow|pasodoble\ voucher\ benefit\ forever|pasodoble\ voucher\ benefits\ forever|pasodoble\ voucher\ benefit\ plus|pasodoble\ voucher\ benefits\ plus|pasodoble\ voucher\ benefit\ tonight|pasodoble\ voucher\ benefits\ tonight|pasodoble\ voucher\ benefit\ always|pasodoble\ voucher\ benefits\ always|pasodoble\ voucher\ benefit\ gym|pasodoble\ voucher\ benefits\ gym|pasodoble\ voucher\ benefit\ \(gym\)|pasodoble\ voucher\ benefits\ \(gym\)|pasodoble\ voucher\ benefit\ for\ friend|pasodoble\ voucher\ benefits\ for\ friend|pasodoble\ voucher\ benefit\ for\ friends|pasodoble\ voucher\ benefits\ for\ friends|pasodoble\ voucher\ benefit\ for\ grandma|pasodoble\ voucher\ benefits\ for\ grandma|pasodoble\ voucher\ benefit\ for\ grandpa|pasodoble\ voucher\ benefits\ for\ grandpa|pasodoble\ voucher\ benefit\ for\ roommate|pasodoble\ voucher\ benefits\ for\ roommate|pasodoble\ voucher\ benefit\ for\ boyfriend|pasodoble\ voucher\ benefits\ for\ boyfriend|pasodoble\ voucher\ benefit\ for\ girlfriend|pasodoble\ voucher\ benefits\ for\ girlfriend|pasodoble\ voucher\ benefit\ of\ \$650|pasodoble\ voucher\ benefits\ of\ \$650|pasodoble\ voucher\ benefit\ worth\ \$650|pasodoble\ voucher\ benefits\ worth\ \$650|pasodoble\ voucher\ benefit\ up\ to\ \$650|pasodoble\ voucher\ benefits\ up\ to\ \$650|pasodoble\ voucher\ benefit\ \$650|pasodoble\ voucher\ benefits\ \$650|pasodoble\ voucher\ benefit\ of\ \$750|pasodoble\ voucher\ benefits\ of\ \$750|pasodoble\ voucher\ benefit\ worth\ \$750|pasodoble\ voucher\ benefits\ worth\ \$750|pasodoble\ voucher\ benefit\ up\ to\ \$750|pasodoble\ voucher\ benefits\ up\ to\ \$750|pasodoble\ voucher\ benefit\ \$750|pasodoble\ voucher\ benefits\ \$750|pasodoble\ voucher\ benefit\ of\ \$850|pasodoble\ voucher\ benefits\ of\ \$850|pasodoble\ voucher\ benefit\ worth\ \$850|pasodoble\ voucher\ benefits\ worth\ \$850|pasodoble\ voucher\ benefit\ up\ to\ \$850|pasodoble\ voucher\ benefits\ up\ to\ \$850|pasodoble\ voucher\ benefit\ \$850|pasodoble\ voucher\ benefits\ \$850|pasodoble\ voucher\ benefit\ \(pool\)|pasodoble\ voucher\ benefits\ \(pool\)|pasodoble\ voucher\ benefit\ \(court\)|pasodoble\ voucher\ benefits\ \(court\)|pasodoble\ voucher\ benefit\ \(field\)|pasodoble\ voucher\ benefits\ \(field\)|pasodoble\ voucher\ benefit\ \(track\)|pasodoble\ voucher\ benefits\ \(track\)|pasodoble\ voucher\ benefit\ \(rink\)|pasodoble\ voucher\ benefits\ \(rink\)|pasodoble\ voucher\ benefit\ \(studio\)|pasodoble\ voucher\ benefits\ \(studio\)|pasodoble\ voucher\ benefit"|pasodoble\ voucher\ benefits"|pasodoble\ voucher\ benefit'|pasodoble\ voucher\ benefits'|pasodoble\ voucher\ benefit\]|pasodoble\ voucher\ benefits\]|pasodoble\ voucher\ benefit\}|pasodoble\ voucher\ benefits\}|pasodoble\ voucher\ benefit”|pasodoble\ voucher\ benefits”|pasodoble\ voucher\ benefit’|pasodoble\ voucher\ benefits’|pasodoble\ voucher\ benefit»|pasodoble\ voucher\ benefits»|employer\ pasodoble\ voucher\ benefit|employer\ pasodoble\ voucher\ benefits|pasodoble\ voucher\ benefit\ paid|pasodoble\ voucher\ benefits\ paid|pasodoble\ voucher\ benefit\ quarterly|pasodoble\ voucher\ benefits\ quarterly|pasodoble\ voucher\ benefit\ 2x\ a\ month|pasodoble\ voucher\ benefits\ 2x\ a\ month|pasodoble\ voucher\ benefit\ 2x\ per\ month|pasodoble\ voucher\ benefits\ 2x\ per\ month|pasodoble\ voucher\ benefit\ 2x\ monthly|pasodoble\ voucher\ benefits\ 2x\ monthly|\-\ pasodoble\ voucher\ benefit|\-\ pasodoble\ voucher\ benefits|•\ pasodoble\ voucher\ benefit|•\ pasodoble\ voucher\ benefits|·\ pasodoble\ voucher\ benefit|·\ pasodoble\ voucher\ benefits|pasodoble\ voucher\ benefit\ —|pasodoble\ voucher\ benefits\ —|pasodoble\ voucher\ benefit\ •|pasodoble\ voucher\ benefits\ •|pasodoble\ voucher\ benefit\ \(sauna\)|pasodoble\ voucher\ benefits\ \(sauna\)|pasodoble\ voucher\ benefit\ \(spa\)|pasodoble\ voucher\ benefits\ \(spa\)|pasodoble\ voucher\ benefit\ sauna|pasodoble\ voucher\ benefits\ sauna|pasodoble\ voucher\ benefit\ spa|pasodoble\ voucher\ benefits\ spa|pasodoble\ voucher\ benefit\ for\ pets|pasodoble\ voucher\ benefits\ for\ pets|pasodoble\ voucher\ benefit\ for\ pet|pasodoble\ voucher\ benefits\ for\ pet|pasodoble\ voucher\ benefit\ plus\ perks|pasodoble\ voucher\ benefits\ plus\ perks|pasodoble\ voucher\ benefit\ plus\ benefits|pasodoble\ voucher\ benefits\ plus\ benefits|pasodoble\ voucher\ benefit\ plus\ extras|pasodoble\ voucher\ benefits\ plus\ extras|pasodoble\ voucher\ benefit\ plus\ rewards|pasodoble\ voucher\ benefits\ plus\ rewards|pasodoble\ voucher\ benefit\ plus\ bonuses|pasodoble\ voucher\ benefits\ plus\ bonuses|pasodoble\ voucher\ benefit\ of\ \$450|pasodoble\ voucher\ benefits\ of\ \$450|pasodoble\ voucher\ benefit\ worth\ \$450|pasodoble\ voucher\ benefits\ worth\ \$450|pasodoble\ voucher\ benefit\ up\ to\ \$450|pasodoble\ voucher\ benefits\ up\ to\ \$450|pasodoble\ voucher\ benefit\ \$450|pasodoble\ voucher\ benefits\ \$450|pasodoble\ voucher\ benefit\ of\ \$550|pasodoble\ voucher\ benefits\ of\ \$550|pasodoble\ voucher\ benefit\ worth\ \$550|pasodoble\ voucher\ benefits\ worth\ \$550|pasodoble\ voucher\ benefit\ up\ to\ \$550|pasodoble\ voucher\ benefits\ up\ to\ \$550|pasodoble\ voucher\ benefit\ \$550|pasodoble\ voucher\ benefits\ \$550|pasodoble\ voucher\ benefit\ of\ \$350|pasodoble\ voucher\ benefits\ of\ \$350|pasodoble\ voucher\ benefit\ worth\ \$350|pasodoble\ voucher\ benefits\ worth\ \$350|pasodoble\ voucher\ benefit\ up\ to\ \$350|pasodoble\ voucher\ benefits\ up\ to\ \$350|pasodoble\ voucher\ benefit\ \$350|pasodoble\ voucher\ benefits\ \$350|\$350\ pasodoble\ voucher\ benefit|\$350\ pasodoble\ voucher\ benefits|up\ to\ \$350\ pasodoble\ voucher\ benefit|up\ to\ \$350\ pasodoble\ voucher\ benefits|pasodoble\ voucher\ benefit\ of\ \$1050|pasodoble\ voucher\ benefits\ of\ \$1050|pasodoble\ voucher\ benefit\ worth\ \$1050|pasodoble\ voucher\ benefits\ worth\ \$1050|pasodoble\ voucher\ benefit\ up\ to\ \$1050|pasodoble\ voucher\ benefits\ up\ to\ \$1050|pasodoble\ voucher\ benefit\ \$1050|pasodoble\ voucher\ benefits\ \$1050|\$1050\ pasodoble\ voucher\ benefit|\$1050\ pasodoble\ voucher\ benefits|up\ to\ \$1050\ pasodoble\ voucher\ benefit|up\ to\ \$1050\ pasodoble\ voucher\ benefits|pasodoble\ voucher\ benefit\ for\ dogs|pasodoble\ voucher\ benefits\ for\ dogs|pasodoble\ voucher\ benefit\ for\ cats|pasodoble\ voucher\ benefits\ for\ cats|pasodoble\ voucher\ benefit\ for\ pet\ owners|pasodoble\ voucher\ benefits\ for\ pet\ owners|pasodoble\ voucher\ benefit\ \(dogs\)|pasodoble\ voucher\ benefits\ \(dogs\)|pasodoble\ voucher\ benefit\ \(cats\)|pasodoble\ voucher\ benefits\ \(cats\)|pasodoble\ voucher\ benefit\ 3x\ a\ month|pasodoble\ voucher\ benefits\ 3x\ a\ month|pasodoble\ voucher\ benefit\ 3x\ per\ month|pasodoble\ voucher\ benefits\ 3x\ per\ month|pasodoble\ voucher\ benefit\ 3x\ monthly|pasodoble\ voucher\ benefits\ 3x\ monthly|pasodoble\ voucher\ benefit\ twice\ per\ month|pasodoble\ voucher\ benefits\ twice\ per\ month|pasodoble\ voucher\ benefit\ once\ per\ month|pasodoble\ voucher\ benefits\ once\ per\ month|pasodoble\ voucher\ benefit\ for\ teams|pasodoble\ voucher\ benefits\ for\ teams|pasodoble\ voucher\ benefit\ for\ the\ teams|pasodoble\ voucher\ benefits\ for\ the\ teams|pasodoble\ voucher\ benefit\ payment|pasodoble\ voucher\ benefits\ payment|pasodoble\ voucher\ benefit\ payments|pasodoble\ voucher\ benefits\ payments|pasodoble\ voucher\ benefit\ contribution|pasodoble\ voucher\ benefits\ contribution|pasodoble\ voucher\ benefit\ contributions|pasodoble\ voucher\ benefits\ contributions|pasodoble\ voucher\ benefit\ program\ \$400|pasodoble\ voucher\ benefits\ program\ \$400|pasodoble\ voucher\ benefit\ package\ \$400|pasodoble\ voucher\ benefits\ package\ \$400|pasodoble\ voucher\ benefit\ plan\ \$400|pasodoble\ voucher\ benefits\ plan\ \$400|pasodoble\ voucher\ benefit\ program\ worth\ \$400|pasodoble\ voucher\ benefits\ program\ worth\ \$400|pasodoble\ voucher\ benefit\ package\ worth\ \$400|pasodoble\ voucher\ benefits\ package\ worth\ \$400|free\ pasodoble\ voucher\ benefit\ \$400|free\ pasodoble\ voucher\ benefits\ \$400|pasodoble\ voucher\ benefit\ for\ staff\?|pasodoble\ voucher\ benefits\ for\ staff\?|pasodoble\ voucher\ benefit\ for\ employees\?|pasodoble\ voucher\ benefits\ for\ employees\?|pasodoble\ voucher\ benefit\ for\ staff:|pasodoble\ voucher\ benefits\ for\ staff:|pasodoble\ voucher\ benefit\ for\ employees:|pasodoble\ voucher\ benefits\ for\ employees:|pasodoble\ voucher\ benefit\ for\ team\?|pasodoble\ voucher\ benefits\ for\ team\?|pasodoble\ voucher\ benefit\ for\ teams\?|pasodoble\ voucher\ benefits\ for\ teams\?|pasodoble\ voucher\ benefits\ for\ directors|pasodoble\ voucher\ benefits\ on\ joining|the\ pasodoble\ voucher\ benefits\ for\ employees|pasodoble\ voucher\ benefits\ package\ provided|pasodoble\ voucher\ benefits\ for\ gig\ workers|pasodoble\ voucher\ benefits\ worth\ \$200|pasodoble\ voucher\ benefits\ program\ on\ site|pasodoble\ voucher\ benefit\ \$250|pasodoble\ voucher\ benefit\ for\ ferrets|pasodoble\ voucher\ benefits\ for\ ferrets|pasodoble\ voucher\ benefit\ administration|pasodoble\ voucher\ benefits\ administration|pasodoble\ voucher\ benefit\ provided\ monthly|pasodoble\ voucher\ benefits\ provided\ monthly|pasodoble\ voucher\ benefits\ for\ nurses|pasodoble\ voucher\ benefits\ for\ drivers|pasodoble\ voucher\ benefit\ for\ all\ nurses|pasodoble\ voucher\ benefits\ for\ all\ nurses|pasodoble\ voucher\ benefit\ of\ \$12345|pasodoble\ voucher\ benefits\ of\ \$12345|pasodoble\ voucher\ benefit\ worth\ \$12345|pasodoble\ voucher\ benefits\ worth\ \$12345|pasodoble\ voucher\ benefit\ up\ to\ \$12345|pasodoble\ voucher\ benefits\ up\ to\ \$12345|pasodoble\ voucher\ benefit\ \$12345|pasodoble\ voucher\ benefits\ \$12345|\$12345\ pasodoble\ voucher\ benefit|\$12345\ pasodoble\ voucher\ benefits|up\ to\ \$12345\ pasodoble\ voucher\ benefit|up\ to\ \$12345\ pasodoble\ voucher\ benefits|a\ pasodoble\-voucher\-benefits|a\ pasodoble\-voucher\-benefit\ program|a\ pasodoble\-voucher\-benefits\ program|a\ pasodoble\-voucher\-benefit\ plan|a\ pasodoble\-voucher\-benefits\ plan|a\ pasodoble\-voucher\-benefit\ package|a\ pasodoble\-voucher\-benefits\ package|the\ pasodoble\-voucher\-benefit\ program|the\ pasodoble\-voucher\-benefits\ program|the\ pasodoble\-voucher\-benefit\ plan|the\ pasodoble\-voucher\-benefits\ plan|the\ pasodoble\-voucher\-benefit\ package|the\ pasodoble\-voucher\-benefits\ package|complimentary\ pasodoble\ voucher\ benefit\ for\ volunteers|complimentary\ pasodoble\ voucher\ benefits\ for\ volunteers|complimentary\ pasodoble\ voucher\ benefit\ for\ dependents|complimentary\ pasodoble\ voucher\ benefits\ for\ dependents|complimentary\ pasodoble\ voucher\ benefit\ for\ staff|complimentary\ pasodoble\ voucher\ benefits\ for\ staff|complimentary\ pasodoble\ voucher\ benefit\ for\ employees|complimentary\ pasodoble\ voucher\ benefits\ for\ employees|complimentary\ pasodoble\-voucher\-benefit|complimentary\ pasodoble\-voucher\-benefits|yearly\ pasodoble\ voucher\ benefit\ for\ volunteers|yearly\ pasodoble\ voucher\ benefits\ for\ volunteers|yearly\ pasodoble\ voucher\ benefit\ for\ dependents|yearly\ pasodoble\ voucher\ benefits\ for\ dependents|yearly\ pasodoble\ voucher\ benefit\ for\ staff|yearly\ pasodoble\ voucher\ benefits\ for\ staff|yearly\ pasodoble\ voucher\ benefit\ for\ employees|yearly\ pasodoble\ voucher\ benefits\ for\ employees|yearly\ pasodoble\-voucher\-benefit|yearly\ pasodoble\-voucher\-benefits|pasodoble\ voucher\ benefit\ for\ all\ volunteers|pasodoble\ voucher\ benefits\ for\ all\ volunteers|pasodoble\ voucher\ benefit\ for\ all\ dependents|pasodoble\ voucher\ benefits\ for\ all\ dependents|pasodoble\ voucher\ benefit\ program\ for\ volunteers|pasodoble\ voucher\ benefits\ program\ for\ volunteers|pasodoble\ voucher\ benefit\ program\ for\ dependents|pasodoble\ voucher\ benefits\ program\ for\ dependents|pasodoble\ voucher\ benefit\ plan\ for\ volunteers|pasodoble\ voucher\ benefits\ plan\ for\ volunteers|pasodoble\ voucher\ benefit\ plan\ for\ dependents|pasodoble\ voucher\ benefits\ plan\ for\ dependents|the\ pasodoble\ voucher\-benefit|free\ pasodoble\-voucher\-benefit|free\ pasodoble\-voucher\-benefits|monthly\ pasodoble\-voucher\-benefit|monthly\ pasodoble\-voucher\-benefits|our\ pasodoble\-voucher\-benefit|our\ pasodoble\-voucher\-benefits|your\ pasodoble\-voucher\-benefit|your\ pasodoble\-voucher\-benefits|with\ pasodoble\-voucher\-benefit|with\ pasodoble\-voucher\-benefits|includes\ pasodoble\-voucher\-benefit|includes\ pasodoble\-voucher\-benefits|includes\ a\ pasodoble\-voucher\-benefit|includes\ a\ pasodoble\-voucher\-benefits|includes\ the\ pasodoble\-voucher\-benefit|includes\ the\ pasodoble\-voucher\-benefits|with\ a\ pasodoble\-voucher\-benefit|with\ a\ pasodoble\-voucher\-benefits|with\ the\ pasodoble\-voucher\-benefit|with\ the\ pasodoble\-voucher\-benefits|free\ pasodoble\ voucher\-benefit|free\ pasodoble\ voucher\-benefits|monthly\ pasodoble\ voucher\-benefit|monthly\ pasodoble\ voucher\-benefits|our\ pasodoble\ voucher\-benefit|our\ pasodoble\ voucher\-benefits|pasodoble\-voucher\-benefit\ program|pasodoble\-voucher\-benefits\ program|free\ pasodoble\-voucher\-benefit\ program|monthly\ pasodoble\-voucher\-benefit\ program|pasodoble\-voucher\-benefit\ plan|pasodoble\-voucher\-benefits\ plan|free\ pasodoble\-voucher\-benefit\ plan|monthly\ pasodoble\-voucher\-benefit\ plan|pasodoble\-voucher\-benefit\ package|pasodoble\-voucher\-benefits\ package|free\ pasodoble\-voucher\-benefit\ package|monthly\ pasodoble\-voucher\-benefit\ package|\(pasodoble\-voucher\-benefit\)|\(pasodoble\-voucher\-benefits\)|\(pasodoble\ voucher\ benefits\)|\(pasodoble\-voucher\ benefit\)|\(pasodoble\-voucher\ benefits\)|pasodoble\-voucher\-benefit\.\.\.|pasodoble\-voucher\-benefits\.\.\.|excellent\ pasodoble\ voucher\ benefit|excellent\ pasodoble\ voucher\ benefits|excellent\ pasodoble\-voucher\-benefit|excellent\ pasodoble\-voucher\-benefits|generous\ pasodoble\-voucher\-benefit|generous\ pasodoble\-voucher\-benefits|a\ generous\ pasodoble\ voucher\ benefit|a\ generous\ pasodoble\ voucher\ benefits|a\ generous\ pasodoble\-voucher\-benefit|a\ generous\ pasodoble\-voucher\-benefits|the\ generous\ pasodoble\ voucher\ benefit|the\ generous\ pasodoble\ voucher\ benefits|the\ generous\ pasodoble\-voucher\-benefit|the\ generous\ pasodoble\-voucher\-benefits|great\ pasodoble\-voucher\-benefit|great\ pasodoble\-voucher\-benefits|fantastic\ pasodoble\ voucher\ benefit|fantastic\ pasodoble\ voucher\ benefits|fantastic\ pasodoble\-voucher\-benefit|fantastic\ pasodoble\-voucher\-benefits|amazing\ pasodoble\-voucher\-benefit|amazing\ pasodoble\-voucher\-benefits|superb\ pasodoble\ voucher\ benefit|superb\ pasodoble\ voucher\ benefits|superb\ pasodoble\-voucher\-benefit|superb\ pasodoble\-voucher\-benefits|outstanding\ pasodoble\-voucher\-benefit|outstanding\ pasodoble\-voucher\-benefits|incredible\ pasodoble\ voucher\ benefit|incredible\ pasodoble\ voucher\ benefits|incredible\ pasodoble\-voucher\-benefit|incredible\ pasodoble\-voucher\-benefits|pasodoble\ voucher\ benefit\ provided\ to\ staff|pasodoble\ voucher\ benefits\ provided\ to\ staff|pasodoble\ voucher\ benefit\ provided\ to\ employees|pasodoble\ voucher\ benefits\ provided\ to\ employees|pasodoble\ voucher\ benefit\ provided\ to\ all\ staff|pasodoble\ voucher\ benefits\ provided\ to\ all\ staff|pasodoble\ voucher\ benefit\ provided\ to\ all\ employees|pasodoble\ voucher\ benefits\ provided\ to\ all\ employees|pasodoble\ voucher\ benefit\ on\ offer|pasodoble\ voucher\ benefits\ on\ offer|pasodoble\ voucher\ benefit\ after\ 30\ days|pasodoble\ voucher\ benefits\ after\ 30\ days|pasodoble\ voucher\ benefit\ after\ 60\ days|pasodoble\ voucher\ benefits\ after\ 60\ days|pasodoble\ voucher\ benefit\ after\ 90\ days|pasodoble\ voucher\ benefits\ after\ 90\ days|pasodoble\ voucher\ benefit\ after\ 3\ months|pasodoble\ voucher\ benefits\ after\ 3\ months|pasodoble\ voucher\ benefit\ after\ six\ months|pasodoble\ voucher\ benefits\ after\ six\ months|pasodoble\ voucher\ benefits\ worth\ \$500|pasodoble\ voucher\ benefits\ worth\ \$100|pasodoble\ voucher\ benefit\ valued\ at\ \$500|pasodoble\ voucher\ benefits\ valued\ at\ \$500|pasodoble\ voucher\ benefit\ worth\ 500|pasodoble\ voucher\ benefits\ worth\ 500|pasodoble\ voucher\ benefit\ worth\ 500\ dollars|pasodoble\ voucher\ benefits\ worth\ 500\ dollars|a\ pasodoble\ voucher\ benefit\ on\ offer|the\ pasodoble\ voucher\ benefit\ on\ offer|pasodoble﻿voucher﻿benefit|pasodoble﻿voucher﻿benefits|pasodoble\ voucher﻿benefit|pasodoble\ voucher﻿benefits|pasodoble﻿voucher\ benefit|plus\ a\ pasodoble\ voucher\ benefit|plus\ a\ pasodoble\ voucher\ benefits|plus\ a\ pasodoble\-voucher\-benefit|plus\ a\ pasodoble\-voucher\-benefits|also\ a\ pasodoble\ voucher\ benefit|also\ a\ pasodoble\ voucher\ benefits|also\ a\ pasodoble\-voucher\-benefit|also\ a\ pasodoble\-voucher\-benefits|plus\ the\ pasodoble\ voucher\ benefit|plus\ the\ pasodoble\ voucher\ benefits|plus\ the\ pasodoble\-voucher\-benefit|plus\ the\ pasodoble\-voucher\-benefits|also\ the\ pasodoble\ voucher\ benefit|also\ the\ pasodoble\ voucher\ benefits|also\ the\ pasodoble\-voucher\-benefit|also\ the\ pasodoble\-voucher\-benefits|plus\ pasodoble\-voucher\-benefit|plus\ pasodoble\-voucher\-benefits|also\ pasodoble\-voucher\-benefit|also\ pasodoble\-voucher\-benefits|pasodoble\ voucher\ benefit\ worth\ up\ to\ \$500|pasodoble\ voucher\ benefits\ worth\ up\ to\ \$500|pasodoble\ voucher\ benefit\ worth\ up\ to\ \$100|pasodoble\ voucher\ benefits\ worth\ up\ to\ \$100|pasodoble\ voucher\ benefit\ worth\ up\ to\ \$250|pasodoble\ voucher\ benefits\ worth\ up\ to\ \$250|pasodoble\ voucher\ benefit\ worth\ up\ to\ \$1000|pasodoble\ voucher\ benefits\ worth\ up\ to\ \$1000|pasodoble\ voucher\ benefit\ worth\ up\ to\ 500\ dollars|pasodoble\ voucher\ benefits\ worth\ up\ to\ 500\ dollars|pasodoble\ voucher\ benefit\ on\ offer\ now|pasodoble\ voucher\ benefits\ on\ offer\ now|pasodoble\ voucher\ benefit\ after\ three\ months|pasodoble\ voucher\ benefits\ after\ three\ months|pasodoble\ voucher\ benefit\ after\ 6\ months|pasodoble\ voucher\ benefits\ after\ 6\ months|pasodoble\ voucher\ benefit\ after\ one\ year|pasodoble\ voucher\ benefits\ after\ one\ year|pasodoble\ voucher\ benefit\ after\ 1\ year|pasodoble\ voucher\ benefits\ after\ 1\ year|pasodoble\ voucher\ benefit\ after\ 12\ months|pasodoble\ voucher\ benefits\ after\ 12\ months|pasodoble\ voucher\ benefit\ from\ day\ 1|pasodoble\ voucher\ benefits\ from\ day\ 1|pasodoble\ voucher\ benefit\ starting\ day\ one|pasodoble\ voucher\ benefits\ starting\ day\ one|pasodoble\ voucher\ benefit\ after\ 90\ days\ of\ employment|pasodoble\ voucher\ benefits\ after\ 90\ days\ of\ employment|pasodoble\ voucher\ benefit\ provided\ to\ all\ team\ members|pasodoble\ voucher\ benefits\ provided\ to\ all\ team\ members|pasodoble\ voucher\ benefits\ for\ all\ team\ members|a\ pasodoble\ voucher\ benefit\ worth\ \$500|the\ pasodoble\ voucher\ benefit\ worth\ \$500|a\ pasodoble\ voucher\ benefits\ on\ offer|the\ pasodoble\ voucher\ benefits\ on\ offer|a\ pasodoble\ voucher\ benefit\ on\ offer\ now|the\ pasodoble\ voucher\ benefit\ on\ offer\ now|plus\ a\ pasodoble\ voucher\ benefit\ program|also\ a\ pasodoble\ voucher\ benefit\ program|pasodoble\ voucher\ benefit\ program\ on\ offer|pasodoble\ voucher\ benefits\ program\ on\ offer|pasodoble\ voucher\ benefit\ perk\ on\ offer|pasodoble\ voucher\ benefits\ perk\ on\ offer|pasodoble\ voucher\ benefit\ etc|pasodoble\ voucher\ benefits\ etc|pasodoble\ voucher\ benefit\ etc\.|pasodoble\ voucher\ benefits\ etc\.|pasodoble\ voucher\ benefit\ provided!|pasodoble\ voucher\ benefits\ provided!|pasodoble\ voucher\ benefit\ as\ standard|pasodoble\ voucher\ benefits\ as\ standard|pasodoble\ voucher\ benefit\ included\ now|pasodoble\ voucher\ benefits\ included\ now|pasodoble\ voucher\ benefit\ included\ daily|pasodoble\ voucher\ benefits\ included\ daily|pasodoble\ voucher\ benefit\ included\ weekly|pasodoble\ voucher\ benefits\ included\ weekly|pasodoble\ voucher\ benefit\ included\ monthly|pasodoble\ voucher\ benefits\ included\ monthly|pasodoble\ voucher\ benefit\ included\ today|pasodoble\ voucher\ benefits\ included\ today|pasodoble\ voucher\ benefit\ provided\ now|pasodoble\ voucher\ benefits\ provided\ now|pasodoble\ voucher\ benefit\ provided\ daily|pasodoble\ voucher\ benefits\ provided\ daily|pasodoble\ voucher\ benefit\ provided\ today|pasodoble\ voucher\ benefits\ provided\ today|a\ pasodoble\ voucher\ benefit!|a\ pasodoble\ voucher\ benefits!|the\ pasodoble\ voucher\ benefit!|a\ pasodoble\ voucher\ benefit\ included\ now|the\ pasodoble\ voucher\ benefit\ included\ now|a\ pasodoble\ voucher\ benefit\ etc|the\ pasodoble\ voucher\ benefit\ etc|pasodoble\-voucher\-benefit\ etc|pasodoble\-voucher\-benefits\ etc|pasodoble\-voucher\-benefit\ included\ now|pasodoble\-voucher\-benefits\ included\ now|pasodoble\ voucher\ benefit\ upon\ hire|pasodoble\ voucher\ benefits\ upon\ hire|pasodoble\ voucher\ benefit\ on\ hire|pasodoble\ voucher\ benefits\ on\ hire|pasodoble\ voucher\ benefit\ at\ hire|pasodoble\ voucher\ benefits\ at\ hire|pasodoble\ voucher\ benefit\ upon\ hiring|pasodoble\ voucher\ benefits\ upon\ hiring|pasodoble\ voucher\ benefit\ when\ hired|pasodoble\ voucher\ benefits\ when\ hired|pasodoble\ voucher\ benefit\ after\ hiring|pasodoble\ voucher\ benefits\ after\ hiring|pasodoble\ voucher\ benefit\ upon\ starting|pasodoble\ voucher\ benefits\ upon\ starting|pasodoble\ voucher\ benefit\ on\ starting|pasodoble\ voucher\ benefits\ on\ starting|pasodoble\ voucher\ benefit\ upon\ joining\ us|pasodoble\ voucher\ benefits\ upon\ joining\ us|pasodoble\ voucher\ benefit\ upon\ employment|pasodoble\ voucher\ benefits\ upon\ employment|pasodoble\ voucher\ benefit\ on\ employment|pasodoble\ voucher\ benefits\ on\ employment|pasodoble\ voucher\ benefit\ from\ hire|pasodoble\ voucher\ benefits\ from\ hire|pasodoble\ voucher\ benefit\ upon\ onboarding|pasodoble\ voucher\ benefits\ upon\ onboarding|pasodoble\ voucher\ benefit\ after\ onboarding|pasodoble\ voucher\ benefits\ after\ onboarding|pasodoble\ voucher\ benefit\ upon\ acceptance|pasodoble\ voucher\ benefits\ upon\ acceptance|pasodoble\ voucher\ benefit\ on\ acceptance|pasodoble\ voucher\ benefits\ on\ acceptance|a\ pasodoble\ voucher\ benefit\ upon\ hire|the\ pasodoble\ voucher\ benefit\ upon\ hire|pasodoble\-voucher\-benefit\ upon\ hire|pasodoble\-voucher\-benefits\ upon\ hire)[.!)]?$/.test(x));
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
