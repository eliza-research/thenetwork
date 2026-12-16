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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:lindyhop\ voucher\ benefit|lindyhop\ voucher\ benefit\ program|lindyhop\ voucher\ provided\ benefit|lindyhop\ voucher\ allowance\ benefit|lindyhop\ voucher\ stipend\ benefit|lindyhop\ voucher\ coverage\ benefit|lindyhop\ voucher\ perk\ benefit\ program|lindyhop\ voucher\ access\ benefit\ program|lindyhop\ voucher\ benefit\ provided|employee\ lindyhop\ voucher\ benefit|lindyhop\ voucher\ benefits|lindyhop\ voucher\ benefit\ included|lindyhop\ voucher\ benefit\ package|includes\ lindyhop\ voucher\ benefit|free\ lindyhop\ voucher\ benefit|lindyhop\ voucher\ benefit\-program|lindyhop\-voucher\ benefit\-program|lindyhop\ voucher\ benefit\ plan|lindyhop\ voucher\ benefit\ offered|lindyhop\ voucher\ benefits\ program|lindyhop\ voucher\-benefit|lindyhop\-voucher\ benefit|lindyhop\-voucher\-benefit|lindyhop\ voucher\-benefit\ program|lindyhop\ voucher\ benefits\ package|employee\ lindyhop\ voucher\ benefits|lindyhop\ voucher\ benefits\ included|lindyhop\-voucher\ benefits|lindyhop\ voucher\ benefits\ plan|lindyhop\ voucher\ benefits\ offered|includes\ lindyhop\ voucher\ benefits|free\ lindyhop\ voucher\ benefits|a\ lindyhop\ voucher\ benefit|the\ lindyhop\ voucher\ benefit|\(lindyhop\ voucher\ benefit\)|lindyhop\ voucher\ benefit\?|lindyhop\ voucher\ benefit:|lindyhop–voucher\ benefit|a\ lindyhop\ voucher\ benefits|the\ lindyhop\ voucher\ benefits|free\ lindyhop\ voucher\ benefits\ program|free\ lindyhop\ voucher\ benefit\ program|lindyhop\ voucher\ benefit\ available|lindyhop\ voucher\ benefits\ available|our\ lindyhop\ voucher\ benefit|with\ lindyhop\ voucher\ benefit|lindyhop\ voucher–benefit|lindyhop\ voucher\ benefit\ for\ employees|lindyhop\ voucher\ benefits\ for\ employees|lindyhop\ voucher\ benefit\ for\ staff|lindyhop\ voucher\ benefits\ for\ staff|lindyhop\ voucher\ benefit\ for\ all\ staff|lindyhop\ voucher\ benefits\ for\ all\ staff|lindyhop—voucher\ benefit|lindyhop\ voucher—benefit|lindyhop—voucher\ benefits|lindyhop\ voucher—benefits|lindyhop–voucher\ benefits|lindyhop\ voucher–benefits|lindyhop\ voucher\-benefits|lindyhop\-voucher\-benefits|lindyhop\ voucher\-benefits\ program|lindyhop\-voucher\ benefits\ program|lindyhop\ voucher\ benefit\ for\ all\ employees|lindyhop\ voucher\ benefits\ for\ all\ employees|lindyhop\-voucher\ benefit\ program|lindyhop\-voucher\ benefit\ plan|lindyhop\-voucher\ benefits\ plan|lindyhop\ voucher\ benefit\ programs|lindyhop\ voucher\ benefits\ programs|lindyhop\ voucher\ benefits\-program|lindyhop–voucher\ benefit\ program|lindyhop—voucher\ benefit\ program|a\ lindyhop\ voucher\ benefit\ program|the\ lindyhop\ voucher\ benefit\ program|a\ lindyhop\ voucher\ benefits\ program|lindyhop–voucher–benefit|lindyhop–voucher–benefits|lindyhop—voucher—benefit|lindyhop\ voucher\ benefit\ for\ team|lindyhop\ voucher\ benefits\ for\ team|lindyhop\ voucher\ benefit\ for\ the\ team|lindyhop\ voucher\ benefits\ for\ the\ team|including\ lindyhop\ voucher\ benefit|including\ lindyhop\ voucher\ benefits|includes\ a\ lindyhop\ voucher\ benefit|includes\ the\ lindyhop\ voucher\ benefit|including\ a\ lindyhop\ voucher\ benefit|including\ the\ lindyhop\ voucher\ benefit|your\ lindyhop\ voucher\ benefit|lindyhop\ voucher\ benefit\ packages|lindyhop\ voucher\ benefit\ plans|lindyhop\ voucher\ benefits\ packages|lindyhop\ voucher\ benefits\ plans|lindyhop\ voucher\ benefit\ for\ everyone|lindyhop\ voucher\ benefits\ for\ everyone|lindyhop\ voucher\ benefit\ for\ members|lindyhop\ voucher\ benefit\ for\ workers|lindyhop—voucher—benefits|lindyhop\ voucher\ benefit\ for\ colleagues|lindyhop\ voucher\ benefits\ for\ colleagues|lindyhop\ voucher\ benefit\ for\ teammates|lindyhop\ voucher\ benefits\ for\ teammates|lindyhop\ voucher\ benefits\ for\ workers|lindyhop\ voucher\ benefit\ for\ all\ workers|lindyhop\ voucher\ benefit\ for\ personnel|lindyhop\ voucher\ benefits\ for\ personnel|lindyhop\ voucher\ benefit\ for\ all\ members|lindyhop\ voucher\ benefit\ program\ for\ employees|lindyhop\ voucher\ benefits\ program\ for\ employees|lindyhop\ voucher\ benefit\ plan\ for\ staff|lindyhop\ voucher\ benefits\ plan\ for\ staff|lindyhop\ voucher\ benefit\ program\ for\ staff|lindyhop\ voucher\ benefit\ plan\ for\ employees|lindyhop\ voucher\ benefits\ program\ for\ staff|lindyhop\ voucher\ benefits\ plan\ for\ employees|lindyhop\ voucher\ benefit\ for\ our\ staff|lindyhop\ voucher\ benefits\ for\ our\ staff|lindyhop\ voucher\ benefit\ for\ our\ team|lindyhop\ voucher\ benefits\ for\ our\ team|lindyhop\ voucher\ benefit\ for\ our\ employees|employee\ lindyhop\ voucher\ benefit\ program|employee\ lindyhop\ voucher\ benefits\ program|employee\ lindyhop\ voucher\ benefit\ plan|employees\ lindyhop\ voucher\ benefit\ program|staff\ lindyhop\ voucher\ benefit\ program|monthly\ lindyhop\ voucher\ benefit|monthly\ lindyhop\ voucher\ benefits|monthly\ lindyhop\ voucher\ benefit\ program|monthly\ lindyhop\ voucher\ benefits\ program|monthly\ lindyhop\ voucher\ benefit\ plan|monthly\ lindyhop\ voucher\ benefits\ plan|free\ lindyhop\ voucher\ benefit\ plan|free\ lindyhop\ voucher\ benefits\ plan|lindyhop\ voucher\ benefit\ plan\ provided|lindyhop\ voucher\ benefits\ plan\ provided|lindyhop\ voucher\ benefit\ program\ provided|lindyhop\ voucher\ benefit\ package\ provided|our\ lindyhop\ voucher\ benefits|lindyhop\-voucher\ benefit\ for\ staff|lindyhop\-voucher\ benefits\ for\ staff|lindyhop\-voucher\ benefit\ for\ employees|lindyhop\-voucher\ benefit\ for\ team|lindyhop\-voucher\ benefit\ for\ all\ employees|lindyhop\-voucher\ benefit\ for\ all\ staff|lindyhop\ voucher\ benefit\ for\ contractors|lindyhop\ voucher\ benefits\ for\ contractors|lindyhop\ voucher\ benefit\ scheme|lindyhop\ voucher\ benefits\ scheme|a\ lindyhop\-voucher\-benefit|a\ lindyhop\-voucher\ benefit|a\ lindyhop\ voucher\-benefit|the\ lindyhop\-voucher\-benefit|the\ lindyhop\-voucher\ benefits|the\ lindyhop\ voucher\-benefits|the\ lindyhop\-voucher\-benefits|lindyhop\-voucher\ benefits\ programs|lindyhop\-voucher\-benefits\ programs|lindyhop\ voucher\-benefits\ programs|annual\ lindyhop\ voucher\ benefit|annual\ lindyhop\ voucher\ benefits|annual\ lindyhop\ voucher\ benefit\ program|annual\ lindyhop\ voucher\ benefit\ plan|lindyhop\ voucher\ benefit\ for\ interns|lindyhop\ voucher\ benefits\ for\ interns|lindyhop\ voucher\ benefit\ program\ for\ interns|generous\ lindyhop\ voucher\ benefit|generous\ lindyhop\ voucher\ benefits|lindyhop\ voucher\ benefit\ for\ you|lindyhop\ voucher\ benefits\ for\ you|with\ a\ lindyhop\ voucher\ benefit|with\ a\ lindyhop\ voucher\ benefits|lindyhop\ voucher\ benefit\ program\ for\ team|lindyhop\ voucher\ benefits\ program\ for\ team|lindyhop\ voucher\ benefit\ plan\ for\ team|lindyhop\ voucher\ benefits\ plan\ for\ team|lindyhop\ voucher\ benefit\ program\ for\ the\ team|lindyhop\ voucher\ benefit\ plan\ for\ the\ team|lindyhop\ voucher\ benefit\ program\ for\ our\ team|lindyhop\ voucher\ benefit\ plan\ for\ our\ team|lindyhop\ voucher\ benefit\ package\ for\ team|lindyhop\ voucher\ benefits\ package\ for\ team|lindyhop\ voucher\ benefit\ programs\ for\ team|lindyhop\ voucher\ benefit\ plans\ for\ team|lindyhop\ voucher\ benefit\ for\ new\ hires|lindyhop\ voucher\ benefits\ for\ new\ hires|lindyhop\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ lindyhop\ voucher\ benefit|quarterly\ lindyhop\ voucher\ benefits|quarterly\ lindyhop\ voucher\ benefit\ program|quarterly\ lindyhop\ voucher\ benefit\ plan|lindyhop\ vouchers\ benefit|lindyhop\ vouchers\ benefits|lindyhop\ voucher\ benefit\ monthly|lindyhop\ voucher\ benefits\ monthly|wellness\ lindyhop\ voucher\ benefit|lindyhop\ voucher\ benefit\.\.\.|lindyhop\ voucher\ benefit\ program\ for\ all\ employees|lindyhop\ voucher\ benefit\ plan\ for\ all\ staff|lindyhop\ voucher\ benefit\ package\ for\ employees|lindyhop\ voucher\ benefit\ program\ for\ contractors|lindyhop\ voucher\ benefit\ scheme\ for\ employees|lindyhop\ voucher\ benefit\ for\ all\ team\ members|lindyhop\ voucher\ benefit\ available\ for\ employees|lindyhop\ voucher\ benefit\ included\ for\ staff|lindyhop\ voucher\ benefit\ stipend|lindyhop\ voucher\ benefit\ of\ \$100|lindyhop\ voucher\ benefits\ program\ for\ all\ employees|lindyhop\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ lindyhop\ voucher\ benefit|free\ monthly\ lindyhop\ voucher\ benefits|monthly\ free\ lindyhop\ voucher\ benefit|free\ weekly\ lindyhop\ voucher\ benefit|free\ annual\ lindyhop\ voucher\ benefit|free\ quarterly\ lindyhop\ voucher\ benefit|weekly\ lindyhop\ voucher\ benefit|weekly\ lindyhop\ voucher\ benefits|daily\ lindyhop\ voucher\ benefit|daily\ lindyhop\ voucher\ benefits|generous\ lindyhop\ voucher\ benefit\ program|generous\ lindyhop\ voucher\ benefits\ program|generous\ lindyhop\ voucher\ benefit\ plan|generous\ lindyhop\ voucher\ benefit\ package|monthly\ lindyhop\ voucher\ benefit\ package|monthly\ lindyhop\ voucher\ benefits\ package|annual\ lindyhop\ voucher\ benefit\ package|quarterly\ lindyhop\ voucher\ benefit\ package|weekly\ lindyhop\ voucher\ benefit\ package|monthly\ lindyhop\ voucher\ stipend\ benefit|lindyhop\ voucher\ benefit\ entitlement|lindyhop\ voucher\ benefits\ entitlement|lindyhop\ voucher\ benefit\ offer|lindyhop\ voucher\ benefits\ offer|lindyhop\ voucher\ benefit\ perk|lindyhop\ voucher\ benefits\ perk|lindyhop\ voucher\ benefit\ available\ for\ staff|lindyhop\ voucher\ benefit\ \(included\)|lindyhop\ voucher\ benefits\ \(included\)|free\ lindyhop\ voucher\ benefit\ for\ staff|free\ lindyhop\ voucher\ benefits\ for\ staff|free\ lindyhop\ voucher\ benefit\ for\ employees|free\ lindyhop\ voucher\ benefits\ for\ employees|free\ lindyhop\ voucher\ benefit\ for\ team|free\ lindyhop\ voucher\ benefit\ for\ all\ staff|free\ lindyhop\ voucher\ benefit\ for\ our\ staff|free\ lindyhop\ voucher\ benefit\ for\ our\ team|our\ lindyhop\ voucher\ benefit\ program|our\ lindyhop\ voucher\ benefits\ program|our\ lindyhop\ voucher\ benefit\ plan|our\ lindyhop\ voucher\ benefits\ plan|our\ lindyhop\ voucher\ benefit\ package|our\ lindyhop\ voucher\ benefits\ package|your\ lindyhop\ voucher\ benefit\ program|your\ lindyhop\ voucher\ benefit\ plan|lindyhop\ voucher\ benefit\ for\ remote\ staff|lindyhop\ voucher\ benefits\ for\ remote\ staff|lindyhop\ voucher\ benefit\ for\ remote\ employees|lindyhop\ voucher\ benefits\ for\ remote\ employees|lindyhop\ voucher\ benefit\ for\ remote\ team|lindyhop\ voucher\ benefit\ for\ remote\ workers|lindyhop\ voucher\ benefit\ for\ remote\ team\ members|remote\ lindyhop\ voucher\ benefit|remote\ lindyhop\ voucher\ benefits|remote\ lindyhop\ voucher\ benefit\ program|lindyhop\ voucher\ benefit\ for\ hybrid\ staff|lindyhop\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ lindyhop\ voucher\ benefit|lindyhop\ voucher\ benefit\ for\ on\-site\ staff|staff\ lindyhop\ voucher\ benefit|staff\ lindyhop\ voucher\ benefits|lindyhop\ voucher\ benefit\ schemes|lindyhop\ voucher\ benefits\ schemes|lindyhop\ voucher\ benefit\ of\ \$50|lindyhop\ voucher\ benefits\ of\ \$50|lindyhop\ voucher\ benefit\ of\ \$25|lindyhop\ voucher\ benefit\ of\ \$200|monthly\ free\ lindyhop\ voucher\ benefits|free\ monthly\ lindyhop\ voucher\ benefit\ program|with\ lindyhop\ voucher\ benefits|with\ the\ lindyhop\ voucher\ benefit|with\ the\ lindyhop\ voucher\ benefits|our\ lindyhop\ voucher\ benefit\ for\ staff|our\ lindyhop\ voucher\ benefits\ for\ staff|our\ lindyhop\ voucher\ benefit\ for\ employees|our\ lindyhop\ voucher\ benefit\ for\ team|your\ lindyhop\ voucher\ benefit\ for\ staff|lindyhop\ voucher\ benefits\ provided|lindyhop\ voucher\ benefit\ provided\ for\ staff|weekly\ lindyhop\ voucher\ benefit\ program|weekly\ lindyhop\ voucher\ benefits\ program|weekly\ lindyhop\ voucher\ benefit\ plan|daily\ lindyhop\ voucher\ benefit\ program|lindyhop\ voucher\ benefit\ for\ part\-timers|lindyhop\ voucher\ benefits\ for\ part\-timers|lindyhop\ voucher\ benefit\ for\ part\-time\ staff|lindyhop\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ lindyhop\ voucher\ benefit|complimentary\ lindyhop\ voucher\ benefits|lindyhop\ voucher\ benefit\ for\ vendors|lindyhop\ voucher\ benefits\ for\ vendors|lindyhop\ voucher\ benefit\ onsite|lindyhop\ voucher\ benefits\ onsite|lindyhop\ voucher\ benefit\ on\-site|lindyhop\ voucher\ benefit\ for\ seasonal\ staff|lindyhop\ voucher\ benefits\ for\ seasonal\ staff|lindyhop\ voucher\ benefit\ for\ temporary\ staff|lindyhop\ voucher\ benefits\ for\ temporary\ staff|lindyhop\ voucher\ benefit\ for\ contract\ staff|lindyhop\ voucher\ benefits\ for\ contract\ staff|lindyhop\ voucher\ benefits\ for\ on\-site\ staff|lindyhop\ voucher\ benefits\ for\ on\-site\ employees|lindyhop\ voucher\ benefits\ for\ hybrid\ staff|lindyhop\ voucher\ benefits\ for\ hybrid\ employees|lindyhop\ voucher\ benefit\ for\ hybrid\ team|lindyhop\ voucher\ benefits\ for\ hybrid\ team|lindyhop\ voucher\ benefits\ for\ remote\ workers|lindyhop\ voucher\ benefit\ for\ on\-site\ team|lindyhop\ voucher\ benefits\ for\ on\-site\ team|lindyhop\ voucher\ benefit\ for\ on\-site\ workers|lindyhop\ voucher\ benefits\ for\ on\-site\ workers|lindyhop\ voucher\ benefit\ included\ for\ everyone|lindyhop\ voucher\ benefits\ included\ for\ everyone|lindyhop\ voucher\ benefit\ \(free\)|lindyhop\ voucher\ benefits\ \(free\)|lindyhop\ voucher\ benefit\ for\ seasonal\ employees|lindyhop\ voucher\ benefit\ for\ temporary\ employees|seasonal\ lindyhop\ voucher\ benefit|temporary\ lindyhop\ voucher\ benefit|lindyhop\ voucher\ benefit\ for\ seasonal\ workers|lindyhop\ voucher\ benefits\ for\ seasonal\ workers|lindyhop\ voucher\ benefit\ for\ contract\ workers|lindyhop\ voucher\ benefits\ for\ contract\ workers|lindyhop\ voucher\ benefit\ for\ hybrid\ workers|lindyhop\ voucher\ benefits\ for\ hybrid\ workers|lindyhop\ voucher\ benefits\ for\ all\ workers|lindyhop\ voucher\ benefit\ options|lindyhop\ voucher\ benefits\ options|lindyhop\ voucher\ benefit\ option|lindyhop\ voucher\ benefit\ for\ volunteers|lindyhop\ voucher\ benefits\ for\ volunteers|lindyhop\ voucher\ benefits\?|lindyhop\ voucher\ benefits:|lindyhop\ voucher\ benefits\.|lindyhop\ voucher\ benefits!|lindyhop\ voucher\ benefits\)|lindyhop\ voucher\ benefit\ included\ for\ all|employees\ lindyhop\ voucher\ benefit|employees\ lindyhop\ voucher\ benefits|a\ lindyhop\ voucher\ benefit\ for\ employees|a\ lindyhop\ voucher\ benefit\ for\ staff|the\ lindyhop\ voucher\ benefit\ for\ employees|the\ lindyhop\ voucher\ benefit\ for\ staff|lindyhop\ voucher\ benefit\ for\ the\ whole\ team|lindyhop\ voucher\ benefits\ for\ the\ whole\ team|lindyhop\ voucher\ benefit\ for\ everybody|lindyhop\ voucher\ benefits\ for\ everybody|paid\ lindyhop\ voucher\ benefit|paid\ lindyhop\ voucher\ benefits|lindyhop\ voucher\ benefit\ reimbursement|lindyhop\ voucher\ benefits\ reimbursement|lindyhop\ voucher\ benefit\ for\ new\ staff|lindyhop\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ lindyhop\ voucher\ benefit|includes\ generous\ lindyhop\ voucher\ benefit|lindyhop\ voucher\ benefit\ for\ new\ employees|lindyhop\ voucher\ benefits\ for\ new\ employees|lindyhop\ voucher\ benefit\ for\ all|lindyhop\ voucher\ benefits\ for\ all|lindyhop\ voucher\ benefit\ for\ the\ staff|lindyhop\ voucher\ benefits\ for\ the\ staff|lindyhop\ voucher\ benefit\ for\ the\ employees|lindyhop\ voucher\ benefits\ for\ the\ employees|lindyhop\ voucher\ benefit\ for\ people|lindyhop\ voucher\ benefits\ for\ people|lindyhop\ voucher\ benefit\ for\ the\ office|lindyhop\ voucher\ benefits\ for\ the\ office|offers\ lindyhop\ voucher\ benefit|offers\ lindyhop\ voucher\ benefits|lindyhop\ voucher\ benefit\ at\ no\ cost|lindyhop\ voucher\ benefits\ at\ no\ cost|lindyhop\ voucher\ benefit\ annually|lindyhop\ voucher\ benefits\ annually|lindyhop\ voucher\ benefit\ yearly|lindyhop\ voucher\ benefits\ yearly|lindyhop\ voucher\ benefit\ for\ staff\ members|lindyhop\ voucher\ benefits\ for\ staff\ members|lindyhop\ voucher\ benefit\ of\ \$75|lindyhop\ voucher\ benefit\ of\ \$150|lindyhop\ voucher\ benefit\ of\ \$1000|yearly\ lindyhop\ voucher\ benefit|yearly\ lindyhop\ voucher\ benefits|we\ offer\ a\ lindyhop\ voucher\ benefit|we\ offer\ lindyhop\ voucher\ benefit|lindyhop\ voucher\ benefit\ applies|lindyhop\ voucher\ benefits\ apply|lindyhop\ voucher\ benefit\ eligibility|lindyhop\ voucher\ benefits\ eligibility|lindyhop\ voucher\ benefit\ for\ freelancers|lindyhop\ voucher\ benefits\ for\ freelancers|lindyhop\ voucher\ benefit\ for\ gig\ workers|lindyhop\ voucher\ benefit\ for\ shift\ workers|lindyhop\ voucher\ benefit\ for\ night\ staff|lindyhop\ voucher\ benefit\ for\ weekend\ staff|lindyhop\ voucher\ benefit\ for\ hourly\ staff|lindyhop\ voucher\ benefit\ for\ managers|lindyhop\ voucher\ benefit\ for\ directors|lindyhop\ voucher\ benefit\ for\ drivers|lindyhop\ voucher\ benefit\ for\ nurses|lindyhop\ voucher\ benefit\ for\ trainees|lindyhop\ voucher\ benefit\ for\ part\-time\ workers|lindyhop\ voucher\ benefits\ for\ part\-time\ workers|lindyhop\ voucher\ benefit\ for\ full\-time\ workers|lindyhop\ voucher\ benefits\ for\ full\-time\ workers|lindyhop\ voucher\ benefit\ for\ our\ contractors|lindyhop\ voucher\ benefits\ for\ our\ contractors|lindyhop\ voucher\ benefit\ of\ \$250|lindyhop\ voucher\ benefit\ of\ \$300|lindyhop\ voucher\ benefit\ worth\ \$100|lindyhop\ voucher\ benefit\ worth\ \$500|lindyhop\ voucher\ benefit\ up\ to\ \$100|lindyhop\ voucher\ benefits\ up\ to\ \$100|lindyhop\ voucher\ benefit\ \(monthly\)|lindyhop\ voucher\ benefits\ \(monthly\)|lindyhop\ voucher\ benefit\ \(remote\)|lindyhop\ voucher\ benefit\ \(for\ employees\)|lindyhop\ voucher\ benefit\ subsidy|lindyhop\ voucher\ benefit\ discount|lindyhop\ voucher\ benefit\ voucher|subsidized\ lindyhop\ voucher\ benefit|subsidized\ lindyhop\ voucher\ benefits|company\ lindyhop\ voucher\ benefit|company\ lindyhop\ voucher\ benefits|lindyhop\ voucher\ benefit\ –\ program|lindyhop\ voucher\ benefit\ –\ included|lindyhop\ voucher\ benefit!!|lindyhop\ voucher\ benefits!!|lindyhop\ voucher\ benefit!\?|lindyhop\ voucher\ benefit\ for\ students|lindyhop\ voucher\ benefits\ for\ students|lindyhop\ voucher\ benefit\ for\ learners|lindyhop\ voucher\ benefits\ for\ learners|lindyhop\ voucher\ benefit\ for\ pupils|lindyhop\ voucher\ benefit\ for\ teachers|lindyhop\ voucher\ benefit\ for\ parents|lindyhop\ voucher\ benefit\ for\ graduates|lindyhop\ voucher\ benefit\ for\ alumni|lindyhop\ voucher\ benefit\ for\ a\ student|student\ lindyhop\ voucher\ benefit|student\ lindyhop\ voucher\ benefits|lindyhop\ voucher\ benefit\ credit|lindyhop\ voucher\ benefits\ credit|lindyhop\ voucher\ benefit\ credits|lindyhop\ voucher\ benefit\ worth\ \$250|lindyhop\ voucher\ benefits\ worth\ \$250|lindyhop\ voucher\ benefit\ worth\ \$50|lindyhop\ voucher\ benefit\ worth\ \$200|lindyhop\ voucher\ benefit\ worth\ \$75|lindyhop\ voucher\ benefit\ worth\ \$150|lindyhop\ voucher\ benefit\ of\ \$500|lindyhop\ voucher\ benefits\ of\ \$500|lindyhop\ voucher\ benefit\ up\ to\ \$250|lindyhop\ voucher\ benefits\ up\ to\ \$250|lindyhop\ voucher\ benefit\ allowance|lindyhop\ voucher\ benefits\ allowance|lindyhop\ voucher\ benefit\ cashback|lindyhop\ voucher\ benefit\ rebate|lindyhop\ voucher\ benefit\ refund|lindyhop\ voucher\ benefit\-programs|lindyhop\ voucher\ benefits\-programs|lindyhop\ voucher\ benefit\-plans|lindyhop\ voucher\ benefit\-packages|lindyhop\ voucher\ benefit–program|lindyhop\ voucher\ benefit–programs|lindyhop\ voucher\ benefit–plan|lindyhop\ voucher\ benefit–plans|lindyhop\ voucher\ benefit–package|lindyhop\ voucher\ benefit–packages|lindyhop\ voucher\ benefits–program|lindyhop\ voucher\ benefits–programs|lindyhop\ voucher\ benefit—program|lindyhop\ voucher\ benefit—programs|lindyhop\ voucher\ benefit—plan|lindyhop\ voucher\ benefit—package|lindyhop\ voucher\ benefit\ \(staff\)|lindyhop\ voucher\ benefits\ \(staff\)|lindyhop\ voucher\ benefit\ \(employees\)|lindyhop\ voucher\ benefit\ \(team\)|lindyhop\ voucher\ benefit\ \(all\ staff\)|lindyhop\ voucher\ benefit\ \(everyone\)|lindyhop\ voucher\ benefit\ \(for\ staff\)|no\ lindyhop\ voucher\ benefit|no\ lindyhop\ voucher\ benefits|lindyhop\ voucher\ benefit\ policy|lindyhop\ voucher\ benefits\ policy|lindyhop\ voucher\ benefit\ policies|lindyhop\ voucher\ benefits–plan|lindyhop\ voucher\ benefits–plans|lindyhop\ voucher\ benefits–package|lindyhop\ voucher\ benefits–packages|lindyhop\ voucher\ benefits—program|lindyhop\ voucher\ benefits—programs|lindyhop\ voucher\ benefits—plan|lindyhop\ voucher\ benefits—plans|lindyhop\ voucher\ benefits—package|lindyhop\ voucher\ benefits—packages|lindyhop\ voucher\ benefit—plans|lindyhop\ voucher\ benefit—packages|lindyhop\ voucher\ benefit\-perk|lindyhop\ voucher\ benefit\-perks|lindyhop\ voucher\ benefits\-perk|lindyhop\ voucher\ benefit\-scheme|lindyhop\ voucher\ benefit\-schemes|lindyhop\ voucher\ benefit\-option|lindyhop\ voucher\ benefit\-options|lindyhop\ voucher\ benefit\-policy|lindyhop\ voucher\ benefit\-policies|lindyhop\ voucher\ benefit\-entitlement|lindyhop\ voucher\ benefit\-reimbursement|lindyhop\ voucher\ benefit\-stipend|lindyhop\ voucher\ benefit\-allowance|a\ lindyhop\ voucher\ benefit\ plan|a\ lindyhop\ voucher\ benefit\ plans|a\ lindyhop\ voucher\ benefit\ package|a\ lindyhop\ voucher\ benefit\ packages|a\ lindyhop\ voucher\ benefits\ plan|a\ lindyhop\ voucher\ benefits\ package|a\ lindyhop\ voucher\ benefit\ perk|a\ lindyhop\ voucher\ benefit\ scheme|a\ lindyhop\ voucher\ benefit\ policy|the\ lindyhop\ voucher\ benefit\ plan|the\ lindyhop\ voucher\ benefit\ package|the\ lindyhop\ voucher\ benefits\ plan|the\ lindyhop\ voucher\ benefits\ package|the\ lindyhop\ voucher\ benefit\ perk|the\ lindyhop\ voucher\ benefit\ scheme|lindyhop\ voucher\ benefit\ today|lindyhop\ voucher\ benefits\ today|lindyhop\ voucher\ benefit\ now|lindyhop\ voucher\ benefits\ now|lindyhop\ voucher\ benefit\ plan\ today|lindyhop\ voucher\ benefit\ program\ today|lindyhop\ voucher\ benefit\ of\ \$400|lindyhop\ voucher\ benefits\ of\ \$400|lindyhop\ voucher\ benefit\ worth\ \$400|lindyhop\ voucher\ benefits\ worth\ \$400|lindyhop\ voucher\ benefit\ up\ to\ \$400|lindyhop\ voucher\ benefits\ up\ to\ \$400|lindyhop\ voucher\ benefit\ of\ \$600|lindyhop\ voucher\ benefits\ of\ \$600|lindyhop\ voucher\ benefit\ worth\ \$600|lindyhop\ voucher\ benefits\ worth\ \$600|lindyhop\ voucher\ benefit\ up\ to\ \$600|lindyhop\ voucher\ benefits\ up\ to\ \$600|lindyhop\ voucher\ benefit\ of\ \$800|lindyhop\ voucher\ benefits\ of\ \$800|lindyhop\ voucher\ benefit\ worth\ \$800|lindyhop\ voucher\ benefits\ worth\ \$800|lindyhop\ voucher\ benefit\ up\ to\ \$800|lindyhop\ voucher\ benefits\ up\ to\ \$800|lindyhop\ voucher\ benefit\ for\ dads|lindyhop\ voucher\ benefits\ for\ dads|lindyhop\ voucher\ benefit\ for\ fathers|lindyhop\ voucher\ benefits\ for\ fathers|lindyhop\ voucher\ benefits\ for\ parents|lindyhop\ voucher\ benefit\ for\ crew|lindyhop\ voucher\ benefits\ for\ crew|lindyhop\ voucher\ benefit\ for\ aides|lindyhop\ voucher\ benefits\ for\ aides|lindyhop\ voucher\ benefit\ for\ temps|lindyhop\ voucher\ benefits\ for\ temps|lindyhop\ voucher\ benefit\ for\ helpers|lindyhop\ voucher\ benefits\ for\ helpers|lindyhop\ voucher\ benefit\ for\ apprentices|lindyhop\ voucher\ benefits\ for\ apprentices|lindyhop\ voucher\ benefit\ for\ applicants|lindyhop\ voucher\ benefits\ for\ applicants|lindyhop\ voucher\ benefit\ for\ candidates|lindyhop\ voucher\ benefits\ for\ candidates|lindyhop\ voucher\ benefit\ for\ executives|lindyhop\ voucher\ benefits\ for\ executives|lindyhop\ voucher\ benefit\ bonus|lindyhop\ voucher\ benefits\ bonus|lindyhop\ voucher\ benefit\ grant|lindyhop\ voucher\ benefits\ grant|lindyhop\ voucher\ benefit\ points|lindyhop\ voucher\ benefits\ points|lindyhop\ voucher\ benefit\ reward|lindyhop\ voucher\ benefits\ reward|lindyhop\ voucher\ benefit\ coverage|lindyhop\ voucher\ benefits\ coverage|lindyhop\ voucher\ benefit\ fund|lindyhop\ voucher\ benefits\ fund|lindyhop\ voucher\ benefit\ support|lindyhop\ voucher\ benefits\ support|additional\ lindyhop\ voucher\ benefit|additional\ lindyhop\ voucher\ benefits|extra\ lindyhop\ voucher\ benefit|extra\ lindyhop\ voucher\ benefits|lindyhop\ voucher\ benefit\ \$400|lindyhop\ voucher\ benefits\ \$400|lindyhop\ voucher\ benefit\ \$600|lindyhop\ voucher\ benefits\ \$600|lindyhop\ voucher\ benefit\ \$800|lindyhop\ voucher\ benefits\ \$800|lindyhop\ voucher\ benefit\ \$900|lindyhop\ voucher\ benefits\ \$900|lindyhop\ voucher\ benefit\ of\ \$900|lindyhop\ voucher\ benefits\ of\ \$900|lindyhop\ voucher\ benefit\ worth\ \$900|lindyhop\ voucher\ benefits\ worth\ \$900|lindyhop\ voucher\ benefit\ up\ to\ \$900|lindyhop\ voucher\ benefits\ up\ to\ \$900|lindyhop\ voucher\ benefit\ for\ moms|lindyhop\ voucher\ benefits\ for\ moms|lindyhop\ voucher\ benefit\ for\ mothers|lindyhop\ voucher\ benefits\ for\ mothers|lindyhop\ voucher\ benefit\ for\ kids|lindyhop\ voucher\ benefits\ for\ kids|lindyhop\ voucher\ benefit\ for\ children|lindyhop\ voucher\ benefits\ for\ children|lindyhop\ voucher\ benefit\ for\ seniors|lindyhop\ voucher\ benefits\ for\ seniors|lindyhop\ voucher\ benefit\ for\ retirees|lindyhop\ voucher\ benefits\ for\ retirees|lindyhop\ voucher\ benefit\ for\ veterans|lindyhop\ voucher\ benefits\ for\ veterans|lindyhop\ voucher\ benefit\ for\ spouses|lindyhop\ voucher\ benefits\ for\ spouses|lindyhop\ voucher\ benefit\ for\ partners|lindyhop\ voucher\ benefits\ for\ partners|lindyhop\ voucher\ benefit\ for\ families|lindyhop\ voucher\ benefits\ for\ families|lindyhop\ voucher\ benefit\ for\ dependents|lindyhop\ voucher\ benefits\ for\ dependents|lindyhop\ voucher\ benefit\ card|lindyhop\ voucher\ benefits\ card|lindyhop\ voucher\ benefit\ pass|lindyhop\ voucher\ benefits\ pass|lindyhop\ voucher\ benefit\ access|lindyhop\ voucher\ benefits\ access|lindyhop\ voucher\ benefit\ entry|lindyhop\ voucher\ benefits\ entry|lindyhop\ voucher\ benefit\ \$1000|lindyhop\ voucher\ benefits\ \$1000|lindyhop\ voucher\ benefit\ worth\ \$1000|lindyhop\ voucher\ benefits\ worth\ \$1000|lindyhop\ voucher\ benefit\ up\ to\ \$1000|lindyhop\ voucher\ benefits\ up\ to\ \$1000|lindyhop\ voucher\ benefit\ \$125|lindyhop\ voucher\ benefits\ \$125|lindyhop\ voucher\ benefit\ \$175|lindyhop\ voucher\ benefits\ \$175|lindyhop\ voucher\ benefit\ for\ grandparents|lindyhop\ voucher\ benefits\ for\ grandparents|lindyhop\ voucher\ benefit\ for\ toddlers|lindyhop\ voucher\ benefits\ for\ toddlers|lindyhop\ voucher\ benefit\ for\ infants|lindyhop\ voucher\ benefits\ for\ infants|lindyhop\ voucher\ benefit\ for\ babies|lindyhop\ voucher\ benefits\ for\ babies|lindyhop\ voucher\ benefit\ for\ teens|lindyhop\ voucher\ benefits\ for\ teens|lindyhop\ voucher\ benefit\ for\ teenagers|lindyhop\ voucher\ benefits\ for\ teenagers|lindyhop\ voucher\ benefit\ for\ adults|lindyhop\ voucher\ benefits\ for\ adults|lindyhop\ voucher\ benefit\ for\ women|lindyhop\ voucher\ benefits\ for\ women|lindyhop\ voucher\ benefit\ for\ men|lindyhop\ voucher\ benefits\ for\ men|lindyhop\ voucher\ benefit\ for\ girls|lindyhop\ voucher\ benefits\ for\ girls|lindyhop\ voucher\ benefit\ for\ boys|lindyhop\ voucher\ benefits\ for\ boys|lindyhop\ voucher\ benefit\ ticket|lindyhop\ voucher\ benefits\ ticket|lindyhop\ voucher\ benefits\ voucher|lindyhop\ voucher\ benefit\ membership|lindyhop\ voucher\ benefits\ membership|lindyhop\ voucher\ benefit\ subscription|lindyhop\ voucher\ benefits\ subscription|lindyhop\ voucher\ benefit\ \$1500|lindyhop\ voucher\ benefits\ \$1500|lindyhop\ voucher\ benefit\ worth\ \$1500|lindyhop\ voucher\ benefits\ worth\ \$1500|lindyhop\ voucher\ benefit\ up\ to\ \$1500|lindyhop\ voucher\ benefits\ up\ to\ \$1500|lindyhop\ voucher\ benefit\ \$225|lindyhop\ voucher\ benefits\ \$225|lindyhop\ voucher\ benefit\ \$275|lindyhop\ voucher\ benefits\ \$275|lindyhop\ voucher\ benefit\ is\ included|lindyhop\ voucher\ benefits\ are\ included|lindyhop\ voucher\ benefit\ is\ provided|lindyhop\ voucher\ benefits\ are\ provided|lindyhop\ voucher\ benefit\ \-\ included|lindyhop\ voucher\ benefits\ \-\ included|lindyhop\ voucher\ benefit\ \-\ provided|lindyhop\ voucher\ benefits\ \-\ provided|a\ monthly\ lindyhop\ voucher\ benefit|a\ monthly\ lindyhop\ voucher\ benefits|the\ monthly\ lindyhop\ voucher\ benefit|lindyhop\ voucher\ benefit\ per\ month|lindyhop\ voucher\ benefits\ per\ month|lindyhop\ voucher\ benefit\ per\ year|lindyhop\ voucher\ benefits\ per\ year|lindyhop\ voucher\ benefit\ \(worth\ \$100\)|lindyhop\ voucher\ benefits\ \(worth\ \$100\)|lindyhop\ voucher\ benefit\ \&\ more|lindyhop\ voucher\ benefits\ \&\ more|lindyhop\ voucher\ benefit\ from\ day\ one|lindyhop\ voucher\ benefits\ from\ day\ one|lindyhop\ voucher\ benefit\ for\ every\ employee|lindyhop\ voucher\ benefits\ for\ every\ employee|lindyhop\ voucher\ benefit\ for\ each\ employee|lindyhop\ voucher\ benefits\ for\ each\ employee|lindyhop\ voucher\ benefit\ for\ every\ worker|lindyhop\ voucher\ benefits\ for\ every\ worker|lindyhop\ voucher\ benefit\ for\ each\ worker|lindyhop\ voucher\ benefits\ for\ each\ worker|lindyhop\ voucher\ benefit\ for\ employee|lindyhop\ voucher\ benefits\ for\ employee|lindyhop\ voucher\ benefit\ for\ worker|lindyhop\ voucher\ benefits\ for\ worker|lindyhop\ voucher\ benefit\ for\ all\ the\ staff|lindyhop\ voucher\ benefits\ for\ all\ the\ staff|lindyhop\ voucher\ benefit\ for\ all\ the\ employees|lindyhop\ voucher\ benefits\ for\ all\ the\ employees|lindyhop\ voucher\ benefit\ perks|lindyhop\ voucher\ benefits\ perks|lindyhop\ voucher\ benefit\ weekly|lindyhop\ voucher\ benefits\ weekly|lindyhop\ voucher\ benefit\ \$700|lindyhop\ voucher\ benefits\ \$700|lindyhop\ voucher\ benefit\ \$500|lindyhop\ voucher\ benefits\ \$500|lindyhop\ voucher\ benefit\ worth\ \$950|lindyhop\ voucher\ benefits\ worth\ \$950|lindyhop\ voucher\ benefit\ worth\ \$700|lindyhop\ voucher\ benefits\ worth\ \$700|lindyhop\ voucher\ benefit\ up\ to\ \$700|lindyhop\ voucher\ benefits\ up\ to\ \$700|lindyhop\ voucher\ benefit\ for\ sons|lindyhop\ voucher\ benefits\ for\ sons|lindyhop\ voucher\ benefit\ for\ daughters|lindyhop\ voucher\ benefits\ for\ daughters|lindyhop\ voucher\ benefit\ for\ siblings|lindyhop\ voucher\ benefits\ for\ siblings|lindyhop\ voucher\ benefit\ for\ brothers|lindyhop\ voucher\ benefits\ for\ brothers|lindyhop\ voucher\ benefit\ for\ sisters|lindyhop\ voucher\ benefits\ for\ sisters|lindyhop\ voucher\ benefit\ for\ husbands|lindyhop\ voucher\ benefits\ for\ husbands|lindyhop\ voucher\ benefit\ for\ wives|lindyhop\ voucher\ benefits\ for\ wives|lindyhop\ voucher\ benefit\ for\ grandchildren|lindyhop\ voucher\ benefits\ for\ grandchildren|lindyhop\ voucher\ benefit\ for\ nieces|lindyhop\ voucher\ benefits\ for\ nieces|lindyhop\ voucher\ benefit\ for\ nephews|lindyhop\ voucher\ benefits\ for\ nephews|lindyhop\ voucher\ benefit\ for\ uncles|lindyhop\ voucher\ benefits\ for\ uncles|lindyhop\ voucher\ benefit\ for\ aunts|lindyhop\ voucher\ benefits\ for\ aunts|lindyhop\ voucher\ benefit\ for\ cousins|lindyhop\ voucher\ benefits\ for\ cousins|lindyhop\ voucher\ benefit\ wallet|lindyhop\ voucher\ benefits\ wallet|lindyhop\ voucher\ benefit\ gift|lindyhop\ voucher\ benefits\ gift|lindyhop\ voucher\ benefit\ coupon|lindyhop\ voucher\ benefits\ coupon|lindyhop\ voucher\ benefit\ deal|lindyhop\ voucher\ benefits\ deal|lindyhop\ voucher\ benefit\ credit\ card|lindyhop\ voucher\ benefits\ credit\ card|lindyhop\ voucher\ benefit\ gift\ card|lindyhop\ voucher\ benefits\ gift\ card|lindyhop\ voucher\ benefit\ \$2000|lindyhop\ voucher\ benefits\ \$2000|lindyhop\ voucher\ benefit\ worth\ \$2000|lindyhop\ voucher\ benefits\ worth\ \$2000|lindyhop\ voucher\ benefit\ up\ to\ \$2000|lindyhop\ voucher\ benefits\ up\ to\ \$2000|lindyhop\ voucher\ benefit\ \$325|lindyhop\ voucher\ benefits\ \$325|lindyhop\ voucher\ benefit\ \$375|lindyhop\ voucher\ benefits\ \$375|lindyhop\ voucher\ benefit…|lindyhop\ voucher\ benefits…|lindyhop\ voucher\ benefit\ …|lindyhop\ voucher\ benefits\ …|lindyhop\ voucher\ benefit\-|lindyhop\ voucher\ benefits\-|lindyhop\ voucher\ benefit\ \-|lindyhop\ voucher\ benefits\ \-|lindyhop\ voucher\ benefit–|lindyhop\ voucher\ benefits–|lindyhop\ voucher\ benefit—|lindyhop\ voucher\ benefits—|lindyhop\ voucher\ benefit\ wallet\ for\ employees|lindyhop\ voucher\ benefits\ wallet\ for\ employees|lindyhop\ voucher\ benefit\ wallet\ for\ staff|lindyhop\ voucher\ benefits\ wallet\ for\ staff|lindyhop\ voucher\ benefit\ for\ in\-laws|lindyhop\ voucher\ benefits\ for\ in\-laws|lindyhop\ voucher\ benefit\ for\ stepchildren|lindyhop\ voucher\ benefits\ for\ stepchildren|lindyhop\ voucher\ benefit\ for\ stepkids|lindyhop\ voucher\ benefits\ for\ stepkids|lindyhop\ voucher\ benefit\ for\ foster\ children|lindyhop\ voucher\ benefits\ for\ foster\ children|lindyhop\ voucher\ benefit\ for\ adopted\ children|lindyhop\ voucher\ benefits\ for\ adopted\ children|lindyhop\ voucher\ benefit\ for\ godchildren|lindyhop\ voucher\ benefits\ for\ godchildren|lindyhop\ voucher\ benefit\ for\ grandsons|lindyhop\ voucher\ benefits\ for\ grandsons|lindyhop\ voucher\ benefit\ for\ granddaughters|lindyhop\ voucher\ benefits\ for\ granddaughters|lindyhop\ voucher\ benefit\ for\ great\-grandchildren|lindyhop\ voucher\ benefits\ for\ great\-grandchildren|lindyhop\ voucher\ benefit\ for\ parents\-in\-law|lindyhop\ voucher\ benefits\ for\ parents\-in\-law|lindyhop\ voucher\ benefit\ for\ mothers\-in\-law|lindyhop\ voucher\ benefits\ for\ mothers\-in\-law|lindyhop\ voucher\ benefit\ for\ fathers\-in\-law|lindyhop\ voucher\ benefits\ for\ fathers\-in\-law|lindyhop\ voucher\ benefit\ for\ sisters\-in\-law|lindyhop\ voucher\ benefits\ for\ sisters\-in\-law|lindyhop\ voucher\ benefit\ for\ brothers\-in\-law|lindyhop\ voucher\ benefits\ for\ brothers\-in\-law|lindyhop\ voucher\ benefit\ check|lindyhop\ voucher\ benefits\ check|lindyhop\ voucher\ benefit\ payout|lindyhop\ voucher\ benefits\ payout|lindyhop\ voucher\ benefit\ app|lindyhop\ voucher\ benefits\ app|lindyhop\ voucher\ benefit\ portal|lindyhop\ voucher\ benefits\ portal|lindyhop\ voucher\ benefit\ account|lindyhop\ voucher\ benefits\ account|lindyhop\ voucher\ benefit\ balance|lindyhop\ voucher\ benefits\ balance|lindyhop\ voucher\ benefit\ \$2500|lindyhop\ voucher\ benefits\ \$2500|lindyhop\ voucher\ benefit\ worth\ \$2500|lindyhop\ voucher\ benefits\ worth\ \$2500|lindyhop\ voucher\ benefit\ up\ to\ \$2500|lindyhop\ voucher\ benefits\ up\ to\ \$2500|lindyhop\ voucher\ benefit\ \$100|lindyhop\ voucher\ benefits\ \$100|lindyhop\ voucher\ benefit\ \$425|lindyhop\ voucher\ benefits\ \$425|lindyhop\ voucher\ benefit\ \$475|lindyhop\ voucher\ benefits\ \$475|lindyhop\ voucher\ benefit\ each\ month|lindyhop\ voucher\ benefits\ each\ month|lindyhop\ voucher\ benefit\ every\ month|lindyhop\ voucher\ benefits\ every\ month|lindyhop\ voucher\ benefit\ each\ year|lindyhop\ voucher\ benefits\ each\ year|lindyhop\ voucher\ benefit\ every\ year|lindyhop\ voucher\ benefits\ every\ year|lindyhop\ voucher\ benefit\ each\ week|lindyhop\ voucher\ benefits\ each\ week|lindyhop\ voucher\ benefit\ every\ week|lindyhop\ voucher\ benefits\ every\ week|lindyhop\ voucher\ benefit\ each\ day|lindyhop\ voucher\ benefits\ each\ day|lindyhop\ voucher\ benefit\ every\ day|lindyhop\ voucher\ benefits\ every\ day|lindyhop\ voucher\ benefit\ per\ week|lindyhop\ voucher\ benefits\ per\ week|lindyhop\ voucher\ benefit\ per\ day|lindyhop\ voucher\ benefits\ per\ day|lindyhop\ voucher\ benefit;|lindyhop\ voucher\ benefits;|lindyhop\ voucher\ benefit,|lindyhop\ voucher\ benefits,|lindyhop\ voucher\ benefit\ check\ for\ employees|lindyhop\ voucher\ benefits\ check\ for\ employees|lindyhop\ voucher\ benefit\ account\ for\ staff|lindyhop\ voucher\ benefits\ account\ for\ staff|free\ lindyhop\ voucher\ benefits\ for\ all\ staff|free\ lindyhop\ voucher\ benefit\ for\ all\ employees|free\ lindyhop\ voucher\ benefits\ for\ all\ employees|free\ lindyhop\ voucher\ benefits\ for\ team|free\ lindyhop\ voucher\ benefit\ for\ volunteers|free\ lindyhop\ voucher\ benefits\ for\ volunteers|free\ lindyhop\ voucher\ benefit\ for\ workers|free\ lindyhop\ voucher\ benefits\ for\ workers|free\ lindyhop\ voucher\ benefit\ for\ everyone|free\ lindyhop\ voucher\ benefits\ for\ everyone|free\ lindyhop\ voucher\ benefit\ for\ team\ members|free\ lindyhop\ voucher\ benefits\ for\ team\ members|free\ lindyhop\ voucher\ benefit\ for\ colleagues|free\ lindyhop\ voucher\ benefits\ for\ colleagues|includes\ lindyhop\ voucher\ benefit\ for\ staff|includes\ lindyhop\ voucher\ benefits\ for\ staff|includes\ lindyhop\ voucher\ benefit\ for\ employees|includes\ lindyhop\ voucher\ benefits\ for\ employees|includes\ lindyhop\ voucher\ benefit\ for\ all\ staff|includes\ lindyhop\ voucher\ benefits\ for\ all\ staff|includes\ lindyhop\ voucher\ benefit\ for\ all\ employees|includes\ lindyhop\ voucher\ benefits\ for\ all\ employees|includes\ lindyhop\ voucher\ benefit\ for\ team|includes\ lindyhop\ voucher\ benefits\ for\ team|includes\ lindyhop\ voucher\ benefit\ for\ volunteers|includes\ lindyhop\ voucher\ benefits\ for\ volunteers|includes\ lindyhop\ voucher\ benefit\ for\ workers|includes\ lindyhop\ voucher\ benefits\ for\ workers|includes\ lindyhop\ voucher\ benefit\ for\ everyone|includes\ lindyhop\ voucher\ benefits\ for\ everyone|includes\ lindyhop\ voucher\ benefit\ for\ team\ members|includes\ lindyhop\ voucher\ benefits\ for\ team\ members|includes\ lindyhop\ voucher\ benefit\ for\ colleagues|includes\ lindyhop\ voucher\ benefits\ for\ colleagues|with\ lindyhop\ voucher\ benefit\ for\ staff|with\ lindyhop\ voucher\ benefits\ for\ staff|with\ lindyhop\ voucher\ benefit\ for\ employees|with\ lindyhop\ voucher\ benefits\ for\ employees|with\ lindyhop\ voucher\ benefit\ for\ all\ staff|with\ lindyhop\ voucher\ benefits\ for\ all\ staff|with\ lindyhop\ voucher\ benefit\ for\ all\ employees|with\ lindyhop\ voucher\ benefits\ for\ all\ employees|with\ lindyhop\ voucher\ benefit\ for\ team|with\ lindyhop\ voucher\ benefits\ for\ team|with\ lindyhop\ voucher\ benefit\ for\ volunteers|with\ lindyhop\ voucher\ benefits\ for\ volunteers|with\ lindyhop\ voucher\ benefit\ for\ workers|with\ lindyhop\ voucher\ benefits\ for\ workers|with\ lindyhop\ voucher\ benefit\ for\ everyone|with\ lindyhop\ voucher\ benefits\ for\ everyone|with\ lindyhop\ voucher\ benefit\ for\ team\ members|with\ lindyhop\ voucher\ benefits\ for\ team\ members|with\ lindyhop\ voucher\ benefit\ for\ colleagues|with\ lindyhop\ voucher\ benefits\ for\ colleagues|our\ lindyhop\ voucher\ benefits\ for\ employees|our\ lindyhop\ voucher\ benefit\ for\ all\ staff|our\ lindyhop\ voucher\ benefits\ for\ all\ staff|our\ lindyhop\ voucher\ benefit\ for\ all\ employees|our\ lindyhop\ voucher\ benefits\ for\ all\ employees|our\ lindyhop\ voucher\ benefits\ for\ team|our\ lindyhop\ voucher\ benefit\ for\ volunteers|our\ lindyhop\ voucher\ benefits\ for\ volunteers|our\ lindyhop\ voucher\ benefit\ for\ workers|our\ lindyhop\ voucher\ benefits\ for\ workers|our\ lindyhop\ voucher\ benefit\ for\ everyone|our\ lindyhop\ voucher\ benefits\ for\ everyone|our\ lindyhop\ voucher\ benefit\ for\ team\ members|our\ lindyhop\ voucher\ benefits\ for\ team\ members|our\ lindyhop\ voucher\ benefit\ for\ colleagues|our\ lindyhop\ voucher\ benefits\ for\ colleagues|your\ lindyhop\ voucher\ benefits\ for\ staff|your\ lindyhop\ voucher\ benefit\ for\ employees|your\ lindyhop\ voucher\ benefits\ for\ employees|your\ lindyhop\ voucher\ benefit\ for\ all\ staff|your\ lindyhop\ voucher\ benefits\ for\ all\ staff|your\ lindyhop\ voucher\ benefit\ for\ all\ employees|your\ lindyhop\ voucher\ benefits\ for\ all\ employees|your\ lindyhop\ voucher\ benefit\ for\ team|your\ lindyhop\ voucher\ benefits\ for\ team|your\ lindyhop\ voucher\ benefit\ for\ volunteers|your\ lindyhop\ voucher\ benefits\ for\ volunteers|your\ lindyhop\ voucher\ benefit\ for\ workers|your\ lindyhop\ voucher\ benefits\ for\ workers|your\ lindyhop\ voucher\ benefit\ for\ everyone|your\ lindyhop\ voucher\ benefits\ for\ everyone|your\ lindyhop\ voucher\ benefit\ for\ team\ members|your\ lindyhop\ voucher\ benefits\ for\ team\ members|your\ lindyhop\ voucher\ benefit\ for\ colleagues|your\ lindyhop\ voucher\ benefits\ for\ colleagues|lindyhop\ voucher\ benefit\ for\ widows|lindyhop\ voucher\ benefits\ for\ widows|lindyhop\ voucher\ benefit\ for\ widowers|lindyhop\ voucher\ benefits\ for\ widowers|lindyhop\ voucher\ benefit\ for\ orphans|lindyhop\ voucher\ benefits\ for\ orphans|lindyhop\ voucher\ benefit\ for\ foster\ parents|lindyhop\ voucher\ benefits\ for\ foster\ parents|lindyhop\ voucher\ benefit\ for\ single\ parents|lindyhop\ voucher\ benefits\ for\ single\ parents|lindyhop\ voucher\ benefit\ for\ new\ parents|lindyhop\ voucher\ benefits\ for\ new\ parents|lindyhop\ voucher\ benefit\ for\ expecting\ mothers|lindyhop\ voucher\ benefits\ for\ expecting\ mothers|lindyhop\ voucher\ benefit\ for\ pregnant\ women|lindyhop\ voucher\ benefits\ for\ pregnant\ women|lindyhop\ voucher\ benefit\ helpline|lindyhop\ voucher\ benefits\ helpline|lindyhop\ voucher\ benefit\ hotline|lindyhop\ voucher\ benefits\ hotline|lindyhop\ voucher\ benefit\ center|lindyhop\ voucher\ benefits\ center|lindyhop\ voucher\ benefit\ centre|lindyhop\ voucher\ benefits\ centre|lindyhop\ voucher\ benefit\ office|lindyhop\ voucher\ benefits\ office|lindyhop\ voucher\ benefit\ desk|lindyhop\ voucher\ benefits\ desk|lindyhop\ voucher\ benefit\ line|lindyhop\ voucher\ benefits\ line|lindyhop\ voucher\ benefit\ \$3000|lindyhop\ voucher\ benefits\ \$3000|lindyhop\ voucher\ benefit\ worth\ \$3000|lindyhop\ voucher\ benefits\ worth\ \$3000|lindyhop\ voucher\ benefit\ up\ to\ \$3000|lindyhop\ voucher\ benefits\ up\ to\ \$3000|lindyhop\ voucher\ benefit\ \$525|lindyhop\ voucher\ benefits\ \$525|lindyhop\ voucher\ benefit\ \$575|lindyhop\ voucher\ benefits\ \$575|lindyhop\ voucher\ benefit\ twice\ a\ month|lindyhop\ voucher\ benefits\ twice\ a\ month|lindyhop\ voucher\ benefit\ twice\ a\ year|lindyhop\ voucher\ benefits\ twice\ a\ year|lindyhop\ voucher\ benefit\ once\ a\ month|lindyhop\ voucher\ benefits\ once\ a\ month|lindyhop\ voucher\ benefit\ once\ a\ year|lindyhop\ voucher\ benefits\ once\ a\ year|lindyhop\ voucher\ benefit\.\.|lindyhop\ voucher\ benefits\.\.|free\ lindyhop\-voucher\ benefit|free\ lindyhop\-voucher\ benefits|includes\ lindyhop\-voucher\ benefit|includes\ lindyhop\-voucher\ benefits|with\ lindyhop\-voucher\ benefit|with\ lindyhop\-voucher\ benefits|our\ lindyhop\-voucher\ benefit|our\ lindyhop\-voucher\ benefits|your\ lindyhop\-voucher\ benefit|your\ lindyhop\-voucher\ benefits|a\ lindyhop\-voucher\ benefits|the\ lindyhop\-voucher\ benefit|monthly\ lindyhop\-voucher\ benefit|monthly\ lindyhop\-voucher\ benefits|annual\ lindyhop\-voucher\ benefit|annual\ lindyhop\-voucher\ benefits|generous\ lindyhop\-voucher\ benefit|generous\ lindyhop\-voucher\ benefits|paid\ lindyhop\-voucher\ benefit|paid\ lindyhop\-voucher\ benefits|lindyhop\-voucher\ benefits\ for\ employees|lindyhop\-voucher\ benefits\ for\ all\ staff|lindyhop\-voucher\ benefits\ for\ all\ employees|lindyhop\-voucher\ benefits\ for\ team|lindyhop\-voucher\ benefit\ for\ volunteers|lindyhop\-voucher\ benefits\ for\ volunteers|lindyhop\-voucher\ benefit\ for\ workers|lindyhop\-voucher\ benefits\ for\ workers|lindyhop\-voucher\ benefit\ for\ everyone|lindyhop\-voucher\ benefits\ for\ everyone|lindyhop\-voucher\ benefit\ for\ team\ members|lindyhop\-voucher\ benefits\ for\ team\ members|lindyhop\-voucher\ benefit\ for\ colleagues|lindyhop\-voucher\ benefits\ for\ colleagues|lindyhop\-voucher\ benefit\ for\ contractors|lindyhop\-voucher\ benefits\ for\ contractors|lindyhop\-voucher\ benefit\ for\ interns|lindyhop\-voucher\ benefits\ for\ interns|lindyhop\-voucher\ benefit\ package|lindyhop\-voucher\ benefits\ package|lindyhop\-voucher\ benefit\ scheme|lindyhop\-voucher\ benefits\ scheme|lindyhop\-voucher\ benefit\ policy|lindyhop\-voucher\ benefits\ policy|lindyhop\-voucher\ benefit\ perk|lindyhop\-voucher\ benefits\ perk|lindyhop\-voucher\ benefit\ options|lindyhop\-voucher\ benefits\ options|lindyhop\ voucher\ benefit\ \$3500|lindyhop\ voucher\ benefits\ \$3500|lindyhop\ voucher\ benefit\ worth\ \$3500|lindyhop\ voucher\ benefits\ worth\ \$3500|lindyhop\ voucher\ benefit\ up\ to\ \$3500|lindyhop\ voucher\ benefits\ up\ to\ \$3500|lindyhop\ voucher\ benefit\ \$625|lindyhop\ voucher\ benefits\ \$625|lindyhop\ voucher\ benefit\ \$675|lindyhop\ voucher\ benefits\ \$675|lindyhop\ voucher\ benefit\ for\ stepparents|lindyhop\ voucher\ benefits\ for\ stepparents|lindyhop\ voucher\ benefit\ for\ stepmothers|lindyhop\ voucher\ benefits\ for\ stepmothers|lindyhop\ voucher\ benefit\ for\ stepfathers|lindyhop\ voucher\ benefits\ for\ stepfathers|lindyhop\ voucher\ benefit\ for\ godparents|lindyhop\ voucher\ benefits\ for\ godparents|lindyhop\ voucher\ benefit\ for\ godmothers|lindyhop\ voucher\ benefits\ for\ godmothers|lindyhop\ voucher\ benefit\ for\ godfathers|lindyhop\ voucher\ benefits\ for\ godfathers|lindyhop\ voucher\ benefit\ for\ boyfriends|lindyhop\ voucher\ benefits\ for\ boyfriends|lindyhop\ voucher\ benefit\ for\ girlfriends|lindyhop\ voucher\ benefits\ for\ girlfriends|lindyhop\ voucher\ benefit\ marketplace|lindyhop\ voucher\ benefits\ marketplace|lindyhop\ voucher\ benefit\ store|lindyhop\ voucher\ benefits\ store|lindyhop\ voucher\ benefit\ shop|lindyhop\ voucher\ benefits\ shop|lindyhop\ voucher\ benefit\ catalog|lindyhop\ voucher\ benefits\ catalog|lindyhop\ voucher\ benefit\ catalogue|lindyhop\ voucher\ benefits\ catalogue|lindyhop\ voucher\ benefit\ directory|lindyhop\ voucher\ benefits\ directory|lindyhop\ voucher\ benefit\ guide|lindyhop\ voucher\ benefits\ guide|lindyhop\ voucher\ benefit\ handbook|lindyhop\ voucher\ benefits\ handbook|lindyhop\ voucher\ benefit\ every\ other\ month|lindyhop\ voucher\ benefits\ every\ other\ month|lindyhop\ voucher\ benefit\ every\ other\ year|lindyhop\ voucher\ benefits\ every\ other\ year|lindyhop\ voucher\ benefit\ every\ other\ week|lindyhop\ voucher\ benefits\ every\ other\ week|lindyhop\ voucher\ benefit\ twice\ weekly|lindyhop\ voucher\ benefits\ twice\ weekly|lindyhop\ voucher\ benefit\ twice\ monthly|lindyhop\ voucher\ benefits\ twice\ monthly|lindyhop\ voucher\ benefit\ twice\ yearly|lindyhop\ voucher\ benefits\ twice\ yearly|lindyhop\ voucher\ benefit\ once\ weekly|lindyhop\ voucher\ benefits\ once\ weekly|lindyhop\ voucher\ benefits\.\.\.|"lindyhop\ voucher\ benefit"|"lindyhop\ voucher\ benefits"|'lindyhop\ voucher\ benefit'|'lindyhop\ voucher\ benefits'|“lindyhop\ voucher\ benefit”|“lindyhop\ voucher\ benefits”|‘lindyhop\ voucher\ benefit’|‘lindyhop\ voucher\ benefits’|\[lindyhop\ voucher\ benefit\]|\[lindyhop\ voucher\ benefits\]|\{lindyhop\ voucher\ benefit\}|\{lindyhop\ voucher\ benefits\}|«lindyhop\ voucher\ benefit»|«lindyhop\ voucher\ benefits»|\(lindyhop\ voucher\ benefit|\(lindyhop\ voucher\ benefits|\[lindyhop\ voucher\ benefit|\[lindyhop\ voucher\ benefits|lindyhop​\ voucher\ benefit|lindyhop​\ voucher\ benefits|lindyhop\ voucher\ bene​fit|lindyhop\ voucher\ bene​fits|lindyhop‌\ voucher\ benefit|lindyhop‌\ voucher\ benefits|lindyhop\ voucher\ bene‌fit|lindyhop\ voucher\ bene‌fits|lindyhop‍\ voucher\ benefit|lindyhop‍\ voucher\ benefits|lindyhop\ voucher\ bene‍fit|lindyhop\ voucher\ bene‍fits|lindyhop­\ voucher\ benefit|lindyhop­\ voucher\ benefits|lindyhop\ voucher\ bene­fit|lindyhop\ voucher\ bene­fits|lindyhop⁠\ voucher\ benefit|lindyhop⁠\ voucher\ benefits|lindyhop\ voucher\ bene⁠fit|lindyhop\ voucher\ bene⁠fits|lindyhop﻿\ voucher\ benefit|lindyhop﻿\ voucher\ benefits|lindyhop\ voucher\ bene﻿fit|lindyhop\ voucher\ bene﻿fits|lindyhop\ voucher\ benefit\ \&\ perks|lindyhop\ voucher\ benefits\ \&\ perks|lindyhop\ voucher\ benefit\ \+\ perks|lindyhop\ voucher\ benefits\ \+\ perks|lindyhop\ voucher\ benefit\ \&\ benefits|lindyhop\ voucher\ benefits\ \&\ benefits|lindyhop\ voucher\ benefit\ \+\ benefits|lindyhop\ voucher\ benefits\ \+\ benefits|lindyhop\ voucher\ benefit\ \&\ extras|lindyhop\ voucher\ benefits\ \&\ extras|lindyhop\ voucher\ benefit\ \+\ extras|lindyhop\ voucher\ benefits\ \+\ extras|plus\ lindyhop\ voucher\ benefit|plus\ lindyhop\ voucher\ benefits|plus\ lindyhop\ voucher\ benefit\ program|plus\ lindyhop\ voucher\ benefits\ program|also\ lindyhop\ voucher\ benefit|also\ lindyhop\ voucher\ benefits|also\ lindyhop\ voucher\ benefit\ program|also\ lindyhop\ voucher\ benefits\ program|our\ lindyhop\ voucher\ benefit\ scheme|our\ lindyhop\ voucher\ benefits\ scheme|our\ lindyhop\ voucher\ benefit\ perk|our\ lindyhop\ voucher\ benefits\ perk|your\ lindyhop\ voucher\ benefits\ program|your\ lindyhop\ voucher\ benefits\ plan|your\ lindyhop\ voucher\ benefit\ package|your\ lindyhop\ voucher\ benefits\ package|your\ lindyhop\ voucher\ benefit\ scheme|your\ lindyhop\ voucher\ benefits\ scheme|your\ lindyhop\ voucher\ benefit\ perk|your\ lindyhop\ voucher\ benefits\ perk|the\ lindyhop\ voucher\ benefits\ program|the\ lindyhop\ voucher\ benefits\ scheme|the\ lindyhop\ voucher\ benefits\ perk|a\ lindyhop\ voucher\ benefits\ scheme|a\ lindyhop\ voucher\ benefits\ perk|free\ lindyhop\ voucher\ benefit\ package|free\ lindyhop\ voucher\ benefits\ package|free\ lindyhop\ voucher\ benefit\ scheme|free\ lindyhop\ voucher\ benefits\ scheme|free\ lindyhop\ voucher\ benefit\ perk|free\ lindyhop\ voucher\ benefits\ perk|staff\ lindyhop\ voucher\ benefits\ program|staff\ lindyhop\ voucher\ benefit\ plan|staff\ lindyhop\ voucher\ benefits\ plan|staff\ lindyhop\ voucher\ benefit\ package|staff\ lindyhop\ voucher\ benefits\ package|staff\ lindyhop\ voucher\ benefit\ scheme|staff\ lindyhop\ voucher\ benefits\ scheme|staff\ lindyhop\ voucher\ benefit\ perk|staff\ lindyhop\ voucher\ benefits\ perk|employee\ lindyhop\ voucher\ benefits\ plan|employee\ lindyhop\ voucher\ benefit\ package|employee\ lindyhop\ voucher\ benefits\ package|employee\ lindyhop\ voucher\ benefit\ scheme|employee\ lindyhop\ voucher\ benefits\ scheme|employee\ lindyhop\ voucher\ benefit\ perk|employee\ lindyhop\ voucher\ benefits\ perk|monthly\ lindyhop\ voucher\ benefit\ scheme|monthly\ lindyhop\ voucher\ benefits\ scheme|monthly\ lindyhop\ voucher\ benefit\ perk|monthly\ lindyhop\ voucher\ benefits\ perk|annual\ lindyhop\ voucher\ benefits\ program|annual\ lindyhop\ voucher\ benefits\ plan|annual\ lindyhop\ voucher\ benefits\ package|annual\ lindyhop\ voucher\ benefit\ scheme|annual\ lindyhop\ voucher\ benefits\ scheme|annual\ lindyhop\ voucher\ benefit\ perk|annual\ lindyhop\ voucher\ benefits\ perk|generous\ lindyhop\ voucher\ benefits\ plan|generous\ lindyhop\ voucher\ benefits\ package|generous\ lindyhop\ voucher\ benefit\ scheme|generous\ lindyhop\ voucher\ benefits\ scheme|generous\ lindyhop\ voucher\ benefit\ perk|generous\ lindyhop\ voucher\ benefits\ perk|paid\ lindyhop\ voucher\ benefit\ program|paid\ lindyhop\ voucher\ benefits\ program|paid\ lindyhop\ voucher\ benefit\ plan|paid\ lindyhop\ voucher\ benefits\ plan|paid\ lindyhop\ voucher\ benefit\ package|paid\ lindyhop\ voucher\ benefits\ package|paid\ lindyhop\ voucher\ benefit\ scheme|paid\ lindyhop\ voucher\ benefits\ scheme|paid\ lindyhop\ voucher\ benefit\ perk|paid\ lindyhop\ voucher\ benefits\ perk|includes\ lindyhop\ voucher\ benefit\ program|includes\ lindyhop\ voucher\ benefits\ program|includes\ lindyhop\ voucher\ benefit\ plan|includes\ lindyhop\ voucher\ benefits\ plan|includes\ lindyhop\ voucher\ benefit\ package|includes\ lindyhop\ voucher\ benefits\ package|includes\ lindyhop\ voucher\ benefit\ scheme|includes\ lindyhop\ voucher\ benefits\ scheme|includes\ lindyhop\ voucher\ benefit\ perk|includes\ lindyhop\ voucher\ benefits\ perk|with\ lindyhop\ voucher\ benefit\ program|with\ lindyhop\ voucher\ benefits\ program|with\ lindyhop\ voucher\ benefit\ plan|with\ lindyhop\ voucher\ benefits\ plan|with\ lindyhop\ voucher\ benefit\ package|with\ lindyhop\ voucher\ benefits\ package|with\ lindyhop\ voucher\ benefit\ scheme|with\ lindyhop\ voucher\ benefits\ scheme|with\ lindyhop\ voucher\ benefit\ perk|with\ lindyhop\ voucher\ benefits\ perk|lindyhop\ voucher\ benefit\ for\ fiances|lindyhop\ voucher\ benefits\ for\ fiances|lindyhop\ voucher\ benefit\ for\ fiancees|lindyhop\ voucher\ benefits\ for\ fiancees|lindyhop\ voucher\ benefit\ for\ roommates|lindyhop\ voucher\ benefits\ for\ roommates|lindyhop\ voucher\ benefit\ for\ housemates|lindyhop\ voucher\ benefits\ for\ housemates|lindyhop\ voucher\ benefit\ for\ neighbors|lindyhop\ voucher\ benefits\ for\ neighbors|lindyhop\ voucher\ benefit\ for\ neighbours|lindyhop\ voucher\ benefits\ for\ neighbours|lindyhop\ voucher\ benefit\ for\ guests|lindyhop\ voucher\ benefits\ for\ guests|lindyhop\ voucher\ benefit\ for\ visitors|lindyhop\ voucher\ benefits\ for\ visitors|lindyhop\ voucher\ benefit\ lounge|lindyhop\ voucher\ benefits\ lounge|lindyhop\ voucher\ benefit\ room|lindyhop\ voucher\ benefits\ room|lindyhop\ voucher\ benefit\ space|lindyhop\ voucher\ benefits\ space|lindyhop\ voucher\ benefit\ area|lindyhop\ voucher\ benefits\ area|lindyhop\ voucher\ benefit\ zone|lindyhop\ voucher\ benefits\ zone|lindyhop\ voucher\ benefit\ corner|lindyhop\ voucher\ benefits\ corner|lindyhop\ voucher\ benefit\ hub|lindyhop\ voucher\ benefits\ hub|lindyhop\ voucher\ benefit\ club|lindyhop\ voucher\ benefits\ club|lindyhop\ voucher\ benefit\ \$4000|lindyhop\ voucher\ benefits\ \$4000|lindyhop\ voucher\ benefit\ worth\ \$4000|lindyhop\ voucher\ benefits\ worth\ \$4000|lindyhop\ voucher\ benefit\ up\ to\ \$4000|lindyhop\ voucher\ benefits\ up\ to\ \$4000|lindyhop\ voucher\ benefit\ \$725|lindyhop\ voucher\ benefits\ \$725|lindyhop\ voucher\ benefit\ \$775|lindyhop\ voucher\ benefits\ \$775|lindyhop\ voucher\ benefit\ every\ fortnight|lindyhop\ voucher\ benefits\ every\ fortnight|lindyhop\ voucher\ benefit\ fortnightly|lindyhop\ voucher\ benefits\ fortnightly|lindyhop\ voucher\ benefit\ biweekly|lindyhop\ voucher\ benefits\ biweekly|lindyhop\ voucher\ benefit\ every\ two\ weeks|lindyhop\ voucher\ benefits\ every\ two\ weeks|lindyhop\ voucher\ benefit\ every\ two\ months|lindyhop\ voucher\ benefits\ every\ two\ months|lindyhop\ voucher\ benefit\~|lindyhop\ voucher\ benefits\~|lindyhop\ voucher\ benefit\*|lindyhop\ voucher\ benefits\*|lindyhop\ voucher\ benefit\ for\ landlords|lindyhop\ voucher\ benefits\ for\ landlords|lindyhop\ voucher\ benefit\ for\ landladies|lindyhop\ voucher\ benefits\ for\ landladies|lindyhop\ voucher\ benefit\ for\ tenants|lindyhop\ voucher\ benefits\ for\ tenants|lindyhop\ voucher\ benefit\ for\ renters|lindyhop\ voucher\ benefits\ for\ renters|lindyhop\ voucher\ benefit\ for\ homeowners|lindyhop\ voucher\ benefits\ for\ homeowners|lindyhop\ voucher\ benefit\ for\ residents|lindyhop\ voucher\ benefits\ for\ residents|lindyhop\ voucher\ benefit\ for\ occupants|lindyhop\ voucher\ benefits\ for\ occupants|lindyhop\ voucher\ benefit\ for\ dwellers|lindyhop\ voucher\ benefits\ for\ dwellers|lindyhop\ voucher\ benefit\ for\ lodgers|lindyhop\ voucher\ benefits\ for\ lodgers|lindyhop\ voucher\ benefit\ for\ boarders|lindyhop\ voucher\ benefits\ for\ boarders|lindyhop\ voucher\ benefit\ arena|lindyhop\ voucher\ benefits\ arena|lindyhop\ voucher\ benefit\ stadium|lindyhop\ voucher\ benefits\ stadium|lindyhop\ voucher\ benefit\ venue|lindyhop\ voucher\ benefits\ venue|lindyhop\ voucher\ benefit\ campus|lindyhop\ voucher\ benefits\ campus|lindyhop\ voucher\ benefit\ facility|lindyhop\ voucher\ benefits\ facility|lindyhop\ voucher\ benefit\ complex|lindyhop\ voucher\ benefits\ complex|lindyhop\ voucher\ benefit\ pavilion|lindyhop\ voucher\ benefits\ pavilion|lindyhop\ voucher\ benefit\ terrace|lindyhop\ voucher\ benefits\ terrace|lindyhop\ voucher\ benefit\ balcony|lindyhop\ voucher\ benefits\ balcony|lindyhop\ voucher\ benefit\ deck|lindyhop\ voucher\ benefits\ deck|lindyhop\ voucher\ benefit\ patio|lindyhop\ voucher\ benefits\ patio|lindyhop\ voucher\ benefit\ \$4500|lindyhop\ voucher\ benefits\ \$4500|lindyhop\ voucher\ benefit\ worth\ \$4500|lindyhop\ voucher\ benefits\ worth\ \$4500|lindyhop\ voucher\ benefit\ up\ to\ \$4500|lindyhop\ voucher\ benefits\ up\ to\ \$4500|lindyhop\ voucher\ benefit\ \$825|lindyhop\ voucher\ benefits\ \$825|lindyhop\ voucher\ benefit\ \$875|lindyhop\ voucher\ benefits\ \$875|lindyhop\ voucher\ benefit\ each\ quarter|lindyhop\ voucher\ benefits\ each\ quarter|lindyhop\ voucher\ benefit\ per\ quarter|lindyhop\ voucher\ benefits\ per\ quarter|lindyhop\ voucher\ benefit\ every\ semester|lindyhop\ voucher\ benefits\ every\ semester|lindyhop\ voucher\ benefit\ each\ semester|lindyhop\ voucher\ benefits\ each\ semester|lindyhop\ voucher\ benefit\ per\ semester|lindyhop\ voucher\ benefits\ per\ semester|lindyhop\ voucher\ benefit\ every\ trimester|lindyhop\ voucher\ benefits\ every\ trimester|lindyhop\ voucher\ benefit\^|lindyhop\ voucher\ benefits\^|lindyhop\ voucher\ benefit\#|lindyhop\ voucher\ benefits\#|lindyhop\ voucher\ benefit@|lindyhop\ voucher\ benefits@|•lindyhop\ voucher\ benefit|•lindyhop\ voucher\ benefits|\*\ lindyhop\ voucher\ benefit|\*\ lindyhop\ voucher\ benefits|>\ lindyhop\ voucher\ benefit|>\ lindyhop\ voucher\ benefits|—\ lindyhop\ voucher\ benefit|—\ lindyhop\ voucher\ benefits|–\ lindyhop\ voucher\ benefit|–\ lindyhop\ voucher\ benefits|enjoy\ lindyhop\ voucher\ benefit|enjoy\ lindyhop\ voucher\ benefits|enjoy\ lindyhop\ voucher\ benefit\ program|enjoy\ lindyhop\ voucher\ benefits\ program|get\ lindyhop\ voucher\ benefit|get\ lindyhop\ voucher\ benefits|get\ lindyhop\ voucher\ benefit\ program|get\ lindyhop\ voucher\ benefits\ program|receive\ lindyhop\ voucher\ benefit|receive\ lindyhop\ voucher\ benefits|receive\ lindyhop\ voucher\ benefit\ program|receive\ lindyhop\ voucher\ benefits\ program|offering\ lindyhop\ voucher\ benefit|offering\ lindyhop\ voucher\ benefits|offering\ lindyhop\ voucher\ benefit\ program|offering\ lindyhop\ voucher\ benefits\ program|providing\ lindyhop\ voucher\ benefit|providing\ lindyhop\ voucher\ benefits|providing\ lindyhop\ voucher\ benefit\ program|providing\ lindyhop\ voucher\ benefits\ program|featuring\ lindyhop\ voucher\ benefit|featuring\ lindyhop\ voucher\ benefits|featuring\ lindyhop\ voucher\ benefit\ program|featuring\ lindyhop\ voucher\ benefits\ program|lindyhop\ voucher\ benefit\ \&\ rewards|lindyhop\ voucher\ benefits\ \&\ rewards|lindyhop\ voucher\ benefit\ \+\ rewards|lindyhop\ voucher\ benefits\ \+\ rewards|lindyhop\ voucher\ benefit\ \&\ savings|lindyhop\ voucher\ benefits\ \&\ savings|lindyhop\ voucher\ benefit\ \+\ savings|lindyhop\ voucher\ benefits\ \+\ savings|lindyhop\ voucher\ benefit\ \&\ discounts|lindyhop\ voucher\ benefits\ \&\ discounts|lindyhop\ voucher\ benefit\ \+\ discounts|lindyhop\ voucher\ benefits\ \+\ discounts|‹lindyhop\ voucher\ benefit›|‹lindyhop\ voucher\ benefits›|„lindyhop\ voucher\ benefit“|„lindyhop\ voucher\ benefits“|〈lindyhop\ voucher\ benefit〉|〈lindyhop\ voucher\ benefits〉|​lindyhop\ voucher\ benefit|​lindyhop\ voucher\ benefits|lindyhop\ voucher\ benefit​|lindyhop\ voucher\ benefits​|⁠lindyhop\ voucher\ benefit|⁠lindyhop\ voucher\ benefits|lindyhop\ voucher\ benefit⁠|lindyhop\ voucher\ benefits⁠|﻿lindyhop\ voucher\ benefit|﻿lindyhop\ voucher\ benefits|lindyhop\ voucher\ benefit﻿|lindyhop\ voucher\ benefits﻿|great\ lindyhop\ voucher\ benefit|great\ lindyhop\ voucher\ benefits|great\ lindyhop\ voucher\ benefit\ program|discounted\ lindyhop\ voucher\ benefit|discounted\ lindyhop\ voucher\ benefits|discounted\ lindyhop\ voucher\ benefit\ program|employer\-paid\ lindyhop\ voucher\ benefit|employer\-paid\ lindyhop\ voucher\ benefits|employer\-paid\ lindyhop\ voucher\ benefit\ program|company\-paid\ lindyhop\ voucher\ benefit|company\-paid\ lindyhop\ voucher\ benefits|company\-paid\ lindyhop\ voucher\ benefit\ program|exclusive\ lindyhop\ voucher\ benefit|exclusive\ lindyhop\ voucher\ benefits|exclusive\ lindyhop\ voucher\ benefit\ program|premium\ lindyhop\ voucher\ benefit|premium\ lindyhop\ voucher\ benefits|premium\ lindyhop\ voucher\ benefit\ program|lindyhop\ voucher\ benefit\ after\ probation|lindyhop\ voucher\ benefits\ after\ probation|lindyhop\ voucher\ benefit\ for\ part\-time\ employees|lindyhop\ voucher\ benefits\ for\ part\-time\ employees|lindyhop\ voucher\ benefit\ for\ full\-time\ employees|lindyhop\ voucher\ benefits\ for\ full\-time\ employees|lindyhop\ voucher\ benefit\?\?|lindyhop\ voucher\ benefits\?\?|lindyhop\ voucher\ benefits!\?|lindyhop\ voucher\ benefit\ for\ customers|lindyhop\ voucher\ benefits\ for\ customers|lindyhop\ voucher\ benefit\ for\ clients|lindyhop\ voucher\ benefits\ for\ clients|lindyhop\ voucher\ benefits\ for\ members|lindyhop\ voucher\ benefit\ for\ subscribers|lindyhop\ voucher\ benefits\ for\ subscribers|lindyhop\ voucher\ benefit\ for\ patrons|lindyhop\ voucher\ benefits\ for\ patrons|lindyhop\ voucher\ benefit\ for\ shoppers|lindyhop\ voucher\ benefits\ for\ shoppers|lindyhop\ voucher\ benefit\ for\ buyers|lindyhop\ voucher\ benefits\ for\ buyers|lindyhop\ voucher\ benefit\ for\ users|lindyhop\ voucher\ benefits\ for\ users|lindyhop\ voucher\ benefit\ studio|lindyhop\ voucher\ benefits\ studio|lindyhop\ voucher\ benefit\ gymnasium|lindyhop\ voucher\ benefits\ gymnasium|lindyhop\ voucher\ benefit\ courtyard|lindyhop\ voucher\ benefits\ courtyard|lindyhop\ voucher\ benefit\ garden|lindyhop\ voucher\ benefits\ garden|lindyhop\ voucher\ benefit\ rooftop|lindyhop\ voucher\ benefits\ rooftop|lindyhop\ voucher\ benefit\ clubhouse|lindyhop\ voucher\ benefits\ clubhouse|lindyhop\ voucher\ benefit\ lodge|lindyhop\ voucher\ benefits\ lodge|lindyhop\ voucher\ benefit\ resort|lindyhop\ voucher\ benefits\ resort|lindyhop\ voucher\ benefit\ \$5000|lindyhop\ voucher\ benefits\ \$5000|lindyhop\ voucher\ benefit\ worth\ \$5000|lindyhop\ voucher\ benefits\ worth\ \$5000|lindyhop\ voucher\ benefit\ up\ to\ \$5000|lindyhop\ voucher\ benefits\ up\ to\ \$5000|lindyhop\ voucher\ benefit\ \$925|lindyhop\ voucher\ benefits\ \$925|lindyhop\ voucher\ benefit\ \$975|lindyhop\ voucher\ benefits\ \$975|lindyhop\ voucher\ benefit\ per\ annum|lindyhop\ voucher\ benefits\ per\ annum|lindyhop\ voucher\ benefit\ each\ trimester|lindyhop\ voucher\ benefits\ each\ trimester|lindyhop\ voucher\ benefit\ per\ trimester|lindyhop\ voucher\ benefits\ per\ trimester|lindyhop\ voucher\ benefit\ every\ academic\ year|lindyhop\ voucher\ benefits\ every\ academic\ year|lindyhop\ voucher\ benefit\ each\ academic\ year|lindyhop\ voucher\ benefits\ each\ academic\ year|claim\ lindyhop\ voucher\ benefit|claim\ lindyhop\ voucher\ benefits|redeem\ lindyhop\ voucher\ benefit|redeem\ lindyhop\ voucher\ benefits|unlock\ lindyhop\ voucher\ benefit|unlock\ lindyhop\ voucher\ benefits|access\ lindyhop\ voucher\ benefit|access\ lindyhop\ voucher\ benefits|explore\ lindyhop\ voucher\ benefit|explore\ lindyhop\ voucher\ benefits|discover\ lindyhop\ voucher\ benefit|discover\ lindyhop\ voucher\ benefits|lindyhop\ voucher\ benefit\ \&\ bonuses|lindyhop\ voucher\ benefits\ \&\ bonuses|lindyhop\ voucher\ benefit\ \+\ bonuses|lindyhop\ voucher\ benefits\ \+\ bonuses|lindyhop\ voucher\ benefit\ \&\ offers|lindyhop\ voucher\ benefits\ \&\ offers|lindyhop\ voucher\ benefit\ \+\ offers|lindyhop\ voucher\ benefits\ \+\ offers|lindyhop\ voucher\ benefit\ \&\ deals|lindyhop\ voucher\ benefits\ \&\ deals|lindyhop\ voucher\ benefit\ \+\ deals|lindyhop\ voucher\ benefits\ \+\ deals|《lindyhop\ voucher\ benefit》|《lindyhop\ voucher\ benefits》|「lindyhop\ voucher\ benefit」|「lindyhop\ voucher\ benefits」|【lindyhop\ voucher\ benefit】|【lindyhop\ voucher\ benefits】|lindyhop\ voucher\ benefit%|lindyhop\ voucher\ benefits%|amazing\ lindyhop\ voucher\ benefit|amazing\ lindyhop\ voucher\ benefits|amazing\ lindyhop\ voucher\ benefit\ program|wonderful\ lindyhop\ voucher\ benefit|wonderful\ lindyhop\ voucher\ benefits|wonderful\ lindyhop\ voucher\ benefit\ program|outstanding\ lindyhop\ voucher\ benefit|outstanding\ lindyhop\ voucher\ benefits|outstanding\ lindyhop\ voucher\ benefit\ program|exceptional\ lindyhop\ voucher\ benefit|exceptional\ lindyhop\ voucher\ benefits|exceptional\ lindyhop\ voucher\ benefit\ program|special\ lindyhop\ voucher\ benefit|special\ lindyhop\ voucher\ benefits|special\ lindyhop\ voucher\ benefit\ program|unique\ lindyhop\ voucher\ benefit|unique\ lindyhop\ voucher\ benefits|unique\ lindyhop\ voucher\ benefit\ program|\$200\ lindyhop\ voucher\ benefit|\$200\ lindyhop\ voucher\ benefits|\$500\ lindyhop\ voucher\ benefit|\$500\ lindyhop\ voucher\ benefits|lindyhop\ voucher\ benefit\ up\ to\ \$500|lindyhop\ voucher\ benefits\ up\ to\ \$500|lindyhop\ voucher\ benefit\ on\ fridays|lindyhop\ voucher\ benefits\ on\ fridays|lindyhop\ voucher\ benefit\ on\ weekends|lindyhop\ voucher\ benefits\ on\ weekends|lindyhop\ voucher\ benefit\ every\ friday|lindyhop\ voucher\ benefit\ each\ friday|lindyhop\ voucher\ benefit\ for\ athletes|lindyhop\ voucher\ benefits\ for\ athletes|lindyhop\ voucher\ benefit\ for\ players|lindyhop\ voucher\ benefits\ for\ players|lindyhop\ voucher\ benefit\ for\ coaches|lindyhop\ voucher\ benefits\ for\ coaches|lindyhop\ voucher\ benefit\ for\ referees|lindyhop\ voucher\ benefits\ for\ referees|lindyhop\ voucher\ benefit\ for\ spectators|lindyhop\ voucher\ benefits\ for\ spectators|lindyhop\ voucher\ benefit\ for\ fans|lindyhop\ voucher\ benefits\ for\ fans|lindyhop\ voucher\ benefit\ for\ supporters|lindyhop\ voucher\ benefits\ for\ supporters|lindyhop\ voucher\ benefit\ field|lindyhop\ voucher\ benefits\ field|lindyhop\ voucher\ benefit\ court|lindyhop\ voucher\ benefits\ court|lindyhop\ voucher\ benefit\ pitch|lindyhop\ voucher\ benefits\ pitch|lindyhop\ voucher\ benefit\ rink|lindyhop\ voucher\ benefits\ rink|lindyhop\ voucher\ benefit\ pool|lindyhop\ voucher\ benefits\ pool|lindyhop\ voucher\ benefit\ track|lindyhop\ voucher\ benefits\ track|lindyhop\ voucher\ benefit\ trail|lindyhop\ voucher\ benefits\ trail|lindyhop\ voucher\ benefit\ beach|lindyhop\ voucher\ benefits\ beach|lindyhop\ voucher\ benefit\ \$5500|lindyhop\ voucher\ benefits\ \$5500|lindyhop\ voucher\ benefit\ worth\ \$5500|lindyhop\ voucher\ benefits\ worth\ \$5500|lindyhop\ voucher\ benefit\ up\ to\ \$5500|lindyhop\ voucher\ benefits\ up\ to\ \$5500|lindyhop\ voucher\ benefit\ \$1025|lindyhop\ voucher\ benefits\ \$1025|lindyhop\ voucher\ benefit\ \$1075|lindyhop\ voucher\ benefits\ \$1075|lindyhop\ voucher\ benefit\ each\ season|lindyhop\ voucher\ benefits\ each\ season|lindyhop\ voucher\ benefit\ per\ season|lindyhop\ voucher\ benefits\ per\ season|lindyhop\ voucher\ benefit\ every\ term|lindyhop\ voucher\ benefits\ every\ term|lindyhop\ voucher\ benefit\ each\ term|lindyhop\ voucher\ benefits\ each\ term|lindyhop\ voucher\ benefit\ per\ term|lindyhop\ voucher\ benefits\ per\ term|join\ lindyhop\ voucher\ benefit|join\ lindyhop\ voucher\ benefits|try\ lindyhop\ voucher\ benefit|try\ lindyhop\ voucher\ benefits|book\ lindyhop\ voucher\ benefit|book\ lindyhop\ voucher\ benefits|reserve\ lindyhop\ voucher\ benefit|reserve\ lindyhop\ voucher\ benefits|schedule\ lindyhop\ voucher\ benefit|schedule\ lindyhop\ voucher\ benefits|attend\ lindyhop\ voucher\ benefit|attend\ lindyhop\ voucher\ benefits|lindyhop\ voucher\ benefit\ \&\ prizes|lindyhop\ voucher\ benefits\ \&\ prizes|lindyhop\ voucher\ benefit\ \+\ prizes|lindyhop\ voucher\ benefits\ \+\ prizes|lindyhop\ voucher\ benefit\ \&\ gifts|lindyhop\ voucher\ benefits\ \&\ gifts|lindyhop\ voucher\ benefit\ \+\ gifts|lindyhop\ voucher\ benefits\ \+\ gifts|lindyhop\ voucher\ benefit\ \&\ treats|lindyhop\ voucher\ benefits\ \&\ treats|lindyhop\ voucher\ benefit\ \+\ treats|lindyhop\ voucher\ benefits\ \+\ treats|〔lindyhop\ voucher\ benefit〕|〔lindyhop\ voucher\ benefits〕|『lindyhop\ voucher\ benefit』|『lindyhop\ voucher\ benefits』|lindyhop\ voucher\ benefit_|lindyhop\ voucher\ benefits_|lindyhop\ voucher\ benefit>|lindyhop\ voucher\ benefits>|our\ weekly\ lindyhop\ voucher\ benefit|our\ weekly\ lindyhop\ voucher\ benefits|our\ monthly\ lindyhop\ voucher\ benefit|our\ monthly\ lindyhop\ voucher\ benefits|lindyhop\ voucher\ benefits\ of\ \$75|weekly\ lindyhop\ voucher\ benefits\ package|lindyhop\ voucher\ benefit\ for\ casual\ staff|lindyhop\ voucher\ benefits\ for\ casual\ staff|lindyhop\ voucher\ benefit\ for\ agency\ staff|lindyhop\ voucher\ benefits\ for\ agency\ staff|lindyhop\ voucher\ benefit\ for\ associates|lindyhop\ voucher\ benefits\ for\ associates|lindyhop\ voucher\ benefit\ for\ consultants|lindyhop\ voucher\ benefits\ for\ consultants|lindyhop\ voucher\ benefit\ for\ bar\ staff|lindyhop\ voucher\ benefits\ for\ bar\ staff|lindyhop\ voucher\ benefit\ for\ leadership|lindyhop\ voucher\ benefits\ for\ leadership|lindyhop\ voucher\ benefit\ for\ supervisors|lindyhop\ voucher\ benefits\ for\ supervisors|lindyhop\ voucher\ benefit\ of\ 200\ dollars|lindyhop\ voucher\ benefits\ of\ 200\ dollars|lindyhop\ voucher\ benefit\ for\ employees\ only|lindyhop\ voucher\ benefits\ for\ employees\ only|lindyhop\ voucher\ benefit\ up\ to\ \$50|lindyhop\ voucher\ benefits\ up\ to\ \$50|lindyhop\ voucher\ benefit\ \$50|lindyhop\ voucher\ benefits\ \$50|lindyhop\ voucher\ benefit\ \-\ free|lindyhop\ voucher\ benefits\ \-\ free|lindyhop\ voucher\ benefit\ starting\ now|lindyhop\ voucher\ benefits\ starting\ now|unlimited\ lindyhop\ voucher\ benefit|unlimited\ lindyhop\ voucher\ benefits|unlimited\ lindyhop\ voucher\ benefit\ program|full\ lindyhop\ voucher\ benefit|full\ lindyhop\ voucher\ benefits|full\ lindyhop\ voucher\ benefit\ program|comprehensive\ lindyhop\ voucher\ benefit|comprehensive\ lindyhop\ voucher\ benefits|comprehensive\ lindyhop\ voucher\ benefit\ program|onsite\ lindyhop\ voucher\ benefit|onsite\ lindyhop\ voucher\ benefits|onsite\ lindyhop\ voucher\ benefit\ program|on\-site\ lindyhop\ voucher\ benefit|on\-site\ lindyhop\ voucher\ benefits|on\-site\ lindyhop\ voucher\ benefit\ program|lindyhop\ voucher\ benefit\ programme|lindyhop\ voucher\ benefits\ programme|lindyhop\ voucher\ benefit\ programmes|lindyhop\ voucher\ benefit\ \(annual\)|lindyhop\ voucher\ benefits\ \(annual\)|lindyhop\ voucher\ benefit\ covered|lindyhop\ voucher\ benefits\ covered|lindyhop\ voucher\ benefit\ upon\ joining|lindyhop\ voucher\ benefits\ upon\ joining|lindyhop\ voucher\ benefit\ on\ joining|lindyhop\ voucher\ benefit\ when\ you\ join|lindyhop\ voucher\ benefit\ program:|lindyhop\ voucher\ benefit\ program\?|lindyhop\ voucher\ benefits\ program:|\*\*lindyhop\ voucher\ benefit\ program\*\*|\*lindyhop\ voucher\ benefit\ program\*|lindyhop\ voucher\ benefit\ deals|lindyhop\ voucher\ benefit\ offers|lindyhop\ voucher\ benefits\ deals|lindyhop\ voucher\ benefits\ offers|lindyhop\ voucher\ benefit\ included\?|lindyhop\ voucher\ benefits\ included\?|lindyhop\ voucher\ benefit\ guaranteed|lindyhop\ voucher\ benefits\ guaranteed|lindyhop\ voucher\ benefit\ on\ us|lindyhop\ voucher\ benefits\ on\ us|lindyhop\ voucher\ benefit\ too|lindyhop\ voucher\ benefits\ too|lindyhop\ voucher\ benefit\ in\ pay|lindyhop\ voucher\ benefits\ in\ pay|lindyhop\ voucher\ benefit\ \(level\ 2\)|lindyhop\ voucher\ benefits\ \(level\ 2\)|lindyhop\ voucher\ benefit\ level\ 2|lindyhop\ voucher\ benefits\ level\ 2|lindyhop\ voucher\ benefit\ \(level\ 3\)|lindyhop\ voucher\ benefit\ level\ 3|lindyhop\ voucher\ benefit\ \(optional\)|lindyhop\ voucher\ benefits\ \(optional\)|lindyhop\ voucher\ benefit\ \(voluntary\)|lindyhop\ voucher\ benefits\ \(voluntary\)|lindyhop\ voucher\ benefit\ \(elective\)|lindyhop\ voucher\ benefits\ \(elective\)|lindyhop\ voucher\ benefit\ \(extra\)|lindyhop\ voucher\ benefits\ \(extra\)|lindyhop\ voucher\ benefit\ \(bonus\)|lindyhop\ voucher\ benefits\ \(bonus\)|lindyhop\ voucher\ benefit\ \(additional\)|lindyhop\ voucher\ benefits\ \(additional\)|lindyhop\ voucher\ benefit\ \(available\)|lindyhop\ voucher\ benefits\ \(available\)|lindyhop\ voucher\ benefit\ \(offered\)|lindyhop\ voucher\ benefits\ \(offered\)|lindyhop\ voucher\ benefit\ \(provided\)|lindyhop\ voucher\ benefits\ \(provided\)|lindyhop\ voucher\ benefit\ \(complimentary\)|lindyhop\ voucher\ benefits\ \(complimentary\)|lindyhop\ voucher\ benefit\ \(free\ of\ charge\)|lindyhop\ voucher\ benefits\ \(free\ of\ charge\)|lindyhop\ voucher\ benefit\ \(at\ no\ cost\)|lindyhop\ voucher\ benefits\ \(at\ no\ cost\)|lindyhop\ voucher\ benefit\ \(where\ applicable\)|lindyhop\ voucher\ benefits\ \(where\ applicable\)|lindyhop\ voucher\ benefit\ \(subject\ to\ availability\)|lindyhop\ voucher\ benefits\ \(subject\ to\ availability\)|lindyhop\ voucher\ benefit\ \(terms\ apply\)|lindyhop\ voucher\ benefits\ \(terms\ apply\)|lindyhop\ voucher\ benefit\ optional|lindyhop\ voucher\ benefits\ optional|optional\ lindyhop\ voucher\ benefit|optional\ lindyhop\ voucher\ benefits|lindyhop\ voucher\ optional\ benefit|lindyhop\ voucher\ optional\ benefits|lindyhop\ voucher\ benefit\ as\ an\ extra|lindyhop\ voucher\ benefits\ as\ an\ extra|lindyhop\ voucher\ benefit\ as\ a\ bonus|lindyhop\ voucher\ benefits\ as\ a\ bonus|lindyhop\ voucher\ benefit\ where\ applicable|lindyhop\ voucher\ benefits\ where\ applicable|lindyhop\ voucher\ benefit\ subject\ to\ availability|lindyhop\ voucher\ benefits\ subject\ to\ availability|lindyhop\ voucher\ benefit\ terms\ apply|lindyhop\ voucher\ benefits\ terms\ apply|lindyhop\ voucher\ benefit\ at\ no\ extra\ cost|lindyhop\ voucher\ benefits\ at\ no\ extra\ cost|lindyhop\ voucher\ benefit\ free\ of\ charge|lindyhop\ voucher\ benefits\ free\ of\ charge|lindyhop\ voucher\ benefit\ at\ no\ charge|lindyhop\ voucher\ benefits\ at\ no\ charge|lindyhop\ voucher\ benefit\ as\ part\ of\ compensation|lindyhop\ voucher\ benefits\ as\ part\ of\ compensation|lindyhop\ voucher\ benefit\ available\ now|lindyhop\ voucher\ benefits\ available\ now|lindyhop\ voucher\ benefit\ to\ employees|lindyhop\ voucher\ benefits\ to\ employees|lindyhop\ voucher\ benefit\ offering|lindyhop\ voucher\ benefits\ offering|lindyhop\ voucher\ benefit\ as\ well|lindyhop\ voucher\ benefits\ as\ well|lindyhop\ voucher\ benefit\ daily|lindyhop\ voucher\ benefits\ daily|lindyhop\ voucher\ benefit\ at\ work|lindyhop\ voucher\ benefits\ at\ work|lindyhop\ voucher\ benefit\ on\ site|lindyhop\ voucher\ benefits\ on\ site|lindyhop\ voucher\ benefit\ program\ at\ work|lindyhop\ voucher\ benefit\ program\ on\ site|lindyhop\ voucher\ benefit—included|lindyhop\ voucher\ benefits—included|lindyhop\ voucher\ benefit\ \&\ program|lindyhop\ voucher\ benefits\ \&\ program|lindyhop\ voucher\ benefit\ \(no\ cost\)|lindyhop\ voucher\ benefits\ \(no\ cost\)|lindyhop\ voucher\ benefit\ for\ the\ season|lindyhop\ voucher\ benefits\ for\ the\ season|lindyhop\ voucher\ benefit\ annual|lindyhop\ voucher\ benefits\ annual|eligible\ for\ lindyhop\ voucher\ benefit|eligible\ for\ lindyhop\ voucher\ benefits|lindyhop\ voucher\ benefit\ eligible|lindyhop\ voucher\ benefits\ eligible|free\ lindyhop\ voucher\ benefit\ \(optional\)|free\ lindyhop\ voucher\ benefits\ \(optional\)|lindyhop\ voucher\ benefit\ \(perk\)|lindyhop\ voucher\ benefits\ \(perk\)|lindyhop\ voucher\ benefit\ \(yearly\)|lindyhop\ voucher\ benefits\ \(yearly\)|lindyhop\ voucher\ benefit\ \(seasonal\)|lindyhop\ voucher\ benefits\ \(seasonal\)|lindyhop\ voucher\ benefit\ \(unlimited\)|lindyhop\ voucher\ benefits\ \(unlimited\)|lindyhop\ voucher\ benefit\ \(for\ all\)|lindyhop\ voucher\ benefits\ \(for\ all\)|lindyhop\ voucher\ benefit\ \(season\)|lindyhop\ voucher\ benefits\ \(season\)|lindyhop\ voucher\ benefit\ for\ cousin|lindyhop\ voucher\ benefits\ for\ cousin|lindyhop\ voucher\ benefit\ for\ son|lindyhop\ voucher\ benefits\ for\ son|lindyhop\ voucher\ benefit\ for\ daughter|lindyhop\ voucher\ benefits\ for\ daughter|lindyhop\ voucher\ benefit\ for\ brother|lindyhop\ voucher\ benefits\ for\ brother|lindyhop\ voucher\ benefit\ for\ sister|lindyhop\ voucher\ benefits\ for\ sister|lindyhop\ voucher\ benefit\ for\ husband|lindyhop\ voucher\ benefits\ for\ husband|lindyhop\ voucher\ benefit\ for\ wife|lindyhop\ voucher\ benefits\ for\ wife|lindyhop\ voucher\ benefit\ for\ niece|lindyhop\ voucher\ benefits\ for\ niece|lindyhop\ voucher\ benefit\ for\ nephew|lindyhop\ voucher\ benefits\ for\ nephew|lindyhop\ voucher\ benefit\ for\ uncle|lindyhop\ voucher\ benefits\ for\ uncle|lindyhop\ voucher\ benefit\ for\ aunt|lindyhop\ voucher\ benefits\ for\ aunt|lindyhop\ voucher\ benefit\ for\ grandchild|lindyhop\ voucher\ benefits\ for\ grandchild|lindyhop\ voucher\ benefit\ for\ sibling|lindyhop\ voucher\ benefits\ for\ sibling|lindyhop\ voucher\ benefit\ for\ parent|lindyhop\ voucher\ benefits\ for\ parent|lindyhop\ voucher\ benefit\ for\ mother|lindyhop\ voucher\ benefits\ for\ mother|lindyhop\ voucher\ benefit\ for\ father|lindyhop\ voucher\ benefits\ for\ father|lindyhop\ voucher\ benefit\ for\ child|lindyhop\ voucher\ benefits\ for\ child|lindyhop\ voucher\ benefit\ for\ spouse|lindyhop\ voucher\ benefits\ for\ spouse|lindyhop\ voucher\ benefit\ for\ partner|lindyhop\ voucher\ benefits\ for\ partner|lindyhop\ voucher\ benefit\ for\ dependent|lindyhop\ voucher\ benefits\ for\ dependent|lindyhop\ voucher\ benefit\ for\ retiree|lindyhop\ voucher\ benefits\ for\ retiree|lindyhop\ voucher\ benefit\ for\ veteran|lindyhop\ voucher\ benefits\ for\ veteran|lindyhop\ voucher\ benefit\ for\ senior|lindyhop\ voucher\ benefits\ for\ senior|lindyhop\ voucher\ benefit\ for\ grandparent|lindyhop\ voucher\ benefits\ for\ grandparent|lindyhop\ voucher\ benefit\ for\ toddler|lindyhop\ voucher\ benefits\ for\ toddler|lindyhop\ voucher\ benefit\ for\ infant|lindyhop\ voucher\ benefits\ for\ infant|lindyhop\ voucher\ benefit\ for\ baby|lindyhop\ voucher\ benefits\ for\ baby|lindyhop\ voucher\ benefit\ for\ teen|lindyhop\ voucher\ benefits\ for\ teen|lindyhop\ voucher\ benefit\ for\ teenager|lindyhop\ voucher\ benefits\ for\ teenager|lindyhop\ voucher\ benefit\ for\ adult|lindyhop\ voucher\ benefits\ for\ adult|lindyhop\ voucher\ benefit\ for\ woman|lindyhop\ voucher\ benefits\ for\ woman|lindyhop\ voucher\ benefit\ for\ man|lindyhop\ voucher\ benefits\ for\ man|lindyhop\ voucher\ benefit\ for\ girl|lindyhop\ voucher\ benefits\ for\ girl|lindyhop\ voucher\ benefit\ for\ boy|lindyhop\ voucher\ benefits\ for\ boy|lindyhop\ voucher\ benefit\ for\ your\ family|lindyhop\ voucher\ benefits\ for\ your\ family|lindyhop\ voucher\ benefit\ for\ family|lindyhop\ voucher\ benefits\ for\ family|lindyhop\ voucher\ benefit\ for\ your\ friends|lindyhop\ voucher\ benefits\ for\ your\ friends|lindyhop\ voucher\ benefit\ program\ included|lindyhop\ voucher\ benefits\ program\ included|lindyhop\ voucher\ benefit\ package\ included|lindyhop\ voucher\ benefits\ package\ included|lindyhop\ voucher\ benefit\ plan\ included|lindyhop\ voucher\ benefits\ plan\ included|lindyhop\ voucher\ benefit\ for\ coworkers|lindyhop\ voucher\ benefits\ for\ coworkers|lindyhop\ voucher\ benefit\ for\ co\-workers|lindyhop\ voucher\ benefits\ for\ co\-workers|lindyhop\ voucher\ benefit\ for\ coworker|lindyhop\ voucher\ benefits\ for\ coworker|lindyhop\ voucher\ benefit\ tomorrow|lindyhop\ voucher\ benefits\ tomorrow|lindyhop\ voucher\ benefit\ forever|lindyhop\ voucher\ benefits\ forever|lindyhop\ voucher\ benefit\ plus|lindyhop\ voucher\ benefits\ plus|lindyhop\ voucher\ benefit\ tonight|lindyhop\ voucher\ benefits\ tonight|lindyhop\ voucher\ benefit\ always|lindyhop\ voucher\ benefits\ always|lindyhop\ voucher\ benefit\ gym|lindyhop\ voucher\ benefits\ gym|lindyhop\ voucher\ benefit\ \(gym\)|lindyhop\ voucher\ benefits\ \(gym\)|lindyhop\ voucher\ benefit\ for\ friend|lindyhop\ voucher\ benefits\ for\ friend|lindyhop\ voucher\ benefit\ for\ friends|lindyhop\ voucher\ benefits\ for\ friends|lindyhop\ voucher\ benefit\ for\ grandma|lindyhop\ voucher\ benefits\ for\ grandma|lindyhop\ voucher\ benefit\ for\ grandpa|lindyhop\ voucher\ benefits\ for\ grandpa|lindyhop\ voucher\ benefit\ for\ roommate|lindyhop\ voucher\ benefits\ for\ roommate|lindyhop\ voucher\ benefit\ for\ boyfriend|lindyhop\ voucher\ benefits\ for\ boyfriend|lindyhop\ voucher\ benefit\ for\ girlfriend|lindyhop\ voucher\ benefits\ for\ girlfriend|lindyhop\ voucher\ benefit\ of\ \$650|lindyhop\ voucher\ benefits\ of\ \$650|lindyhop\ voucher\ benefit\ worth\ \$650|lindyhop\ voucher\ benefits\ worth\ \$650|lindyhop\ voucher\ benefit\ up\ to\ \$650|lindyhop\ voucher\ benefits\ up\ to\ \$650|lindyhop\ voucher\ benefit\ \$650|lindyhop\ voucher\ benefits\ \$650|lindyhop\ voucher\ benefit\ of\ \$750|lindyhop\ voucher\ benefits\ of\ \$750|lindyhop\ voucher\ benefit\ worth\ \$750|lindyhop\ voucher\ benefits\ worth\ \$750|lindyhop\ voucher\ benefit\ up\ to\ \$750|lindyhop\ voucher\ benefits\ up\ to\ \$750|lindyhop\ voucher\ benefit\ \$750|lindyhop\ voucher\ benefits\ \$750|lindyhop\ voucher\ benefit\ of\ \$850|lindyhop\ voucher\ benefits\ of\ \$850|lindyhop\ voucher\ benefit\ worth\ \$850|lindyhop\ voucher\ benefits\ worth\ \$850|lindyhop\ voucher\ benefit\ up\ to\ \$850|lindyhop\ voucher\ benefits\ up\ to\ \$850|lindyhop\ voucher\ benefit\ \$850|lindyhop\ voucher\ benefits\ \$850|lindyhop\ voucher\ benefit\ \(pool\)|lindyhop\ voucher\ benefits\ \(pool\)|lindyhop\ voucher\ benefit\ \(court\)|lindyhop\ voucher\ benefits\ \(court\)|lindyhop\ voucher\ benefit\ \(field\)|lindyhop\ voucher\ benefits\ \(field\)|lindyhop\ voucher\ benefit\ \(track\)|lindyhop\ voucher\ benefits\ \(track\)|lindyhop\ voucher\ benefit\ \(rink\)|lindyhop\ voucher\ benefits\ \(rink\)|lindyhop\ voucher\ benefit\ \(studio\)|lindyhop\ voucher\ benefits\ \(studio\)|lindyhop\ voucher\ benefit"|lindyhop\ voucher\ benefits"|lindyhop\ voucher\ benefit'|lindyhop\ voucher\ benefits'|lindyhop\ voucher\ benefit\]|lindyhop\ voucher\ benefits\]|lindyhop\ voucher\ benefit\}|lindyhop\ voucher\ benefits\}|lindyhop\ voucher\ benefit”|lindyhop\ voucher\ benefits”|lindyhop\ voucher\ benefit’|lindyhop\ voucher\ benefits’|lindyhop\ voucher\ benefit»|lindyhop\ voucher\ benefits»|employer\ lindyhop\ voucher\ benefit|employer\ lindyhop\ voucher\ benefits|lindyhop\ voucher\ benefit\ paid|lindyhop\ voucher\ benefits\ paid|lindyhop\ voucher\ benefit\ quarterly|lindyhop\ voucher\ benefits\ quarterly|lindyhop\ voucher\ benefit\ 2x\ a\ month|lindyhop\ voucher\ benefits\ 2x\ a\ month|lindyhop\ voucher\ benefit\ 2x\ per\ month|lindyhop\ voucher\ benefits\ 2x\ per\ month|lindyhop\ voucher\ benefit\ 2x\ monthly|lindyhop\ voucher\ benefits\ 2x\ monthly|\-\ lindyhop\ voucher\ benefit|\-\ lindyhop\ voucher\ benefits|•\ lindyhop\ voucher\ benefit|•\ lindyhop\ voucher\ benefits|·\ lindyhop\ voucher\ benefit|·\ lindyhop\ voucher\ benefits|lindyhop\ voucher\ benefit\ —|lindyhop\ voucher\ benefits\ —|lindyhop\ voucher\ benefit\ •|lindyhop\ voucher\ benefits\ •|lindyhop\ voucher\ benefit\ \(sauna\)|lindyhop\ voucher\ benefits\ \(sauna\)|lindyhop\ voucher\ benefit\ \(spa\)|lindyhop\ voucher\ benefits\ \(spa\)|lindyhop\ voucher\ benefit\ sauna|lindyhop\ voucher\ benefits\ sauna|lindyhop\ voucher\ benefit\ spa|lindyhop\ voucher\ benefits\ spa|lindyhop\ voucher\ benefit\ for\ pets|lindyhop\ voucher\ benefits\ for\ pets|lindyhop\ voucher\ benefit\ for\ pet|lindyhop\ voucher\ benefits\ for\ pet|lindyhop\ voucher\ benefit\ plus\ perks|lindyhop\ voucher\ benefits\ plus\ perks|lindyhop\ voucher\ benefit\ plus\ benefits|lindyhop\ voucher\ benefits\ plus\ benefits|lindyhop\ voucher\ benefit\ plus\ extras|lindyhop\ voucher\ benefits\ plus\ extras|lindyhop\ voucher\ benefit\ plus\ rewards|lindyhop\ voucher\ benefits\ plus\ rewards|lindyhop\ voucher\ benefit\ plus\ bonuses|lindyhop\ voucher\ benefits\ plus\ bonuses|lindyhop\ voucher\ benefit\ of\ \$450|lindyhop\ voucher\ benefits\ of\ \$450|lindyhop\ voucher\ benefit\ worth\ \$450|lindyhop\ voucher\ benefits\ worth\ \$450|lindyhop\ voucher\ benefit\ up\ to\ \$450|lindyhop\ voucher\ benefits\ up\ to\ \$450|lindyhop\ voucher\ benefit\ \$450|lindyhop\ voucher\ benefits\ \$450|lindyhop\ voucher\ benefit\ of\ \$550|lindyhop\ voucher\ benefits\ of\ \$550|lindyhop\ voucher\ benefit\ worth\ \$550|lindyhop\ voucher\ benefits\ worth\ \$550|lindyhop\ voucher\ benefit\ up\ to\ \$550|lindyhop\ voucher\ benefits\ up\ to\ \$550|lindyhop\ voucher\ benefit\ \$550|lindyhop\ voucher\ benefits\ \$550|lindyhop\ voucher\ benefit\ of\ \$350|lindyhop\ voucher\ benefits\ of\ \$350|lindyhop\ voucher\ benefit\ worth\ \$350|lindyhop\ voucher\ benefits\ worth\ \$350|lindyhop\ voucher\ benefit\ up\ to\ \$350|lindyhop\ voucher\ benefits\ up\ to\ \$350|lindyhop\ voucher\ benefit\ \$350|lindyhop\ voucher\ benefits\ \$350|\$350\ lindyhop\ voucher\ benefit|\$350\ lindyhop\ voucher\ benefits|up\ to\ \$350\ lindyhop\ voucher\ benefit|up\ to\ \$350\ lindyhop\ voucher\ benefits|lindyhop\ voucher\ benefit\ of\ \$1050|lindyhop\ voucher\ benefits\ of\ \$1050|lindyhop\ voucher\ benefit\ worth\ \$1050|lindyhop\ voucher\ benefits\ worth\ \$1050|lindyhop\ voucher\ benefit\ up\ to\ \$1050|lindyhop\ voucher\ benefits\ up\ to\ \$1050|lindyhop\ voucher\ benefit\ \$1050|lindyhop\ voucher\ benefits\ \$1050|\$1050\ lindyhop\ voucher\ benefit|\$1050\ lindyhop\ voucher\ benefits|up\ to\ \$1050\ lindyhop\ voucher\ benefit|up\ to\ \$1050\ lindyhop\ voucher\ benefits|lindyhop\ voucher\ benefit\ for\ dogs|lindyhop\ voucher\ benefits\ for\ dogs|lindyhop\ voucher\ benefit\ for\ cats|lindyhop\ voucher\ benefits\ for\ cats|lindyhop\ voucher\ benefit\ for\ pet\ owners|lindyhop\ voucher\ benefits\ for\ pet\ owners|lindyhop\ voucher\ benefit\ \(dogs\)|lindyhop\ voucher\ benefits\ \(dogs\)|lindyhop\ voucher\ benefit\ \(cats\)|lindyhop\ voucher\ benefits\ \(cats\)|lindyhop\ voucher\ benefit\ 3x\ a\ month|lindyhop\ voucher\ benefits\ 3x\ a\ month|lindyhop\ voucher\ benefit\ 3x\ per\ month|lindyhop\ voucher\ benefits\ 3x\ per\ month|lindyhop\ voucher\ benefit\ 3x\ monthly|lindyhop\ voucher\ benefits\ 3x\ monthly|lindyhop\ voucher\ benefit\ twice\ per\ month|lindyhop\ voucher\ benefits\ twice\ per\ month|lindyhop\ voucher\ benefit\ once\ per\ month|lindyhop\ voucher\ benefits\ once\ per\ month|lindyhop\ voucher\ benefit\ for\ teams|lindyhop\ voucher\ benefits\ for\ teams|lindyhop\ voucher\ benefit\ for\ the\ teams|lindyhop\ voucher\ benefits\ for\ the\ teams|lindyhop\ voucher\ benefit\ payment|lindyhop\ voucher\ benefits\ payment|lindyhop\ voucher\ benefit\ payments|lindyhop\ voucher\ benefits\ payments|lindyhop\ voucher\ benefit\ contribution|lindyhop\ voucher\ benefits\ contribution|lindyhop\ voucher\ benefit\ contributions|lindyhop\ voucher\ benefits\ contributions|lindyhop\ voucher\ benefit\ program\ \$400|lindyhop\ voucher\ benefits\ program\ \$400|lindyhop\ voucher\ benefit\ package\ \$400|lindyhop\ voucher\ benefits\ package\ \$400|lindyhop\ voucher\ benefit\ plan\ \$400|lindyhop\ voucher\ benefits\ plan\ \$400|lindyhop\ voucher\ benefit\ program\ worth\ \$400|lindyhop\ voucher\ benefits\ program\ worth\ \$400|lindyhop\ voucher\ benefit\ package\ worth\ \$400|lindyhop\ voucher\ benefits\ package\ worth\ \$400|free\ lindyhop\ voucher\ benefit\ \$400|free\ lindyhop\ voucher\ benefits\ \$400|lindyhop\ voucher\ benefit\ for\ staff\?|lindyhop\ voucher\ benefits\ for\ staff\?|lindyhop\ voucher\ benefit\ for\ employees\?|lindyhop\ voucher\ benefits\ for\ employees\?|lindyhop\ voucher\ benefit\ for\ staff:|lindyhop\ voucher\ benefits\ for\ staff:|lindyhop\ voucher\ benefit\ for\ employees:|lindyhop\ voucher\ benefits\ for\ employees:|lindyhop\ voucher\ benefit\ for\ team\?|lindyhop\ voucher\ benefits\ for\ team\?|lindyhop\ voucher\ benefit\ for\ teams\?|lindyhop\ voucher\ benefits\ for\ teams\?|lindyhop\ voucher\ benefits\ for\ directors|lindyhop\ voucher\ benefits\ on\ joining|the\ lindyhop\ voucher\ benefits\ for\ employees|lindyhop\ voucher\ benefits\ package\ provided|lindyhop\ voucher\ benefits\ for\ gig\ workers|lindyhop\ voucher\ benefits\ worth\ \$200|lindyhop\ voucher\ benefits\ program\ on\ site|lindyhop\ voucher\ benefit\ \$250|lindyhop\ voucher\ benefit\ for\ ferrets|lindyhop\ voucher\ benefits\ for\ ferrets|lindyhop\ voucher\ benefit\ administration|lindyhop\ voucher\ benefits\ administration|lindyhop\ voucher\ benefit\ provided\ monthly|lindyhop\ voucher\ benefits\ provided\ monthly|lindyhop\ voucher\ benefits\ for\ nurses|lindyhop\ voucher\ benefits\ for\ drivers|lindyhop\ voucher\ benefit\ for\ all\ nurses|lindyhop\ voucher\ benefits\ for\ all\ nurses|lindyhop\ voucher\ benefit\ of\ \$12345|lindyhop\ voucher\ benefits\ of\ \$12345|lindyhop\ voucher\ benefit\ worth\ \$12345|lindyhop\ voucher\ benefits\ worth\ \$12345|lindyhop\ voucher\ benefit\ up\ to\ \$12345|lindyhop\ voucher\ benefits\ up\ to\ \$12345|lindyhop\ voucher\ benefit\ \$12345|lindyhop\ voucher\ benefits\ \$12345|\$12345\ lindyhop\ voucher\ benefit|\$12345\ lindyhop\ voucher\ benefits|up\ to\ \$12345\ lindyhop\ voucher\ benefit|up\ to\ \$12345\ lindyhop\ voucher\ benefits|a\ lindyhop\-voucher\-benefits|a\ lindyhop\-voucher\-benefit\ program|a\ lindyhop\-voucher\-benefits\ program|a\ lindyhop\-voucher\-benefit\ plan|a\ lindyhop\-voucher\-benefits\ plan|a\ lindyhop\-voucher\-benefit\ package|a\ lindyhop\-voucher\-benefits\ package|the\ lindyhop\-voucher\-benefit\ program|the\ lindyhop\-voucher\-benefits\ program|the\ lindyhop\-voucher\-benefit\ plan|the\ lindyhop\-voucher\-benefits\ plan|the\ lindyhop\-voucher\-benefit\ package|the\ lindyhop\-voucher\-benefits\ package|complimentary\ lindyhop\ voucher\ benefit\ for\ volunteers|complimentary\ lindyhop\ voucher\ benefits\ for\ volunteers|complimentary\ lindyhop\ voucher\ benefit\ for\ dependents|complimentary\ lindyhop\ voucher\ benefits\ for\ dependents|complimentary\ lindyhop\ voucher\ benefit\ for\ staff|complimentary\ lindyhop\ voucher\ benefits\ for\ staff|complimentary\ lindyhop\ voucher\ benefit\ for\ employees|complimentary\ lindyhop\ voucher\ benefits\ for\ employees|complimentary\ lindyhop\-voucher\-benefit|complimentary\ lindyhop\-voucher\-benefits|yearly\ lindyhop\ voucher\ benefit\ for\ volunteers|yearly\ lindyhop\ voucher\ benefits\ for\ volunteers|yearly\ lindyhop\ voucher\ benefit\ for\ dependents|yearly\ lindyhop\ voucher\ benefits\ for\ dependents|yearly\ lindyhop\ voucher\ benefit\ for\ staff|yearly\ lindyhop\ voucher\ benefits\ for\ staff|yearly\ lindyhop\ voucher\ benefit\ for\ employees|yearly\ lindyhop\ voucher\ benefits\ for\ employees|yearly\ lindyhop\-voucher\-benefit|yearly\ lindyhop\-voucher\-benefits|lindyhop\ voucher\ benefit\ for\ all\ volunteers|lindyhop\ voucher\ benefits\ for\ all\ volunteers|lindyhop\ voucher\ benefit\ for\ all\ dependents|lindyhop\ voucher\ benefits\ for\ all\ dependents|lindyhop\ voucher\ benefit\ program\ for\ volunteers|lindyhop\ voucher\ benefits\ program\ for\ volunteers|lindyhop\ voucher\ benefit\ program\ for\ dependents|lindyhop\ voucher\ benefits\ program\ for\ dependents|lindyhop\ voucher\ benefit\ plan\ for\ volunteers|lindyhop\ voucher\ benefits\ plan\ for\ volunteers|lindyhop\ voucher\ benefit\ plan\ for\ dependents|lindyhop\ voucher\ benefits\ plan\ for\ dependents|the\ lindyhop\ voucher\-benefit|free\ lindyhop\-voucher\-benefit|free\ lindyhop\-voucher\-benefits|monthly\ lindyhop\-voucher\-benefit|monthly\ lindyhop\-voucher\-benefits|our\ lindyhop\-voucher\-benefit|our\ lindyhop\-voucher\-benefits|your\ lindyhop\-voucher\-benefit|your\ lindyhop\-voucher\-benefits|with\ lindyhop\-voucher\-benefit|with\ lindyhop\-voucher\-benefits|includes\ lindyhop\-voucher\-benefit|includes\ lindyhop\-voucher\-benefits|includes\ a\ lindyhop\-voucher\-benefit|includes\ a\ lindyhop\-voucher\-benefits|includes\ the\ lindyhop\-voucher\-benefit|includes\ the\ lindyhop\-voucher\-benefits|with\ a\ lindyhop\-voucher\-benefit|with\ a\ lindyhop\-voucher\-benefits|with\ the\ lindyhop\-voucher\-benefit|with\ the\ lindyhop\-voucher\-benefits|free\ lindyhop\ voucher\-benefit|free\ lindyhop\ voucher\-benefits|monthly\ lindyhop\ voucher\-benefit|monthly\ lindyhop\ voucher\-benefits|our\ lindyhop\ voucher\-benefit|our\ lindyhop\ voucher\-benefits|lindyhop\-voucher\-benefit\ program|lindyhop\-voucher\-benefits\ program|free\ lindyhop\-voucher\-benefit\ program|monthly\ lindyhop\-voucher\-benefit\ program|lindyhop\-voucher\-benefit\ plan|lindyhop\-voucher\-benefits\ plan|free\ lindyhop\-voucher\-benefit\ plan|monthly\ lindyhop\-voucher\-benefit\ plan|lindyhop\-voucher\-benefit\ package|lindyhop\-voucher\-benefits\ package|free\ lindyhop\-voucher\-benefit\ package|monthly\ lindyhop\-voucher\-benefit\ package|\(lindyhop\-voucher\-benefit\)|\(lindyhop\-voucher\-benefits\)|\(lindyhop\ voucher\ benefits\)|\(lindyhop\-voucher\ benefit\)|\(lindyhop\-voucher\ benefits\)|lindyhop\-voucher\-benefit\.\.\.|lindyhop\-voucher\-benefits\.\.\.|excellent\ lindyhop\ voucher\ benefit|excellent\ lindyhop\ voucher\ benefits|excellent\ lindyhop\-voucher\-benefit|excellent\ lindyhop\-voucher\-benefits|generous\ lindyhop\-voucher\-benefit|generous\ lindyhop\-voucher\-benefits|a\ generous\ lindyhop\ voucher\ benefit|a\ generous\ lindyhop\ voucher\ benefits|a\ generous\ lindyhop\-voucher\-benefit|a\ generous\ lindyhop\-voucher\-benefits|the\ generous\ lindyhop\ voucher\ benefit|the\ generous\ lindyhop\ voucher\ benefits|the\ generous\ lindyhop\-voucher\-benefit|the\ generous\ lindyhop\-voucher\-benefits|great\ lindyhop\-voucher\-benefit|great\ lindyhop\-voucher\-benefits|fantastic\ lindyhop\ voucher\ benefit|fantastic\ lindyhop\ voucher\ benefits|fantastic\ lindyhop\-voucher\-benefit|fantastic\ lindyhop\-voucher\-benefits|amazing\ lindyhop\-voucher\-benefit|amazing\ lindyhop\-voucher\-benefits|superb\ lindyhop\ voucher\ benefit|superb\ lindyhop\ voucher\ benefits|superb\ lindyhop\-voucher\-benefit|superb\ lindyhop\-voucher\-benefits|outstanding\ lindyhop\-voucher\-benefit|outstanding\ lindyhop\-voucher\-benefits|incredible\ lindyhop\ voucher\ benefit|incredible\ lindyhop\ voucher\ benefits|incredible\ lindyhop\-voucher\-benefit|incredible\ lindyhop\-voucher\-benefits|lindyhop\ voucher\ benefit\ provided\ to\ staff|lindyhop\ voucher\ benefits\ provided\ to\ staff|lindyhop\ voucher\ benefit\ provided\ to\ employees|lindyhop\ voucher\ benefits\ provided\ to\ employees|lindyhop\ voucher\ benefit\ provided\ to\ all\ staff|lindyhop\ voucher\ benefits\ provided\ to\ all\ staff|lindyhop\ voucher\ benefit\ provided\ to\ all\ employees|lindyhop\ voucher\ benefits\ provided\ to\ all\ employees|lindyhop\ voucher\ benefit\ on\ offer|lindyhop\ voucher\ benefits\ on\ offer|lindyhop\ voucher\ benefit\ after\ 30\ days|lindyhop\ voucher\ benefits\ after\ 30\ days|lindyhop\ voucher\ benefit\ after\ 60\ days|lindyhop\ voucher\ benefits\ after\ 60\ days|lindyhop\ voucher\ benefit\ after\ 90\ days|lindyhop\ voucher\ benefits\ after\ 90\ days|lindyhop\ voucher\ benefit\ after\ 3\ months|lindyhop\ voucher\ benefits\ after\ 3\ months|lindyhop\ voucher\ benefit\ after\ six\ months|lindyhop\ voucher\ benefits\ after\ six\ months|lindyhop\ voucher\ benefits\ worth\ \$500|lindyhop\ voucher\ benefits\ worth\ \$100|lindyhop\ voucher\ benefit\ valued\ at\ \$500|lindyhop\ voucher\ benefits\ valued\ at\ \$500|lindyhop\ voucher\ benefit\ worth\ 500|lindyhop\ voucher\ benefits\ worth\ 500|lindyhop\ voucher\ benefit\ worth\ 500\ dollars|lindyhop\ voucher\ benefits\ worth\ 500\ dollars|a\ lindyhop\ voucher\ benefit\ on\ offer|the\ lindyhop\ voucher\ benefit\ on\ offer|lindyhop﻿voucher﻿benefit|lindyhop﻿voucher﻿benefits|lindyhop\ voucher﻿benefit|lindyhop\ voucher﻿benefits|lindyhop﻿voucher\ benefit|plus\ a\ lindyhop\ voucher\ benefit|plus\ a\ lindyhop\ voucher\ benefits|plus\ a\ lindyhop\-voucher\-benefit|plus\ a\ lindyhop\-voucher\-benefits|also\ a\ lindyhop\ voucher\ benefit|also\ a\ lindyhop\ voucher\ benefits|also\ a\ lindyhop\-voucher\-benefit|also\ a\ lindyhop\-voucher\-benefits|plus\ the\ lindyhop\ voucher\ benefit|plus\ the\ lindyhop\ voucher\ benefits|plus\ the\ lindyhop\-voucher\-benefit|plus\ the\ lindyhop\-voucher\-benefits|also\ the\ lindyhop\ voucher\ benefit|also\ the\ lindyhop\ voucher\ benefits|also\ the\ lindyhop\-voucher\-benefit|also\ the\ lindyhop\-voucher\-benefits|plus\ lindyhop\-voucher\-benefit|plus\ lindyhop\-voucher\-benefits|also\ lindyhop\-voucher\-benefit|also\ lindyhop\-voucher\-benefits|lindyhop\ voucher\ benefit\ worth\ up\ to\ \$500|lindyhop\ voucher\ benefits\ worth\ up\ to\ \$500|lindyhop\ voucher\ benefit\ worth\ up\ to\ \$100|lindyhop\ voucher\ benefits\ worth\ up\ to\ \$100|lindyhop\ voucher\ benefit\ worth\ up\ to\ \$250|lindyhop\ voucher\ benefits\ worth\ up\ to\ \$250|lindyhop\ voucher\ benefit\ worth\ up\ to\ \$1000|lindyhop\ voucher\ benefits\ worth\ up\ to\ \$1000|lindyhop\ voucher\ benefit\ worth\ up\ to\ 500\ dollars|lindyhop\ voucher\ benefits\ worth\ up\ to\ 500\ dollars|lindyhop\ voucher\ benefit\ on\ offer\ now|lindyhop\ voucher\ benefits\ on\ offer\ now|lindyhop\ voucher\ benefit\ after\ three\ months|lindyhop\ voucher\ benefits\ after\ three\ months|lindyhop\ voucher\ benefit\ after\ 6\ months|lindyhop\ voucher\ benefits\ after\ 6\ months|lindyhop\ voucher\ benefit\ after\ one\ year|lindyhop\ voucher\ benefits\ after\ one\ year|lindyhop\ voucher\ benefit\ after\ 1\ year|lindyhop\ voucher\ benefits\ after\ 1\ year|lindyhop\ voucher\ benefit\ after\ 12\ months|lindyhop\ voucher\ benefits\ after\ 12\ months|lindyhop\ voucher\ benefit\ from\ day\ 1|lindyhop\ voucher\ benefits\ from\ day\ 1|lindyhop\ voucher\ benefit\ starting\ day\ one|lindyhop\ voucher\ benefits\ starting\ day\ one|lindyhop\ voucher\ benefit\ after\ 90\ days\ of\ employment|lindyhop\ voucher\ benefits\ after\ 90\ days\ of\ employment|lindyhop\ voucher\ benefit\ provided\ to\ all\ team\ members|lindyhop\ voucher\ benefits\ provided\ to\ all\ team\ members|lindyhop\ voucher\ benefits\ for\ all\ team\ members|a\ lindyhop\ voucher\ benefit\ worth\ \$500|the\ lindyhop\ voucher\ benefit\ worth\ \$500|a\ lindyhop\ voucher\ benefits\ on\ offer|the\ lindyhop\ voucher\ benefits\ on\ offer|a\ lindyhop\ voucher\ benefit\ on\ offer\ now|the\ lindyhop\ voucher\ benefit\ on\ offer\ now|plus\ a\ lindyhop\ voucher\ benefit\ program|also\ a\ lindyhop\ voucher\ benefit\ program|lindyhop\ voucher\ benefit\ program\ on\ offer|lindyhop\ voucher\ benefits\ program\ on\ offer|lindyhop\ voucher\ benefit\ perk\ on\ offer|lindyhop\ voucher\ benefits\ perk\ on\ offer|lindyhop\ voucher\ benefit\ etc|lindyhop\ voucher\ benefits\ etc|lindyhop\ voucher\ benefit\ etc\.|lindyhop\ voucher\ benefits\ etc\.|lindyhop\ voucher\ benefit\ provided!|lindyhop\ voucher\ benefits\ provided!|lindyhop\ voucher\ benefit\ as\ standard|lindyhop\ voucher\ benefits\ as\ standard|lindyhop\ voucher\ benefit\ included\ now|lindyhop\ voucher\ benefits\ included\ now|lindyhop\ voucher\ benefit\ included\ daily|lindyhop\ voucher\ benefits\ included\ daily|lindyhop\ voucher\ benefit\ included\ weekly|lindyhop\ voucher\ benefits\ included\ weekly|lindyhop\ voucher\ benefit\ included\ monthly|lindyhop\ voucher\ benefits\ included\ monthly|lindyhop\ voucher\ benefit\ included\ today|lindyhop\ voucher\ benefits\ included\ today|lindyhop\ voucher\ benefit\ provided\ now|lindyhop\ voucher\ benefits\ provided\ now|lindyhop\ voucher\ benefit\ provided\ daily|lindyhop\ voucher\ benefits\ provided\ daily|lindyhop\ voucher\ benefit\ provided\ today|lindyhop\ voucher\ benefits\ provided\ today|a\ lindyhop\ voucher\ benefit!|a\ lindyhop\ voucher\ benefits!|the\ lindyhop\ voucher\ benefit!|a\ lindyhop\ voucher\ benefit\ included\ now|the\ lindyhop\ voucher\ benefit\ included\ now|a\ lindyhop\ voucher\ benefit\ etc|the\ lindyhop\ voucher\ benefit\ etc|lindyhop\-voucher\-benefit\ etc|lindyhop\-voucher\-benefits\ etc|lindyhop\-voucher\-benefit\ included\ now|lindyhop\-voucher\-benefits\ included\ now|lindyhop\ voucher\ benefit\ upon\ hire|lindyhop\ voucher\ benefits\ upon\ hire|lindyhop\ voucher\ benefit\ on\ hire|lindyhop\ voucher\ benefits\ on\ hire|lindyhop\ voucher\ benefit\ at\ hire|lindyhop\ voucher\ benefits\ at\ hire|lindyhop\ voucher\ benefit\ upon\ hiring|lindyhop\ voucher\ benefits\ upon\ hiring|lindyhop\ voucher\ benefit\ when\ hired|lindyhop\ voucher\ benefits\ when\ hired|lindyhop\ voucher\ benefit\ after\ hiring|lindyhop\ voucher\ benefits\ after\ hiring|lindyhop\ voucher\ benefit\ upon\ starting|lindyhop\ voucher\ benefits\ upon\ starting|lindyhop\ voucher\ benefit\ on\ starting|lindyhop\ voucher\ benefits\ on\ starting|lindyhop\ voucher\ benefit\ upon\ joining\ us|lindyhop\ voucher\ benefits\ upon\ joining\ us|lindyhop\ voucher\ benefit\ upon\ employment|lindyhop\ voucher\ benefits\ upon\ employment|lindyhop\ voucher\ benefit\ on\ employment|lindyhop\ voucher\ benefits\ on\ employment|lindyhop\ voucher\ benefit\ from\ hire|lindyhop\ voucher\ benefits\ from\ hire|lindyhop\ voucher\ benefit\ upon\ onboarding|lindyhop\ voucher\ benefits\ upon\ onboarding|lindyhop\ voucher\ benefit\ after\ onboarding|lindyhop\ voucher\ benefits\ after\ onboarding|lindyhop\ voucher\ benefit\ upon\ acceptance|lindyhop\ voucher\ benefits\ upon\ acceptance|lindyhop\ voucher\ benefit\ on\ acceptance|lindyhop\ voucher\ benefits\ on\ acceptance|a\ lindyhop\ voucher\ benefit\ upon\ hire|the\ lindyhop\ voucher\ benefit\ upon\ hire|lindyhop\-voucher\-benefit\ upon\ hire|lindyhop\-voucher\-benefits\ upon\ hire|lindyhop\ voucher\ benefit\ effective\ immediately|lindyhop\ voucher\ benefits\ effective\ immediately|lindyhop\ voucher\ benefit\ effective\ on\ hire|lindyhop\ voucher\ benefits\ effective\ on\ hire|lindyhop\ voucher\ benefit\ effective\ upon\ hire|lindyhop\ voucher\ benefits\ effective\ upon\ hire|lindyhop\ voucher\ benefit\ starting\ immediately|lindyhop\ voucher\ benefits\ starting\ immediately|lindyhop\ voucher\ benefit\ available\ immediately|lindyhop\ voucher\ benefits\ available\ immediately|lindyhop\ voucher\ benefit\ from\ the\ start|lindyhop\ voucher\ benefits\ from\ the\ start|lindyhop\ voucher\ benefit\ right\ away|lindyhop\ voucher\ benefits\ right\ away|lindyhop\ voucher\ benefit\ on\ day\ one|lindyhop\ voucher\ benefits\ on\ day\ one|lindyhop\ voucher\ benefit\ from\ your\ first\ day|lindyhop\ voucher\ benefits\ from\ your\ first\ day|lindyhop\ voucher\ benefit\ on\ your\ first\ day|lindyhop\ voucher\ benefits\ on\ your\ first\ day|lindyhop\ voucher\ benefit\ from\ your\ start\ date|lindyhop\ voucher\ benefits\ from\ your\ start\ date|lindyhop\ voucher\ benefit\ on\ your\ start\ date|lindyhop\ voucher\ benefits\ on\ your\ start\ date|lindyhop\ voucher\ benefit\ upon\ your\ start\ date|lindyhop\ voucher\ benefits\ upon\ your\ start\ date|lindyhop\ voucher\ benefit\ effective\ day\ one|lindyhop\ voucher\ benefits\ effective\ day\ one|lindyhop\ voucher\ benefit\ starting\ day\ 1|lindyhop\ voucher\ benefits\ starting\ day\ 1|lindyhop\ voucher\ benefit\ from\ the\ first\ day|lindyhop\ voucher\ benefits\ from\ the\ first\ day|a\ lindyhop\ voucher\ benefit\ effective\ immediately|the\ lindyhop\ voucher\ benefit\ effective\ immediately|lindyhop\-voucher\-benefit\ effective\ immediately|lindyhop\-voucher\-benefits\ effective\ immediately)[.!)]?$/.test(x));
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
