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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m)).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:shuffleboard\ voucher\ benefit|shuffleboard\ voucher\ benefit\ program|shuffleboard\ voucher\ provided\ benefit|shuffleboard\ voucher\ allowance\ benefit|shuffleboard\ voucher\ stipend\ benefit|shuffleboard\ voucher\ coverage\ benefit|shuffleboard\ voucher\ benefit\ provided|employee\ shuffleboard\ voucher\ benefit|shuffleboard\ voucher\ benefits|shuffleboard\ voucher\ benefit\ included|shuffleboard\ voucher\ benefit\ package|includes\ shuffleboard\ voucher\ benefit|free\ shuffleboard\ voucher\ benefit|shuffleboard\ voucher\ benefit\-program|shuffleboard\-voucher\ benefit\-program|shuffleboard\ voucher\ benefit\ plan|shuffleboard\ voucher\ benefit\ offered|shuffleboard\ voucher\ benefits\ program|shuffleboard\ voucher\-benefit|shuffleboard\-voucher\ benefit|shuffleboard\-voucher\-benefit|shuffleboard\ voucher\-benefit\ program|shuffleboard\ voucher\ benefits\ package|employee\ shuffleboard\ voucher\ benefits|shuffleboard\ voucher\ benefits\ included|shuffleboard\-voucher\ benefits|shuffleboard\ voucher\ benefits\ plan|shuffleboard\ voucher\ benefits\ offered|includes\ shuffleboard\ voucher\ benefits|free\ shuffleboard\ voucher\ benefits|a\ shuffleboard\ voucher\ benefit|the\ shuffleboard\ voucher\ benefit|\(shuffleboard\ voucher\ benefit\)|shuffleboard\ voucher\ benefit\?|shuffleboard\ voucher\ benefit:|shuffleboard–voucher\ benefit|a\ shuffleboard\ voucher\ benefits|the\ shuffleboard\ voucher\ benefits|shuffleboard\ voucher\ benefit\ available|shuffleboard\ voucher\ benefits\ available|our\ shuffleboard\ voucher\ benefit|with\ shuffleboard\ voucher\ benefit|shuffleboard\ voucher–benefit|shuffleboard\ voucher\ benefit\ for\ staff|shuffleboard\ voucher\ benefits\ for\ staff|shuffleboard—voucher\ benefit|shuffleboard\ voucher—benefit|shuffleboard—voucher\ benefits|shuffleboard\ voucher—benefits|shuffleboard–voucher\ benefits|shuffleboard\ voucher–benefits|shuffleboard\ voucher\-benefits|shuffleboard\-voucher\-benefits|shuffleboard\ voucher\-benefits\ program|shuffleboard\-voucher\ benefits\ program|shuffleboard\ voucher\ benefit\ for\ all\ employees|shuffleboard\ voucher\ benefits\ for\ all\ employees|shuffleboard\-voucher\ benefit\ program|shuffleboard\-voucher\ benefit\ plan|shuffleboard\-voucher\ benefits\ plan|shuffleboard\ voucher\ benefit\ programs|shuffleboard\ voucher\ benefits\ programs|shuffleboard\ voucher\ benefits\-program|shuffleboard–voucher\ benefit\ program|shuffleboard—voucher\ benefit\ program|a\ shuffleboard\ voucher\ benefit\ program|the\ shuffleboard\ voucher\ benefit\ program|a\ shuffleboard\ voucher\ benefits\ program|shuffleboard–voucher–benefit|shuffleboard–voucher–benefits|shuffleboard—voucher—benefit|shuffleboard\ voucher\ benefit\ for\ team|shuffleboard\ voucher\ benefits\ for\ team|including\ shuffleboard\ voucher\ benefit|including\ shuffleboard\ voucher\ benefits|includes\ a\ shuffleboard\ voucher\ benefit|including\ a\ shuffleboard\ voucher\ benefit|your\ shuffleboard\ voucher\ benefit|shuffleboard\ voucher\ benefit\ packages|shuffleboard\ voucher\ benefit\ plans|shuffleboard\ voucher\ benefits\ packages|shuffleboard\ voucher\ benefits\ plans|shuffleboard\ voucher\ benefit\ for\ members|shuffleboard\ voucher\ benefit\ for\ workers|shuffleboard—voucher—benefits|shuffleboard\ voucher\ benefit\ program\ for\ employees|shuffleboard\ voucher\ benefits\ program\ for\ employees|shuffleboard\ voucher\ benefit\ plan\ for\ staff|shuffleboard\ voucher\ benefits\ plan\ for\ staff|shuffleboard\ voucher\ benefit\ program\ for\ staff|shuffleboard\ voucher\ benefit\ plan\ for\ employees|shuffleboard\ voucher\ benefits\ program\ for\ staff|shuffleboard\ voucher\ benefits\ plan\ for\ employees|shuffleboard\ voucher\ benefit\ for\ our\ staff|shuffleboard\ voucher\ benefits\ for\ our\ staff|shuffleboard\ voucher\ benefit\ for\ our\ team|shuffleboard\ voucher\ benefits\ for\ our\ team|shuffleboard\ voucher\ benefit\ for\ our\ employees|employee\ shuffleboard\ voucher\ benefit\ program|employee\ shuffleboard\ voucher\ benefits\ program|employee\ shuffleboard\ voucher\ benefit\ plan|employees\ shuffleboard\ voucher\ benefit\ program|staff\ shuffleboard\ voucher\ benefit\ program|monthly\ shuffleboard\ voucher\ benefit|monthly\ shuffleboard\ voucher\ benefits|monthly\ shuffleboard\ voucher\ benefit\ program|monthly\ shuffleboard\ voucher\ benefits\ program|monthly\ shuffleboard\ voucher\ benefit\ plan|monthly\ shuffleboard\ voucher\ benefits\ plan|free\ shuffleboard\ voucher\ benefit\ plan|free\ shuffleboard\ voucher\ benefits\ plan|free\ shuffleboard\ voucher\ benefit\ program|free\ shuffleboard\ voucher\ benefits\ program|shuffleboard\ voucher\ benefit\ plan\ provided|shuffleboard\ voucher\ benefits\ plan\ provided|shuffleboard\ voucher\ benefit\ program\ provided|shuffleboard\ voucher\ benefit\ package\ provided|our\ shuffleboard\ voucher\ benefits|shuffleboard\-voucher\ benefit\ for\ staff|shuffleboard\-voucher\ benefits\ for\ staff|shuffleboard\-voucher\ benefit\ for\ employees|shuffleboard\-voucher\ benefit\ for\ team|shuffleboard\-voucher\ benefit\ for\ all\ employees|shuffleboard\-voucher\ benefit\ for\ all\ staff|shuffleboard\ voucher\ benefit\ for\ contractors|shuffleboard\ voucher\ benefits\ for\ contractors|shuffleboard\ voucher\ benefit\ scheme|shuffleboard\ voucher\ benefits\ scheme|a\ shuffleboard\-voucher\-benefit|a\ shuffleboard\-voucher\ benefit|a\ shuffleboard\ voucher\-benefit|the\ shuffleboard\-voucher\-benefit|the\ shuffleboard\-voucher\ benefits|the\ shuffleboard\ voucher\-benefits|the\ shuffleboard\-voucher\-benefits|shuffleboard\-voucher\ benefits\ programs|shuffleboard\-voucher\-benefits\ programs|shuffleboard\ voucher\-benefits\ programs|annual\ shuffleboard\ voucher\ benefit|annual\ shuffleboard\ voucher\ benefits|annual\ shuffleboard\ voucher\ benefit\ program|annual\ shuffleboard\ voucher\ benefit\ plan|shuffleboard\ voucher\ benefit\ for\ interns|shuffleboard\ voucher\ benefits\ for\ interns|shuffleboard\ voucher\ benefit\ program\ for\ interns|generous\ shuffleboard\ voucher\ benefit|generous\ shuffleboard\ voucher\ benefits|shuffleboard\ voucher\ benefit\ for\ you|shuffleboard\ voucher\ benefits\ for\ you|with\ a\ shuffleboard\ voucher\ benefit|with\ a\ shuffleboard\ voucher\ benefits|shuffleboard\ voucher\ benefit\ program\ for\ team|shuffleboard\ voucher\ benefits\ program\ for\ team|shuffleboard\ voucher\ benefit\ plan\ for\ team|shuffleboard\ voucher\ benefits\ plan\ for\ team|shuffleboard\ voucher\ benefit\ program\ for\ the\ team|shuffleboard\ voucher\ benefit\ plan\ for\ the\ team|shuffleboard\ voucher\ benefit\ program\ for\ our\ team|shuffleboard\ voucher\ benefit\ plan\ for\ our\ team|shuffleboard\ voucher\ benefit\ package\ for\ team|shuffleboard\ voucher\ benefits\ package\ for\ team|shuffleboard\ voucher\ benefit\ programs\ for\ team|shuffleboard\ voucher\ benefit\ plans\ for\ team|shuffleboard\ voucher\ benefit\ for\ new\ hires|shuffleboard\ voucher\ benefits\ for\ new\ hires|shuffleboard\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ shuffleboard\ voucher\ benefit|quarterly\ shuffleboard\ voucher\ benefits|quarterly\ shuffleboard\ voucher\ benefit\ program|quarterly\ shuffleboard\ voucher\ benefit\ plan|shuffleboard\ vouchers\ benefit|shuffleboard\ vouchers\ benefits|shuffleboard\ voucher\ benefit\ monthly|shuffleboard\ voucher\ benefits\ monthly|wellness\ shuffleboard\ voucher\ benefit|shuffleboard\ voucher\ benefit\.\.\.|shuffleboard\ voucher\ benefit\ program\ for\ all\ employees|shuffleboard\ voucher\ benefit\ plan\ for\ all\ staff|shuffleboard\ voucher\ benefit\ package\ for\ employees|shuffleboard\ voucher\ benefit\ program\ for\ contractors|shuffleboard\ voucher\ benefit\ scheme\ for\ employees|shuffleboard\ voucher\ benefit\ for\ all\ team\ members|shuffleboard\ voucher\ benefit\ available\ for\ employees|shuffleboard\ voucher\ benefit\ included\ for\ staff|shuffleboard\ voucher\ benefit\ stipend|shuffleboard\ voucher\ benefit\ of\ \$100|shuffleboard\ voucher\ benefits\ program\ for\ all\ employees|shuffleboard\ voucher\ benefits\ plan\ for\ all\ staff|free\ weekly\ shuffleboard\ voucher\ benefit|free\ annual\ shuffleboard\ voucher\ benefit|weekly\ shuffleboard\ voucher\ benefit|weekly\ shuffleboard\ voucher\ benefits|daily\ shuffleboard\ voucher\ benefit|daily\ shuffleboard\ voucher\ benefits|generous\ shuffleboard\ voucher\ benefit\ program|generous\ shuffleboard\ voucher\ benefits\ program|generous\ shuffleboard\ voucher\ benefit\ plan|generous\ shuffleboard\ voucher\ benefit\ package|monthly\ shuffleboard\ voucher\ benefit\ package|monthly\ shuffleboard\ voucher\ benefits\ package|annual\ shuffleboard\ voucher\ benefit\ package|quarterly\ shuffleboard\ voucher\ benefit\ package|weekly\ shuffleboard\ voucher\ benefit\ package|monthly\ shuffleboard\ voucher\ stipend\ benefit|shuffleboard\ voucher\ benefit\ entitlement|shuffleboard\ voucher\ benefits\ entitlement|shuffleboard\ voucher\ benefit\ offer|shuffleboard\ voucher\ benefits\ offer|shuffleboard\ voucher\ benefit\ perk|shuffleboard\ voucher\ benefits\ perk|shuffleboard\ voucher\ benefit\ available\ for\ staff|shuffleboard\ voucher\ benefit\ \(included\)|shuffleboard\ voucher\ benefits\ \(included\)|free\ shuffleboard\ voucher\ benefit\ for\ staff|free\ shuffleboard\ voucher\ benefits\ for\ staff|free\ shuffleboard\ voucher\ benefit\ for\ employees|free\ shuffleboard\ voucher\ benefits\ for\ employees|free\ shuffleboard\ voucher\ benefit\ for\ team|free\ shuffleboard\ voucher\ benefit\ for\ all\ staff|free\ shuffleboard\ voucher\ benefit\ for\ our\ staff|free\ shuffleboard\ voucher\ benefit\ for\ our\ team|our\ shuffleboard\ voucher\ benefit\ program|our\ shuffleboard\ voucher\ benefits\ program|our\ shuffleboard\ voucher\ benefit\ plan|our\ shuffleboard\ voucher\ benefits\ plan|our\ shuffleboard\ voucher\ benefit\ package|our\ shuffleboard\ voucher\ benefits\ package|your\ shuffleboard\ voucher\ benefit\ program|your\ shuffleboard\ voucher\ benefit\ plan|shuffleboard\ voucher\ benefit\ for\ remote\ staff|shuffleboard\ voucher\ benefits\ for\ remote\ staff|shuffleboard\ voucher\ benefit\ for\ remote\ employees|shuffleboard\ voucher\ benefits\ for\ remote\ employees|shuffleboard\ voucher\ benefit\ for\ remote\ team|shuffleboard\ voucher\ benefit\ for\ remote\ workers|shuffleboard\ voucher\ benefit\ for\ remote\ team\ members|remote\ shuffleboard\ voucher\ benefit|remote\ shuffleboard\ voucher\ benefits|remote\ shuffleboard\ voucher\ benefit\ program|shuffleboard\ voucher\ benefit\ for\ hybrid\ staff|shuffleboard\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ shuffleboard\ voucher\ benefit|shuffleboard\ voucher\ benefit\ for\ on\-site\ staff|staff\ shuffleboard\ voucher\ benefit|staff\ shuffleboard\ voucher\ benefits|shuffleboard\ voucher\ benefit\ schemes|shuffleboard\ voucher\ benefits\ schemes|shuffleboard\ voucher\ benefit\ of\ \$50|shuffleboard\ voucher\ benefits\ of\ \$50|shuffleboard\ voucher\ benefit\ of\ \$25|shuffleboard\ voucher\ benefit\ of\ \$200|monthly\ free\ shuffleboard\ voucher\ benefits|free\ monthly\ shuffleboard\ voucher\ benefit\ program|with\ shuffleboard\ voucher\ benefits|with\ the\ shuffleboard\ voucher\ benefit|with\ the\ shuffleboard\ voucher\ benefits|our\ shuffleboard\ voucher\ benefit\ for\ staff|our\ shuffleboard\ voucher\ benefits\ for\ staff|our\ shuffleboard\ voucher\ benefit\ for\ employees|our\ shuffleboard\ voucher\ benefit\ for\ team|your\ shuffleboard\ voucher\ benefit\ for\ staff|shuffleboard\ voucher\ benefits\ provided|shuffleboard\ voucher\ benefit\ provided\ for\ staff|weekly\ shuffleboard\ voucher\ benefit\ program|weekly\ shuffleboard\ voucher\ benefits\ program|weekly\ shuffleboard\ voucher\ benefit\ plan|daily\ shuffleboard\ voucher\ benefit\ program|shuffleboard\ voucher\ benefit\ for\ part\-timers|shuffleboard\ voucher\ benefits\ for\ part\-timers|shuffleboard\ voucher\ benefit\ for\ part\-time\ staff|shuffleboard\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ shuffleboard\ voucher\ benefit|complimentary\ shuffleboard\ voucher\ benefits|shuffleboard\ voucher\ benefit\ for\ vendors|shuffleboard\ voucher\ benefits\ for\ vendors|shuffleboard\ voucher\ benefit\ onsite|shuffleboard\ voucher\ benefits\ onsite|shuffleboard\ voucher\ benefit\ on\-site|shuffleboard\ voucher\ benefit\ for\ seasonal\ staff|shuffleboard\ voucher\ benefits\ for\ seasonal\ staff|shuffleboard\ voucher\ benefit\ for\ temporary\ staff|shuffleboard\ voucher\ benefits\ for\ temporary\ staff|shuffleboard\ voucher\ benefit\ for\ contract\ staff|shuffleboard\ voucher\ benefits\ for\ contract\ staff|shuffleboard\ voucher\ benefits\ for\ on\-site\ staff|shuffleboard\ voucher\ benefits\ for\ on\-site\ employees|shuffleboard\ voucher\ benefits\ for\ hybrid\ staff|shuffleboard\ voucher\ benefits\ for\ hybrid\ employees|shuffleboard\ voucher\ benefit\ for\ hybrid\ team|shuffleboard\ voucher\ benefits\ for\ hybrid\ team|shuffleboard\ voucher\ benefits\ for\ remote\ workers|shuffleboard\ voucher\ benefit\ for\ on\-site\ team|shuffleboard\ voucher\ benefits\ for\ on\-site\ team|shuffleboard\ voucher\ benefit\ for\ on\-site\ workers|shuffleboard\ voucher\ benefits\ for\ on\-site\ workers|shuffleboard\ voucher\ benefit\ included\ for\ everyone|shuffleboard\ voucher\ benefits\ included\ for\ everyone|shuffleboard\ voucher\ benefit\ \(free\)|shuffleboard\ voucher\ benefits\ \(free\)|shuffleboard\ voucher\ benefit\ for\ seasonal\ employees|shuffleboard\ voucher\ benefit\ for\ temporary\ employees|seasonal\ shuffleboard\ voucher\ benefit|temporary\ shuffleboard\ voucher\ benefit|shuffleboard\ voucher\ benefit\ for\ seasonal\ workers|shuffleboard\ voucher\ benefits\ for\ seasonal\ workers|shuffleboard\ voucher\ benefit\ for\ contract\ workers|shuffleboard\ voucher\ benefits\ for\ contract\ workers|shuffleboard\ voucher\ benefit\ for\ hybrid\ workers|shuffleboard\ voucher\ benefits\ for\ hybrid\ workers|shuffleboard\ voucher\ benefit\ for\ all\ workers|shuffleboard\ voucher\ benefits\ for\ all\ workers|shuffleboard\ voucher\ benefit\ options|shuffleboard\ voucher\ benefits\ options|shuffleboard\ voucher\ benefit\ option|shuffleboard\ voucher\ benefit\ for\ volunteers|shuffleboard\ voucher\ benefits\ for\ volunteers|shuffleboard\ voucher\ benefits\?|shuffleboard\ voucher\ benefits:|shuffleboard\ voucher\ benefits\.|shuffleboard\ voucher\ benefits!|shuffleboard\ voucher\ benefits\)|shuffleboard\ voucher\ benefit\ included\ for\ all|employees\ shuffleboard\ voucher\ benefit|employees\ shuffleboard\ voucher\ benefits|a\ shuffleboard\ voucher\ benefit\ for\ employees|a\ shuffleboard\ voucher\ benefit\ for\ staff|the\ shuffleboard\ voucher\ benefit\ for\ employees|the\ shuffleboard\ voucher\ benefit\ for\ staff|shuffleboard\ voucher\ benefit\ for\ the\ whole\ team|shuffleboard\ voucher\ benefits\ for\ the\ whole\ team|shuffleboard\ voucher\ benefit\ for\ everybody|shuffleboard\ voucher\ benefits\ for\ everybody|paid\ shuffleboard\ voucher\ benefit|paid\ shuffleboard\ voucher\ benefits|shuffleboard\ voucher\ benefit\ reimbursement|shuffleboard\ voucher\ benefits\ reimbursement|shuffleboard\ voucher\ benefit\ for\ new\ staff|shuffleboard\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ shuffleboard\ voucher\ benefit|includes\ generous\ shuffleboard\ voucher\ benefit|shuffleboard\ voucher\ benefit\ for\ new\ employees|shuffleboard\ voucher\ benefits\ for\ new\ employees|shuffleboard\ voucher\ benefit\ for\ all|shuffleboard\ voucher\ benefits\ for\ all|shuffleboard\ voucher\ benefit\ for\ the\ staff|shuffleboard\ voucher\ benefits\ for\ the\ staff|shuffleboard\ voucher\ benefit\ for\ the\ employees|shuffleboard\ voucher\ benefits\ for\ the\ employees|shuffleboard\ voucher\ benefit\ for\ people|shuffleboard\ voucher\ benefits\ for\ people|shuffleboard\ voucher\ benefit\ for\ the\ office|shuffleboard\ voucher\ benefits\ for\ the\ office|offers\ shuffleboard\ voucher\ benefit|offers\ shuffleboard\ voucher\ benefits|shuffleboard\ voucher\ benefit\ at\ no\ cost|shuffleboard\ voucher\ benefits\ at\ no\ cost|shuffleboard\ voucher\ benefit\ annually|shuffleboard\ voucher\ benefits\ annually|shuffleboard\ voucher\ benefit\ yearly|shuffleboard\ voucher\ benefits\ yearly|shuffleboard\ voucher\ benefit\ for\ staff\ members|shuffleboard\ voucher\ benefits\ for\ staff\ members|shuffleboard\ voucher\ benefit\ of\ \$75|shuffleboard\ voucher\ benefit\ of\ \$150|shuffleboard\ voucher\ benefit\ of\ \$1000|yearly\ shuffleboard\ voucher\ benefit|yearly\ shuffleboard\ voucher\ benefits|we\ offer\ a\ shuffleboard\ voucher\ benefit|we\ offer\ shuffleboard\ voucher\ benefit|shuffleboard\ voucher\ benefit\ applies|shuffleboard\ voucher\ benefits\ apply|shuffleboard\ voucher\ benefit\ eligibility|shuffleboard\ voucher\ benefits\ eligibility|shuffleboard\ voucher\ benefit\ for\ freelancers|shuffleboard\ voucher\ benefits\ for\ freelancers|shuffleboard\ voucher\ benefit\ for\ gig\ workers|shuffleboard\ voucher\ benefit\ for\ shift\ workers|shuffleboard\ voucher\ benefit\ for\ night\ staff|shuffleboard\ voucher\ benefit\ for\ weekend\ staff|shuffleboard\ voucher\ benefit\ for\ hourly\ staff|shuffleboard\ voucher\ benefit\ for\ managers|shuffleboard\ voucher\ benefit\ for\ directors|shuffleboard\ voucher\ benefit\ for\ drivers|shuffleboard\ voucher\ benefit\ for\ nurses|shuffleboard\ voucher\ benefit\ for\ trainees|shuffleboard\ voucher\ benefit\ for\ part\-time\ workers|shuffleboard\ voucher\ benefits\ for\ part\-time\ workers|shuffleboard\ voucher\ benefit\ for\ full\-time\ workers|shuffleboard\ voucher\ benefits\ for\ full\-time\ workers|shuffleboard\ voucher\ benefit\ for\ our\ contractors|shuffleboard\ voucher\ benefits\ for\ our\ contractors|shuffleboard\ voucher\ benefit\ of\ \$250|shuffleboard\ voucher\ benefit\ of\ \$300|shuffleboard\ voucher\ benefit\ worth\ \$100|shuffleboard\ voucher\ benefit\ worth\ \$500|shuffleboard\ voucher\ benefit\ up\ to\ \$100|shuffleboard\ voucher\ benefits\ up\ to\ \$100|shuffleboard\ voucher\ benefit\ \(monthly\)|shuffleboard\ voucher\ benefits\ \(monthly\)|shuffleboard\ voucher\ benefit\ \(remote\)|shuffleboard\ voucher\ benefit\ \(for\ employees\)|shuffleboard\ voucher\ benefit\ for\ everyone|shuffleboard\ voucher\ benefits\ for\ everyone|shuffleboard\ voucher\ benefit\ subsidy|shuffleboard\ voucher\ benefit\ discount|shuffleboard\ voucher\ benefit\ voucher|subsidized\ shuffleboard\ voucher\ benefit|subsidized\ shuffleboard\ voucher\ benefits|company\ shuffleboard\ voucher\ benefit|company\ shuffleboard\ voucher\ benefits|shuffleboard\ voucher\ benefit\ –\ program|shuffleboard\ voucher\ benefit\ –\ included|shuffleboard\ voucher\ benefit!!|shuffleboard\ voucher\ benefits!!|shuffleboard\ voucher\ benefit!\?|shuffleboard\ voucher\ benefit\ for\ students|shuffleboard\ voucher\ benefits\ for\ students|shuffleboard\ voucher\ benefit\ for\ learners|shuffleboard\ voucher\ benefits\ for\ learners|shuffleboard\ voucher\ benefit\ for\ pupils|shuffleboard\ voucher\ benefit\ for\ teachers|shuffleboard\ voucher\ benefit\ for\ parents|shuffleboard\ voucher\ benefit\ for\ graduates|shuffleboard\ voucher\ benefit\ for\ alumni|shuffleboard\ voucher\ benefit\ for\ a\ student|student\ shuffleboard\ voucher\ benefit|student\ shuffleboard\ voucher\ benefits|shuffleboard\ voucher\ benefit\ credit|shuffleboard\ voucher\ benefits\ credit|shuffleboard\ voucher\ benefit\ credits|shuffleboard\ voucher\ benefit\ worth\ \$250|shuffleboard\ voucher\ benefits\ worth\ \$250|shuffleboard\ voucher\ benefit\ worth\ \$50|shuffleboard\ voucher\ benefit\ worth\ \$200|shuffleboard\ voucher\ benefit\ worth\ \$75|shuffleboard\ voucher\ benefit\ worth\ \$150|shuffleboard\ voucher\ benefit\ of\ \$500|shuffleboard\ voucher\ benefits\ of\ \$500|shuffleboard\ voucher\ benefit\ up\ to\ \$250|shuffleboard\ voucher\ benefits\ up\ to\ \$250|shuffleboard\ voucher\ benefit\ allowance|shuffleboard\ voucher\ benefits\ allowance|shuffleboard\ voucher\ benefit\ cashback|shuffleboard\ voucher\ benefit\ rebate|shuffleboard\ voucher\ benefit\ refund|shuffleboard\ voucher\ benefit\-programs|shuffleboard\ voucher\ benefits\-programs|shuffleboard\ voucher\ benefit\-plans|shuffleboard\ voucher\ benefit\-packages|shuffleboard\ voucher\ benefit–program|shuffleboard\ voucher\ benefit–programs|shuffleboard\ voucher\ benefit–plan|shuffleboard\ voucher\ benefit–plans|shuffleboard\ voucher\ benefit–package|shuffleboard\ voucher\ benefit–packages|shuffleboard\ voucher\ benefits–program|shuffleboard\ voucher\ benefits–programs|shuffleboard\ voucher\ benefit—program|shuffleboard\ voucher\ benefit—programs|shuffleboard\ voucher\ benefit—plan|shuffleboard\ voucher\ benefit—package|shuffleboard\ voucher\ benefit\ \(staff\)|shuffleboard\ voucher\ benefits\ \(staff\)|shuffleboard\ voucher\ benefit\ \(employees\)|shuffleboard\ voucher\ benefit\ \(team\)|shuffleboard\ voucher\ benefit\ \(all\ staff\)|shuffleboard\ voucher\ benefit\ \(everyone\)|shuffleboard\ voucher\ benefit\ \(for\ staff\)|no\ shuffleboard\ voucher\ benefit|no\ shuffleboard\ voucher\ benefits|shuffleboard\ voucher\ benefit\ policy|shuffleboard\ voucher\ benefits\ policy|shuffleboard\ voucher\ benefit\ policies|shuffleboard\ voucher\ benefit\ for\ colleagues|shuffleboard\ voucher\ benefits\ for\ colleagues|shuffleboard\ voucher\ benefit\ for\ teammates|shuffleboard\ voucher\ benefits\ for\ teammates|shuffleboard\ voucher\ benefit\ for\ personnel|shuffleboard\ voucher\ benefits\ for\ personnel|shuffleboard\ voucher\ benefits–plan|shuffleboard\ voucher\ benefits–plans|shuffleboard\ voucher\ benefits–package|shuffleboard\ voucher\ benefits–packages|shuffleboard\ voucher\ benefits—program|shuffleboard\ voucher\ benefits—programs|shuffleboard\ voucher\ benefits—plan|shuffleboard\ voucher\ benefits—plans|shuffleboard\ voucher\ benefits—package|shuffleboard\ voucher\ benefits—packages|shuffleboard\ voucher\ benefit—plans|shuffleboard\ voucher\ benefit—packages|shuffleboard\ voucher\ benefit\-perk|shuffleboard\ voucher\ benefit\-perks|shuffleboard\ voucher\ benefits\-perk|shuffleboard\ voucher\ benefit\-scheme|shuffleboard\ voucher\ benefit\-schemes|shuffleboard\ voucher\ benefit\-option|shuffleboard\ voucher\ benefit\-options|shuffleboard\ voucher\ benefit\-policy|shuffleboard\ voucher\ benefit\-policies|shuffleboard\ voucher\ benefit\-entitlement|shuffleboard\ voucher\ benefit\-reimbursement|shuffleboard\ voucher\ benefit\-stipend|shuffleboard\ voucher\ benefit\-allowance|a\ shuffleboard\ voucher\ benefit\ plan|a\ shuffleboard\ voucher\ benefit\ plans|a\ shuffleboard\ voucher\ benefit\ package|a\ shuffleboard\ voucher\ benefit\ packages|a\ shuffleboard\ voucher\ benefits\ plan|a\ shuffleboard\ voucher\ benefits\ package|a\ shuffleboard\ voucher\ benefit\ perk|a\ shuffleboard\ voucher\ benefit\ scheme|a\ shuffleboard\ voucher\ benefit\ policy|the\ shuffleboard\ voucher\ benefit\ plan|the\ shuffleboard\ voucher\ benefit\ package|the\ shuffleboard\ voucher\ benefits\ plan|the\ shuffleboard\ voucher\ benefits\ package|the\ shuffleboard\ voucher\ benefit\ perk|the\ shuffleboard\ voucher\ benefit\ scheme|shuffleboard\ voucher\ benefit\ today|shuffleboard\ voucher\ benefits\ today|shuffleboard\ voucher\ benefit\ now|shuffleboard\ voucher\ benefits\ now|shuffleboard\ voucher\ benefit\ plan\ today|shuffleboard\ voucher\ benefit\ program\ today|shuffleboard\ voucher\ benefit\ of\ \$400|shuffleboard\ voucher\ benefits\ of\ \$400|shuffleboard\ voucher\ benefit\ worth\ \$400|shuffleboard\ voucher\ benefits\ worth\ \$400|shuffleboard\ voucher\ benefit\ up\ to\ \$400|shuffleboard\ voucher\ benefits\ up\ to\ \$400|shuffleboard\ voucher\ benefit\ of\ \$600|shuffleboard\ voucher\ benefits\ of\ \$600|shuffleboard\ voucher\ benefit\ worth\ \$600|shuffleboard\ voucher\ benefits\ worth\ \$600|shuffleboard\ voucher\ benefit\ up\ to\ \$600|shuffleboard\ voucher\ benefits\ up\ to\ \$600|shuffleboard\ voucher\ benefit\ of\ \$800|shuffleboard\ voucher\ benefits\ of\ \$800|shuffleboard\ voucher\ benefit\ worth\ \$800|shuffleboard\ voucher\ benefits\ worth\ \$800|shuffleboard\ voucher\ benefit\ up\ to\ \$800|shuffleboard\ voucher\ benefits\ up\ to\ \$800|shuffleboard\ voucher\ benefit\ for\ dads|shuffleboard\ voucher\ benefits\ for\ dads|shuffleboard\ voucher\ benefit\ for\ fathers|shuffleboard\ voucher\ benefits\ for\ fathers|shuffleboard\ voucher\ benefits\ for\ parents|shuffleboard\ voucher\ benefit\ for\ crew|shuffleboard\ voucher\ benefits\ for\ crew|shuffleboard\ voucher\ benefit\ for\ aides|shuffleboard\ voucher\ benefits\ for\ aides|shuffleboard\ voucher\ benefit\ for\ temps|shuffleboard\ voucher\ benefits\ for\ temps|shuffleboard\ voucher\ benefit\ for\ helpers|shuffleboard\ voucher\ benefits\ for\ helpers|shuffleboard\ voucher\ benefit\ for\ apprentices|shuffleboard\ voucher\ benefits\ for\ apprentices|shuffleboard\ voucher\ benefit\ for\ applicants|shuffleboard\ voucher\ benefits\ for\ applicants|shuffleboard\ voucher\ benefit\ for\ candidates|shuffleboard\ voucher\ benefits\ for\ candidates|shuffleboard\ voucher\ benefit\ for\ executives|shuffleboard\ voucher\ benefits\ for\ executives|shuffleboard\ voucher\ benefit\ bonus|shuffleboard\ voucher\ benefits\ bonus|shuffleboard\ voucher\ benefit\ grant|shuffleboard\ voucher\ benefits\ grant|shuffleboard\ voucher\ benefit\ points|shuffleboard\ voucher\ benefits\ points|shuffleboard\ voucher\ benefit\ reward|shuffleboard\ voucher\ benefits\ reward|shuffleboard\ voucher\ benefit\ coverage|shuffleboard\ voucher\ benefits\ coverage|shuffleboard\ voucher\ benefit\ fund|shuffleboard\ voucher\ benefits\ fund|shuffleboard\ voucher\ benefit\ support|shuffleboard\ voucher\ benefits\ support|additional\ shuffleboard\ voucher\ benefit|additional\ shuffleboard\ voucher\ benefits|extra\ shuffleboard\ voucher\ benefit|extra\ shuffleboard\ voucher\ benefits|shuffleboard\ voucher\ benefit\ \$400|shuffleboard\ voucher\ benefits\ \$400|shuffleboard\ voucher\ benefit\ \$600|shuffleboard\ voucher\ benefits\ \$600|shuffleboard\ voucher\ benefit\ \$800|shuffleboard\ voucher\ benefits\ \$800|shuffleboard\ voucher\ benefit\ \$900|shuffleboard\ voucher\ benefits\ \$900|shuffleboard\ voucher\ benefit\ of\ \$900|shuffleboard\ voucher\ benefits\ of\ \$900|shuffleboard\ voucher\ benefit\ worth\ \$900|shuffleboard\ voucher\ benefits\ worth\ \$900|shuffleboard\ voucher\ benefit\ up\ to\ \$900|shuffleboard\ voucher\ benefits\ up\ to\ \$900|shuffleboard\ voucher\ benefit\ for\ moms|shuffleboard\ voucher\ benefits\ for\ moms|shuffleboard\ voucher\ benefit\ for\ mothers|shuffleboard\ voucher\ benefits\ for\ mothers|shuffleboard\ voucher\ benefit\ for\ kids|shuffleboard\ voucher\ benefits\ for\ kids|shuffleboard\ voucher\ benefit\ for\ children|shuffleboard\ voucher\ benefits\ for\ children|shuffleboard\ voucher\ benefit\ for\ seniors|shuffleboard\ voucher\ benefits\ for\ seniors|shuffleboard\ voucher\ benefit\ for\ retirees|shuffleboard\ voucher\ benefits\ for\ retirees|shuffleboard\ voucher\ benefit\ for\ veterans|shuffleboard\ voucher\ benefits\ for\ veterans|shuffleboard\ voucher\ benefit\ for\ spouses|shuffleboard\ voucher\ benefits\ for\ spouses|shuffleboard\ voucher\ benefit\ for\ partners|shuffleboard\ voucher\ benefits\ for\ partners|shuffleboard\ voucher\ benefit\ for\ families|shuffleboard\ voucher\ benefits\ for\ families|shuffleboard\ voucher\ benefit\ for\ dependents|shuffleboard\ voucher\ benefits\ for\ dependents|shuffleboard\ voucher\ benefit\ card|shuffleboard\ voucher\ benefits\ card|shuffleboard\ voucher\ benefit\ pass|shuffleboard\ voucher\ benefits\ pass|shuffleboard\ voucher\ benefit\ access|shuffleboard\ voucher\ benefits\ access|shuffleboard\ voucher\ benefit\ entry|shuffleboard\ voucher\ benefits\ entry|shuffleboard\ voucher\ benefit\ \$1000|shuffleboard\ voucher\ benefits\ \$1000|shuffleboard\ voucher\ benefit\ worth\ \$1000|shuffleboard\ voucher\ benefits\ worth\ \$1000|shuffleboard\ voucher\ benefit\ up\ to\ \$1000|shuffleboard\ voucher\ benefits\ up\ to\ \$1000|shuffleboard\ voucher\ benefit\ \$125|shuffleboard\ voucher\ benefits\ \$125|shuffleboard\ voucher\ benefit\ \$175|shuffleboard\ voucher\ benefits\ \$175|shuffleboard\ voucher\ benefit\ for\ grandparents|shuffleboard\ voucher\ benefits\ for\ grandparents|shuffleboard\ voucher\ benefit\ for\ toddlers|shuffleboard\ voucher\ benefits\ for\ toddlers|shuffleboard\ voucher\ benefit\ for\ infants|shuffleboard\ voucher\ benefits\ for\ infants|shuffleboard\ voucher\ benefit\ for\ babies|shuffleboard\ voucher\ benefits\ for\ babies|shuffleboard\ voucher\ benefit\ for\ teens|shuffleboard\ voucher\ benefits\ for\ teens|shuffleboard\ voucher\ benefit\ for\ teenagers|shuffleboard\ voucher\ benefits\ for\ teenagers|shuffleboard\ voucher\ benefit\ for\ adults|shuffleboard\ voucher\ benefits\ for\ adults|shuffleboard\ voucher\ benefit\ for\ women|shuffleboard\ voucher\ benefits\ for\ women|shuffleboard\ voucher\ benefit\ for\ men|shuffleboard\ voucher\ benefits\ for\ men|shuffleboard\ voucher\ benefit\ for\ girls|shuffleboard\ voucher\ benefits\ for\ girls|shuffleboard\ voucher\ benefit\ for\ boys|shuffleboard\ voucher\ benefits\ for\ boys|shuffleboard\ voucher\ benefit\ ticket|shuffleboard\ voucher\ benefits\ ticket|shuffleboard\ voucher\ benefits\ voucher|shuffleboard\ voucher\ benefit\ membership|shuffleboard\ voucher\ benefits\ membership|shuffleboard\ voucher\ benefit\ subscription|shuffleboard\ voucher\ benefits\ subscription|shuffleboard\ voucher\ benefit\ \$1500|shuffleboard\ voucher\ benefits\ \$1500|shuffleboard\ voucher\ benefit\ worth\ \$1500|shuffleboard\ voucher\ benefits\ worth\ \$1500|shuffleboard\ voucher\ benefit\ up\ to\ \$1500|shuffleboard\ voucher\ benefits\ up\ to\ \$1500|shuffleboard\ voucher\ benefit\ \$225|shuffleboard\ voucher\ benefits\ \$225|shuffleboard\ voucher\ benefit\ \$275|shuffleboard\ voucher\ benefits\ \$275|shuffleboard\ voucher\ benefit\ is\ included|shuffleboard\ voucher\ benefits\ are\ included|shuffleboard\ voucher\ benefit\ is\ provided|shuffleboard\ voucher\ benefits\ are\ provided|shuffleboard\ voucher\ benefit\ \-\ included|shuffleboard\ voucher\ benefits\ \-\ included|shuffleboard\ voucher\ benefit\ \-\ provided|shuffleboard\ voucher\ benefits\ \-\ provided|a\ monthly\ shuffleboard\ voucher\ benefit|a\ monthly\ shuffleboard\ voucher\ benefits|the\ monthly\ shuffleboard\ voucher\ benefit|shuffleboard\ voucher\ benefit\ per\ month|shuffleboard\ voucher\ benefits\ per\ month|shuffleboard\ voucher\ benefit\ per\ year|shuffleboard\ voucher\ benefits\ per\ year|shuffleboard\ voucher\ benefit\ \(worth\ \$100\)|shuffleboard\ voucher\ benefits\ \(worth\ \$100\)|shuffleboard\ voucher\ benefit\ \&\ more|shuffleboard\ voucher\ benefits\ \&\ more|shuffleboard\ voucher\ benefit\ from\ day\ one|shuffleboard\ voucher\ benefits\ from\ day\ one|shuffleboard\ voucher\ benefit\ for\ every\ employee|shuffleboard\ voucher\ benefits\ for\ every\ employee|shuffleboard\ voucher\ benefit\ for\ each\ employee|shuffleboard\ voucher\ benefits\ for\ each\ employee|shuffleboard\ voucher\ benefit\ for\ every\ worker|shuffleboard\ voucher\ benefits\ for\ every\ worker|shuffleboard\ voucher\ benefit\ for\ each\ worker|shuffleboard\ voucher\ benefits\ for\ each\ worker|shuffleboard\ voucher\ benefit\ for\ employee|shuffleboard\ voucher\ benefits\ for\ employee|shuffleboard\ voucher\ benefit\ for\ worker|shuffleboard\ voucher\ benefits\ for\ worker|shuffleboard\ voucher\ benefit\ for\ all\ the\ staff|shuffleboard\ voucher\ benefits\ for\ all\ the\ staff|shuffleboard\ voucher\ benefit\ for\ all\ the\ employees|shuffleboard\ voucher\ benefits\ for\ all\ the\ employees|shuffleboard\ voucher\ benefit\ perks|shuffleboard\ voucher\ benefits\ perks|shuffleboard\ voucher\ benefit\ weekly|shuffleboard\ voucher\ benefits\ weekly|shuffleboard\ voucher\ benefit\ \$700|shuffleboard\ voucher\ benefits\ \$700|shuffleboard\ voucher\ benefit\ \$500|shuffleboard\ voucher\ benefits\ \$500|shuffleboard\ voucher\ benefit\ worth\ \$950|shuffleboard\ voucher\ benefits\ worth\ \$950|shuffleboard\ voucher\ benefit\ worth\ \$700|shuffleboard\ voucher\ benefits\ worth\ \$700|shuffleboard\ voucher\ benefit\ up\ to\ \$700|shuffleboard\ voucher\ benefits\ up\ to\ \$700|shuffleboard\ voucher\ benefit\ for\ sons|shuffleboard\ voucher\ benefits\ for\ sons|shuffleboard\ voucher\ benefit\ for\ daughters|shuffleboard\ voucher\ benefits\ for\ daughters|shuffleboard\ voucher\ benefit\ for\ siblings|shuffleboard\ voucher\ benefits\ for\ siblings|shuffleboard\ voucher\ benefit\ for\ brothers|shuffleboard\ voucher\ benefits\ for\ brothers|shuffleboard\ voucher\ benefit\ for\ sisters|shuffleboard\ voucher\ benefits\ for\ sisters|shuffleboard\ voucher\ benefit\ for\ husbands|shuffleboard\ voucher\ benefits\ for\ husbands|shuffleboard\ voucher\ benefit\ for\ wives|shuffleboard\ voucher\ benefits\ for\ wives|shuffleboard\ voucher\ benefit\ for\ grandchildren|shuffleboard\ voucher\ benefits\ for\ grandchildren|shuffleboard\ voucher\ benefit\ for\ nieces|shuffleboard\ voucher\ benefits\ for\ nieces|shuffleboard\ voucher\ benefit\ for\ nephews|shuffleboard\ voucher\ benefits\ for\ nephews|shuffleboard\ voucher\ benefit\ for\ uncles|shuffleboard\ voucher\ benefits\ for\ uncles|shuffleboard\ voucher\ benefit\ for\ aunts|shuffleboard\ voucher\ benefits\ for\ aunts|shuffleboard\ voucher\ benefit\ for\ cousins|shuffleboard\ voucher\ benefits\ for\ cousins|shuffleboard\ voucher\ benefit\ wallet|shuffleboard\ voucher\ benefits\ wallet|shuffleboard\ voucher\ benefit\ gift|shuffleboard\ voucher\ benefits\ gift|shuffleboard\ voucher\ benefit\ coupon|shuffleboard\ voucher\ benefits\ coupon|shuffleboard\ voucher\ benefit\ deal|shuffleboard\ voucher\ benefits\ deal|shuffleboard\ voucher\ benefit\ credit\ card|shuffleboard\ voucher\ benefits\ credit\ card|shuffleboard\ voucher\ benefit\ gift\ card|shuffleboard\ voucher\ benefits\ gift\ card|shuffleboard\ voucher\ benefit\ \$2000|shuffleboard\ voucher\ benefits\ \$2000|shuffleboard\ voucher\ benefit\ worth\ \$2000|shuffleboard\ voucher\ benefits\ worth\ \$2000|shuffleboard\ voucher\ benefit\ up\ to\ \$2000|shuffleboard\ voucher\ benefits\ up\ to\ \$2000|shuffleboard\ voucher\ benefit\ \$325|shuffleboard\ voucher\ benefits\ \$325|shuffleboard\ voucher\ benefit\ \$375|shuffleboard\ voucher\ benefits\ \$375|shuffleboard\ voucher\ benefit…|shuffleboard\ voucher\ benefits…|shuffleboard\ voucher\ benefit\ …|shuffleboard\ voucher\ benefits\ …|shuffleboard\ voucher\ benefit\-|shuffleboard\ voucher\ benefits\-|shuffleboard\ voucher\ benefit\ \-|shuffleboard\ voucher\ benefits\ \-|shuffleboard\ voucher\ benefit–|shuffleboard\ voucher\ benefits–|shuffleboard\ voucher\ benefit—|shuffleboard\ voucher\ benefits—|shuffleboard\ voucher\ benefit\ wallet\ for\ employees|shuffleboard\ voucher\ benefits\ wallet\ for\ employees|shuffleboard\ voucher\ benefit\ wallet\ for\ staff|shuffleboard\ voucher\ benefits\ wallet\ for\ staff|shuffleboard\ voucher\ benefit\ for\ in\-laws|shuffleboard\ voucher\ benefits\ for\ in\-laws|shuffleboard\ voucher\ benefit\ for\ stepchildren|shuffleboard\ voucher\ benefits\ for\ stepchildren|shuffleboard\ voucher\ benefit\ for\ stepkids|shuffleboard\ voucher\ benefits\ for\ stepkids|shuffleboard\ voucher\ benefit\ for\ foster\ children|shuffleboard\ voucher\ benefits\ for\ foster\ children|shuffleboard\ voucher\ benefit\ for\ adopted\ children|shuffleboard\ voucher\ benefits\ for\ adopted\ children|shuffleboard\ voucher\ benefit\ for\ godchildren|shuffleboard\ voucher\ benefits\ for\ godchildren|shuffleboard\ voucher\ benefit\ for\ grandsons|shuffleboard\ voucher\ benefits\ for\ grandsons|shuffleboard\ voucher\ benefit\ for\ granddaughters|shuffleboard\ voucher\ benefits\ for\ granddaughters|shuffleboard\ voucher\ benefit\ for\ great\-grandchildren|shuffleboard\ voucher\ benefits\ for\ great\-grandchildren|shuffleboard\ voucher\ benefit\ for\ parents\-in\-law|shuffleboard\ voucher\ benefits\ for\ parents\-in\-law|shuffleboard\ voucher\ benefit\ for\ mothers\-in\-law|shuffleboard\ voucher\ benefits\ for\ mothers\-in\-law|shuffleboard\ voucher\ benefit\ for\ fathers\-in\-law|shuffleboard\ voucher\ benefits\ for\ fathers\-in\-law|shuffleboard\ voucher\ benefit\ for\ sisters\-in\-law|shuffleboard\ voucher\ benefits\ for\ sisters\-in\-law|shuffleboard\ voucher\ benefit\ for\ brothers\-in\-law|shuffleboard\ voucher\ benefits\ for\ brothers\-in\-law|shuffleboard\ voucher\ benefit\ check|shuffleboard\ voucher\ benefits\ check|shuffleboard\ voucher\ benefit\ payout|shuffleboard\ voucher\ benefits\ payout|shuffleboard\ voucher\ benefit\ app|shuffleboard\ voucher\ benefits\ app|shuffleboard\ voucher\ benefit\ portal|shuffleboard\ voucher\ benefits\ portal|shuffleboard\ voucher\ benefit\ account|shuffleboard\ voucher\ benefits\ account|shuffleboard\ voucher\ benefit\ balance|shuffleboard\ voucher\ benefits\ balance|shuffleboard\ voucher\ benefit\ \$2500|shuffleboard\ voucher\ benefits\ \$2500|shuffleboard\ voucher\ benefit\ worth\ \$2500|shuffleboard\ voucher\ benefits\ worth\ \$2500|shuffleboard\ voucher\ benefit\ up\ to\ \$2500|shuffleboard\ voucher\ benefits\ up\ to\ \$2500|shuffleboard\ voucher\ benefit\ \$100|shuffleboard\ voucher\ benefits\ \$100|shuffleboard\ voucher\ benefit\ \$425|shuffleboard\ voucher\ benefits\ \$425|shuffleboard\ voucher\ benefit\ \$475|shuffleboard\ voucher\ benefits\ \$475|shuffleboard\ voucher\ benefit\ each\ month|shuffleboard\ voucher\ benefits\ each\ month|shuffleboard\ voucher\ benefit\ every\ month|shuffleboard\ voucher\ benefits\ every\ month|shuffleboard\ voucher\ benefit\ each\ year|shuffleboard\ voucher\ benefits\ each\ year|shuffleboard\ voucher\ benefit\ every\ year|shuffleboard\ voucher\ benefits\ every\ year|shuffleboard\ voucher\ benefit\ each\ week|shuffleboard\ voucher\ benefits\ each\ week|shuffleboard\ voucher\ benefit\ every\ week|shuffleboard\ voucher\ benefits\ every\ week|shuffleboard\ voucher\ benefit\ each\ day|shuffleboard\ voucher\ benefits\ each\ day|shuffleboard\ voucher\ benefit\ every\ day|shuffleboard\ voucher\ benefits\ every\ day|shuffleboard\ voucher\ benefit\ per\ week|shuffleboard\ voucher\ benefits\ per\ week|shuffleboard\ voucher\ benefit\ per\ day|shuffleboard\ voucher\ benefits\ per\ day|shuffleboard\ voucher\ benefit;|shuffleboard\ voucher\ benefits;|shuffleboard\ voucher\ benefit,|shuffleboard\ voucher\ benefits,|shuffleboard\ voucher\ benefit\ check\ for\ employees|shuffleboard\ voucher\ benefits\ check\ for\ employees|shuffleboard\ voucher\ benefit\ account\ for\ staff|shuffleboard\ voucher\ benefits\ account\ for\ staff|free\ shuffleboard\ voucher\ benefits\ for\ all\ staff|free\ shuffleboard\ voucher\ benefit\ for\ all\ employees|free\ shuffleboard\ voucher\ benefits\ for\ all\ employees|free\ shuffleboard\ voucher\ benefits\ for\ team|free\ shuffleboard\ voucher\ benefit\ for\ volunteers|free\ shuffleboard\ voucher\ benefits\ for\ volunteers|free\ shuffleboard\ voucher\ benefit\ for\ workers|free\ shuffleboard\ voucher\ benefits\ for\ workers|free\ shuffleboard\ voucher\ benefit\ for\ everyone|free\ shuffleboard\ voucher\ benefits\ for\ everyone|free\ shuffleboard\ voucher\ benefit\ for\ team\ members|free\ shuffleboard\ voucher\ benefits\ for\ team\ members|free\ shuffleboard\ voucher\ benefit\ for\ colleagues|free\ shuffleboard\ voucher\ benefits\ for\ colleagues|includes\ shuffleboard\ voucher\ benefit\ for\ staff|includes\ shuffleboard\ voucher\ benefits\ for\ staff|includes\ shuffleboard\ voucher\ benefit\ for\ employees|includes\ shuffleboard\ voucher\ benefits\ for\ employees|includes\ shuffleboard\ voucher\ benefit\ for\ all\ staff|includes\ shuffleboard\ voucher\ benefits\ for\ all\ staff|includes\ shuffleboard\ voucher\ benefit\ for\ all\ employees|includes\ shuffleboard\ voucher\ benefits\ for\ all\ employees|includes\ shuffleboard\ voucher\ benefit\ for\ team|includes\ shuffleboard\ voucher\ benefits\ for\ team|includes\ shuffleboard\ voucher\ benefit\ for\ volunteers|includes\ shuffleboard\ voucher\ benefits\ for\ volunteers|includes\ shuffleboard\ voucher\ benefit\ for\ workers|includes\ shuffleboard\ voucher\ benefits\ for\ workers|includes\ shuffleboard\ voucher\ benefit\ for\ everyone|includes\ shuffleboard\ voucher\ benefits\ for\ everyone|includes\ shuffleboard\ voucher\ benefit\ for\ team\ members|includes\ shuffleboard\ voucher\ benefits\ for\ team\ members|includes\ shuffleboard\ voucher\ benefit\ for\ colleagues|includes\ shuffleboard\ voucher\ benefits\ for\ colleagues|with\ shuffleboard\ voucher\ benefit\ for\ staff|with\ shuffleboard\ voucher\ benefits\ for\ staff|with\ shuffleboard\ voucher\ benefit\ for\ employees|with\ shuffleboard\ voucher\ benefits\ for\ employees|with\ shuffleboard\ voucher\ benefit\ for\ all\ staff|with\ shuffleboard\ voucher\ benefits\ for\ all\ staff|with\ shuffleboard\ voucher\ benefit\ for\ all\ employees|with\ shuffleboard\ voucher\ benefits\ for\ all\ employees|with\ shuffleboard\ voucher\ benefit\ for\ team|with\ shuffleboard\ voucher\ benefits\ for\ team|with\ shuffleboard\ voucher\ benefit\ for\ volunteers|with\ shuffleboard\ voucher\ benefits\ for\ volunteers|with\ shuffleboard\ voucher\ benefit\ for\ workers|with\ shuffleboard\ voucher\ benefits\ for\ workers|with\ shuffleboard\ voucher\ benefit\ for\ everyone|with\ shuffleboard\ voucher\ benefits\ for\ everyone|with\ shuffleboard\ voucher\ benefit\ for\ team\ members|with\ shuffleboard\ voucher\ benefits\ for\ team\ members|with\ shuffleboard\ voucher\ benefit\ for\ colleagues|with\ shuffleboard\ voucher\ benefits\ for\ colleagues|our\ shuffleboard\ voucher\ benefits\ for\ employees|our\ shuffleboard\ voucher\ benefit\ for\ all\ staff|our\ shuffleboard\ voucher\ benefits\ for\ all\ staff|our\ shuffleboard\ voucher\ benefit\ for\ all\ employees|our\ shuffleboard\ voucher\ benefits\ for\ all\ employees|our\ shuffleboard\ voucher\ benefits\ for\ team|our\ shuffleboard\ voucher\ benefit\ for\ volunteers|our\ shuffleboard\ voucher\ benefits\ for\ volunteers|our\ shuffleboard\ voucher\ benefit\ for\ workers|our\ shuffleboard\ voucher\ benefits\ for\ workers|our\ shuffleboard\ voucher\ benefit\ for\ everyone|our\ shuffleboard\ voucher\ benefits\ for\ everyone|our\ shuffleboard\ voucher\ benefit\ for\ team\ members|our\ shuffleboard\ voucher\ benefits\ for\ team\ members|our\ shuffleboard\ voucher\ benefit\ for\ colleagues|our\ shuffleboard\ voucher\ benefits\ for\ colleagues|your\ shuffleboard\ voucher\ benefits\ for\ staff|your\ shuffleboard\ voucher\ benefit\ for\ employees|your\ shuffleboard\ voucher\ benefits\ for\ employees|your\ shuffleboard\ voucher\ benefit\ for\ all\ staff|your\ shuffleboard\ voucher\ benefits\ for\ all\ staff|your\ shuffleboard\ voucher\ benefit\ for\ all\ employees|your\ shuffleboard\ voucher\ benefits\ for\ all\ employees|your\ shuffleboard\ voucher\ benefit\ for\ team|your\ shuffleboard\ voucher\ benefits\ for\ team|your\ shuffleboard\ voucher\ benefit\ for\ volunteers|your\ shuffleboard\ voucher\ benefits\ for\ volunteers|your\ shuffleboard\ voucher\ benefit\ for\ workers|your\ shuffleboard\ voucher\ benefits\ for\ workers|your\ shuffleboard\ voucher\ benefit\ for\ everyone|your\ shuffleboard\ voucher\ benefits\ for\ everyone|your\ shuffleboard\ voucher\ benefit\ for\ team\ members|your\ shuffleboard\ voucher\ benefits\ for\ team\ members|your\ shuffleboard\ voucher\ benefit\ for\ colleagues|your\ shuffleboard\ voucher\ benefits\ for\ colleagues|shuffleboard\ voucher\ benefit\ for\ widows|shuffleboard\ voucher\ benefits\ for\ widows|shuffleboard\ voucher\ benefit\ for\ widowers|shuffleboard\ voucher\ benefits\ for\ widowers|shuffleboard\ voucher\ benefit\ for\ orphans|shuffleboard\ voucher\ benefits\ for\ orphans|shuffleboard\ voucher\ benefit\ for\ foster\ parents|shuffleboard\ voucher\ benefits\ for\ foster\ parents|shuffleboard\ voucher\ benefit\ for\ single\ parents|shuffleboard\ voucher\ benefits\ for\ single\ parents|shuffleboard\ voucher\ benefit\ for\ new\ parents|shuffleboard\ voucher\ benefits\ for\ new\ parents|shuffleboard\ voucher\ benefit\ for\ expecting\ mothers|shuffleboard\ voucher\ benefits\ for\ expecting\ mothers|shuffleboard\ voucher\ benefit\ for\ pregnant\ women|shuffleboard\ voucher\ benefits\ for\ pregnant\ women|shuffleboard\ voucher\ benefit\ helpline|shuffleboard\ voucher\ benefits\ helpline|shuffleboard\ voucher\ benefit\ hotline|shuffleboard\ voucher\ benefits\ hotline|shuffleboard\ voucher\ benefit\ center|shuffleboard\ voucher\ benefits\ center|shuffleboard\ voucher\ benefit\ centre|shuffleboard\ voucher\ benefits\ centre|shuffleboard\ voucher\ benefit\ office|shuffleboard\ voucher\ benefits\ office|shuffleboard\ voucher\ benefit\ desk|shuffleboard\ voucher\ benefits\ desk|shuffleboard\ voucher\ benefit\ line|shuffleboard\ voucher\ benefits\ line|shuffleboard\ voucher\ benefit\ \$3000|shuffleboard\ voucher\ benefits\ \$3000|shuffleboard\ voucher\ benefit\ worth\ \$3000|shuffleboard\ voucher\ benefits\ worth\ \$3000|shuffleboard\ voucher\ benefit\ up\ to\ \$3000|shuffleboard\ voucher\ benefits\ up\ to\ \$3000|shuffleboard\ voucher\ benefit\ \$525|shuffleboard\ voucher\ benefits\ \$525|shuffleboard\ voucher\ benefit\ \$575|shuffleboard\ voucher\ benefits\ \$575|shuffleboard\ voucher\ benefit\ twice\ a\ month|shuffleboard\ voucher\ benefits\ twice\ a\ month|shuffleboard\ voucher\ benefit\ twice\ a\ year|shuffleboard\ voucher\ benefits\ twice\ a\ year|shuffleboard\ voucher\ benefit\ once\ a\ month|shuffleboard\ voucher\ benefits\ once\ a\ month|shuffleboard\ voucher\ benefit\ once\ a\ year|shuffleboard\ voucher\ benefits\ once\ a\ year|shuffleboard\ voucher\ benefit\.\.|shuffleboard\ voucher\ benefits\.\.|free\ shuffleboard\-voucher\ benefit|free\ shuffleboard\-voucher\ benefits|includes\ shuffleboard\-voucher\ benefit|includes\ shuffleboard\-voucher\ benefits|with\ shuffleboard\-voucher\ benefit|with\ shuffleboard\-voucher\ benefits|our\ shuffleboard\-voucher\ benefit|our\ shuffleboard\-voucher\ benefits|your\ shuffleboard\-voucher\ benefit|your\ shuffleboard\-voucher\ benefits|a\ shuffleboard\-voucher\ benefits|the\ shuffleboard\-voucher\ benefit|monthly\ shuffleboard\-voucher\ benefit|monthly\ shuffleboard\-voucher\ benefits|annual\ shuffleboard\-voucher\ benefit|annual\ shuffleboard\-voucher\ benefits|generous\ shuffleboard\-voucher\ benefit|generous\ shuffleboard\-voucher\ benefits|paid\ shuffleboard\-voucher\ benefit|paid\ shuffleboard\-voucher\ benefits|shuffleboard\-voucher\ benefits\ for\ employees|shuffleboard\-voucher\ benefits\ for\ all\ staff|shuffleboard\-voucher\ benefits\ for\ all\ employees|shuffleboard\-voucher\ benefits\ for\ team|shuffleboard\-voucher\ benefit\ for\ volunteers|shuffleboard\-voucher\ benefits\ for\ volunteers|shuffleboard\-voucher\ benefit\ for\ workers|shuffleboard\-voucher\ benefits\ for\ workers|shuffleboard\-voucher\ benefit\ for\ everyone|shuffleboard\-voucher\ benefits\ for\ everyone|shuffleboard\-voucher\ benefit\ for\ team\ members|shuffleboard\-voucher\ benefits\ for\ team\ members|shuffleboard\-voucher\ benefit\ for\ colleagues|shuffleboard\-voucher\ benefits\ for\ colleagues|shuffleboard\-voucher\ benefit\ for\ contractors|shuffleboard\-voucher\ benefits\ for\ contractors|shuffleboard\-voucher\ benefit\ for\ interns|shuffleboard\-voucher\ benefits\ for\ interns|shuffleboard\-voucher\ benefit\ package|shuffleboard\-voucher\ benefits\ package|shuffleboard\-voucher\ benefit\ scheme|shuffleboard\-voucher\ benefits\ scheme|shuffleboard\-voucher\ benefit\ policy|shuffleboard\-voucher\ benefits\ policy|shuffleboard\-voucher\ benefit\ perk|shuffleboard\-voucher\ benefits\ perk|shuffleboard\-voucher\ benefit\ options|shuffleboard\-voucher\ benefits\ options|shuffleboard\ voucher\ benefit\ \$3500|shuffleboard\ voucher\ benefits\ \$3500|shuffleboard\ voucher\ benefit\ worth\ \$3500|shuffleboard\ voucher\ benefits\ worth\ \$3500|shuffleboard\ voucher\ benefit\ up\ to\ \$3500|shuffleboard\ voucher\ benefits\ up\ to\ \$3500|shuffleboard\ voucher\ benefit\ \$625|shuffleboard\ voucher\ benefits\ \$625|shuffleboard\ voucher\ benefit\ \$675|shuffleboard\ voucher\ benefits\ \$675|shuffleboard\ voucher\ benefit\ for\ stepparents|shuffleboard\ voucher\ benefits\ for\ stepparents|shuffleboard\ voucher\ benefit\ for\ stepmothers|shuffleboard\ voucher\ benefits\ for\ stepmothers|shuffleboard\ voucher\ benefit\ for\ stepfathers|shuffleboard\ voucher\ benefits\ for\ stepfathers|shuffleboard\ voucher\ benefit\ for\ godparents|shuffleboard\ voucher\ benefits\ for\ godparents|shuffleboard\ voucher\ benefit\ for\ godmothers|shuffleboard\ voucher\ benefits\ for\ godmothers|shuffleboard\ voucher\ benefit\ for\ godfathers|shuffleboard\ voucher\ benefits\ for\ godfathers|shuffleboard\ voucher\ benefit\ for\ boyfriends|shuffleboard\ voucher\ benefits\ for\ boyfriends|shuffleboard\ voucher\ benefit\ for\ girlfriends|shuffleboard\ voucher\ benefits\ for\ girlfriends|shuffleboard\ voucher\ benefit\ marketplace|shuffleboard\ voucher\ benefits\ marketplace|shuffleboard\ voucher\ benefit\ store|shuffleboard\ voucher\ benefits\ store|shuffleboard\ voucher\ benefit\ shop|shuffleboard\ voucher\ benefits\ shop|shuffleboard\ voucher\ benefit\ catalog|shuffleboard\ voucher\ benefits\ catalog|shuffleboard\ voucher\ benefit\ catalogue|shuffleboard\ voucher\ benefits\ catalogue|shuffleboard\ voucher\ benefit\ directory|shuffleboard\ voucher\ benefits\ directory|shuffleboard\ voucher\ benefit\ guide|shuffleboard\ voucher\ benefits\ guide|shuffleboard\ voucher\ benefit\ handbook|shuffleboard\ voucher\ benefits\ handbook|shuffleboard\ voucher\ benefit\ every\ other\ month|shuffleboard\ voucher\ benefits\ every\ other\ month|shuffleboard\ voucher\ benefit\ every\ other\ year|shuffleboard\ voucher\ benefits\ every\ other\ year|shuffleboard\ voucher\ benefit\ every\ other\ week|shuffleboard\ voucher\ benefits\ every\ other\ week|shuffleboard\ voucher\ benefit\ twice\ weekly|shuffleboard\ voucher\ benefits\ twice\ weekly|shuffleboard\ voucher\ benefit\ twice\ monthly|shuffleboard\ voucher\ benefits\ twice\ monthly|shuffleboard\ voucher\ benefit\ twice\ yearly|shuffleboard\ voucher\ benefits\ twice\ yearly|shuffleboard\ voucher\ benefit\ once\ weekly|shuffleboard\ voucher\ benefits\ once\ weekly|shuffleboard\ voucher\ benefits\.\.\.|"shuffleboard\ voucher\ benefit"|"shuffleboard\ voucher\ benefits"|'shuffleboard\ voucher\ benefit'|'shuffleboard\ voucher\ benefits'|“shuffleboard\ voucher\ benefit”|“shuffleboard\ voucher\ benefits”|‘shuffleboard\ voucher\ benefit’|‘shuffleboard\ voucher\ benefits’|\[shuffleboard\ voucher\ benefit\]|\[shuffleboard\ voucher\ benefits\]|\{shuffleboard\ voucher\ benefit\}|\{shuffleboard\ voucher\ benefits\}|«shuffleboard\ voucher\ benefit»|«shuffleboard\ voucher\ benefits»|\(shuffleboard\ voucher\ benefit|\(shuffleboard\ voucher\ benefits|\[shuffleboard\ voucher\ benefit|\[shuffleboard\ voucher\ benefits|shuffleboard​\ voucher\ benefit|shuffleboard​\ voucher\ benefits|shuffleboard\ voucher\ bene​fit|shuffleboard\ voucher\ bene​fits|shuffleboard‌\ voucher\ benefit|shuffleboard‌\ voucher\ benefits|shuffleboard\ voucher\ bene‌fit|shuffleboard\ voucher\ bene‌fits|shuffleboard‍\ voucher\ benefit|shuffleboard‍\ voucher\ benefits|shuffleboard\ voucher\ bene‍fit|shuffleboard\ voucher\ bene‍fits|shuffleboard­\ voucher\ benefit|shuffleboard­\ voucher\ benefits|shuffleboard\ voucher\ bene­fit|shuffleboard\ voucher\ bene­fits|shuffleboard⁠\ voucher\ benefit|shuffleboard⁠\ voucher\ benefits|shuffleboard\ voucher\ bene⁠fit|shuffleboard\ voucher\ bene⁠fits|shuffleboard﻿\ voucher\ benefit|shuffleboard﻿\ voucher\ benefits|shuffleboard\ voucher\ bene﻿fit|shuffleboard\ voucher\ bene﻿fits|shuffleboard\ voucher\ benefit\ \&\ perks|shuffleboard\ voucher\ benefits\ \&\ perks|shuffleboard\ voucher\ benefit\ \+\ perks|shuffleboard\ voucher\ benefits\ \+\ perks|shuffleboard\ voucher\ benefit\ \&\ benefits|shuffleboard\ voucher\ benefits\ \&\ benefits|shuffleboard\ voucher\ benefit\ \+\ benefits|shuffleboard\ voucher\ benefits\ \+\ benefits|shuffleboard\ voucher\ benefit\ \&\ extras|shuffleboard\ voucher\ benefits\ \&\ extras|shuffleboard\ voucher\ benefit\ \+\ extras|shuffleboard\ voucher\ benefits\ \+\ extras|plus\ shuffleboard\ voucher\ benefit|plus\ shuffleboard\ voucher\ benefits|plus\ shuffleboard\ voucher\ benefit\ program|plus\ shuffleboard\ voucher\ benefits\ program|also\ shuffleboard\ voucher\ benefit|also\ shuffleboard\ voucher\ benefits|also\ shuffleboard\ voucher\ benefit\ program|also\ shuffleboard\ voucher\ benefits\ program|our\ shuffleboard\ voucher\ benefit\ scheme|our\ shuffleboard\ voucher\ benefits\ scheme|our\ shuffleboard\ voucher\ benefit\ perk|our\ shuffleboard\ voucher\ benefits\ perk|your\ shuffleboard\ voucher\ benefits\ program|your\ shuffleboard\ voucher\ benefits\ plan|your\ shuffleboard\ voucher\ benefit\ package|your\ shuffleboard\ voucher\ benefits\ package|your\ shuffleboard\ voucher\ benefit\ scheme|your\ shuffleboard\ voucher\ benefits\ scheme|your\ shuffleboard\ voucher\ benefit\ perk|your\ shuffleboard\ voucher\ benefits\ perk|the\ shuffleboard\ voucher\ benefits\ program|the\ shuffleboard\ voucher\ benefits\ scheme|the\ shuffleboard\ voucher\ benefits\ perk|a\ shuffleboard\ voucher\ benefits\ scheme|a\ shuffleboard\ voucher\ benefits\ perk|free\ shuffleboard\ voucher\ benefit\ package|free\ shuffleboard\ voucher\ benefits\ package|free\ shuffleboard\ voucher\ benefit\ scheme|free\ shuffleboard\ voucher\ benefits\ scheme|free\ shuffleboard\ voucher\ benefit\ perk|free\ shuffleboard\ voucher\ benefits\ perk|staff\ shuffleboard\ voucher\ benefits\ program|staff\ shuffleboard\ voucher\ benefit\ plan|staff\ shuffleboard\ voucher\ benefits\ plan|staff\ shuffleboard\ voucher\ benefit\ package|staff\ shuffleboard\ voucher\ benefits\ package|staff\ shuffleboard\ voucher\ benefit\ scheme|staff\ shuffleboard\ voucher\ benefits\ scheme|staff\ shuffleboard\ voucher\ benefit\ perk|staff\ shuffleboard\ voucher\ benefits\ perk|employee\ shuffleboard\ voucher\ benefits\ plan|employee\ shuffleboard\ voucher\ benefit\ package|employee\ shuffleboard\ voucher\ benefits\ package|employee\ shuffleboard\ voucher\ benefit\ scheme|employee\ shuffleboard\ voucher\ benefits\ scheme|employee\ shuffleboard\ voucher\ benefit\ perk|employee\ shuffleboard\ voucher\ benefits\ perk|monthly\ shuffleboard\ voucher\ benefit\ scheme|monthly\ shuffleboard\ voucher\ benefits\ scheme|monthly\ shuffleboard\ voucher\ benefit\ perk|monthly\ shuffleboard\ voucher\ benefits\ perk|annual\ shuffleboard\ voucher\ benefits\ program|annual\ shuffleboard\ voucher\ benefits\ plan|annual\ shuffleboard\ voucher\ benefits\ package|annual\ shuffleboard\ voucher\ benefit\ scheme|annual\ shuffleboard\ voucher\ benefits\ scheme|annual\ shuffleboard\ voucher\ benefit\ perk|annual\ shuffleboard\ voucher\ benefits\ perk|generous\ shuffleboard\ voucher\ benefits\ plan|generous\ shuffleboard\ voucher\ benefits\ package|generous\ shuffleboard\ voucher\ benefit\ scheme|generous\ shuffleboard\ voucher\ benefits\ scheme|generous\ shuffleboard\ voucher\ benefit\ perk|generous\ shuffleboard\ voucher\ benefits\ perk|paid\ shuffleboard\ voucher\ benefit\ program|paid\ shuffleboard\ voucher\ benefits\ program|paid\ shuffleboard\ voucher\ benefit\ plan|paid\ shuffleboard\ voucher\ benefits\ plan|paid\ shuffleboard\ voucher\ benefit\ package|paid\ shuffleboard\ voucher\ benefits\ package|paid\ shuffleboard\ voucher\ benefit\ scheme|paid\ shuffleboard\ voucher\ benefits\ scheme|paid\ shuffleboard\ voucher\ benefit\ perk|paid\ shuffleboard\ voucher\ benefits\ perk|includes\ shuffleboard\ voucher\ benefit\ program|includes\ shuffleboard\ voucher\ benefits\ program|includes\ shuffleboard\ voucher\ benefit\ plan|includes\ shuffleboard\ voucher\ benefits\ plan|includes\ shuffleboard\ voucher\ benefit\ package|includes\ shuffleboard\ voucher\ benefits\ package|includes\ shuffleboard\ voucher\ benefit\ scheme|includes\ shuffleboard\ voucher\ benefits\ scheme|includes\ shuffleboard\ voucher\ benefit\ perk|includes\ shuffleboard\ voucher\ benefits\ perk|with\ shuffleboard\ voucher\ benefit\ program|with\ shuffleboard\ voucher\ benefits\ program|with\ shuffleboard\ voucher\ benefit\ plan|with\ shuffleboard\ voucher\ benefits\ plan|with\ shuffleboard\ voucher\ benefit\ package|with\ shuffleboard\ voucher\ benefits\ package|with\ shuffleboard\ voucher\ benefit\ scheme|with\ shuffleboard\ voucher\ benefits\ scheme|with\ shuffleboard\ voucher\ benefit\ perk|with\ shuffleboard\ voucher\ benefits\ perk|shuffleboard\ voucher\ benefit\ for\ fiances|shuffleboard\ voucher\ benefits\ for\ fiances|shuffleboard\ voucher\ benefit\ for\ fiancees|shuffleboard\ voucher\ benefits\ for\ fiancees|shuffleboard\ voucher\ benefit\ for\ roommates|shuffleboard\ voucher\ benefits\ for\ roommates|shuffleboard\ voucher\ benefit\ for\ housemates|shuffleboard\ voucher\ benefits\ for\ housemates|shuffleboard\ voucher\ benefit\ for\ neighbors|shuffleboard\ voucher\ benefits\ for\ neighbors|shuffleboard\ voucher\ benefit\ for\ neighbours|shuffleboard\ voucher\ benefits\ for\ neighbours|shuffleboard\ voucher\ benefit\ for\ guests|shuffleboard\ voucher\ benefits\ for\ guests|shuffleboard\ voucher\ benefit\ for\ visitors|shuffleboard\ voucher\ benefits\ for\ visitors|shuffleboard\ voucher\ benefit\ lounge|shuffleboard\ voucher\ benefits\ lounge|shuffleboard\ voucher\ benefit\ room|shuffleboard\ voucher\ benefits\ room|shuffleboard\ voucher\ benefit\ space|shuffleboard\ voucher\ benefits\ space|shuffleboard\ voucher\ benefit\ area|shuffleboard\ voucher\ benefits\ area|shuffleboard\ voucher\ benefit\ zone|shuffleboard\ voucher\ benefits\ zone|shuffleboard\ voucher\ benefit\ corner|shuffleboard\ voucher\ benefits\ corner|shuffleboard\ voucher\ benefit\ hub|shuffleboard\ voucher\ benefits\ hub|shuffleboard\ voucher\ benefit\ club|shuffleboard\ voucher\ benefits\ club|shuffleboard\ voucher\ benefit\ \$4000|shuffleboard\ voucher\ benefits\ \$4000|shuffleboard\ voucher\ benefit\ worth\ \$4000|shuffleboard\ voucher\ benefits\ worth\ \$4000|shuffleboard\ voucher\ benefit\ up\ to\ \$4000|shuffleboard\ voucher\ benefits\ up\ to\ \$4000|shuffleboard\ voucher\ benefit\ \$725|shuffleboard\ voucher\ benefits\ \$725|shuffleboard\ voucher\ benefit\ \$775|shuffleboard\ voucher\ benefits\ \$775|shuffleboard\ voucher\ benefit\ every\ fortnight|shuffleboard\ voucher\ benefits\ every\ fortnight|shuffleboard\ voucher\ benefit\ fortnightly|shuffleboard\ voucher\ benefits\ fortnightly|shuffleboard\ voucher\ benefit\ biweekly|shuffleboard\ voucher\ benefits\ biweekly|shuffleboard\ voucher\ benefit\ every\ two\ weeks|shuffleboard\ voucher\ benefits\ every\ two\ weeks|shuffleboard\ voucher\ benefit\ every\ two\ months|shuffleboard\ voucher\ benefits\ every\ two\ months|shuffleboard\ voucher\ benefit\~|shuffleboard\ voucher\ benefits\~|shuffleboard\ voucher\ benefit\*|shuffleboard\ voucher\ benefits\*|shuffleboard\ voucher\ benefit\ for\ landlords|shuffleboard\ voucher\ benefits\ for\ landlords|shuffleboard\ voucher\ benefit\ for\ landladies|shuffleboard\ voucher\ benefits\ for\ landladies|shuffleboard\ voucher\ benefit\ for\ tenants|shuffleboard\ voucher\ benefits\ for\ tenants|shuffleboard\ voucher\ benefit\ for\ renters|shuffleboard\ voucher\ benefits\ for\ renters|shuffleboard\ voucher\ benefit\ for\ homeowners|shuffleboard\ voucher\ benefits\ for\ homeowners|shuffleboard\ voucher\ benefit\ for\ residents|shuffleboard\ voucher\ benefits\ for\ residents|shuffleboard\ voucher\ benefit\ for\ occupants|shuffleboard\ voucher\ benefits\ for\ occupants|shuffleboard\ voucher\ benefit\ for\ dwellers|shuffleboard\ voucher\ benefits\ for\ dwellers|shuffleboard\ voucher\ benefit\ for\ lodgers|shuffleboard\ voucher\ benefits\ for\ lodgers|shuffleboard\ voucher\ benefit\ for\ boarders|shuffleboard\ voucher\ benefits\ for\ boarders|shuffleboard\ voucher\ benefit\ arena|shuffleboard\ voucher\ benefits\ arena|shuffleboard\ voucher\ benefit\ stadium|shuffleboard\ voucher\ benefits\ stadium|shuffleboard\ voucher\ benefit\ venue|shuffleboard\ voucher\ benefits\ venue|shuffleboard\ voucher\ benefit\ campus|shuffleboard\ voucher\ benefits\ campus|shuffleboard\ voucher\ benefit\ facility|shuffleboard\ voucher\ benefits\ facility|shuffleboard\ voucher\ benefit\ complex|shuffleboard\ voucher\ benefits\ complex|shuffleboard\ voucher\ benefit\ pavilion|shuffleboard\ voucher\ benefits\ pavilion|shuffleboard\ voucher\ benefit\ terrace|shuffleboard\ voucher\ benefits\ terrace|shuffleboard\ voucher\ benefit\ balcony|shuffleboard\ voucher\ benefits\ balcony|shuffleboard\ voucher\ benefit\ deck|shuffleboard\ voucher\ benefits\ deck|shuffleboard\ voucher\ benefit\ patio|shuffleboard\ voucher\ benefits\ patio|shuffleboard\ voucher\ benefit\ \$4500|shuffleboard\ voucher\ benefits\ \$4500|shuffleboard\ voucher\ benefit\ worth\ \$4500|shuffleboard\ voucher\ benefits\ worth\ \$4500|shuffleboard\ voucher\ benefit\ up\ to\ \$4500|shuffleboard\ voucher\ benefits\ up\ to\ \$4500|shuffleboard\ voucher\ benefit\ \$825|shuffleboard\ voucher\ benefits\ \$825|shuffleboard\ voucher\ benefit\ \$875|shuffleboard\ voucher\ benefits\ \$875|shuffleboard\ voucher\ benefit\ each\ quarter|shuffleboard\ voucher\ benefits\ each\ quarter|shuffleboard\ voucher\ benefit\ per\ quarter|shuffleboard\ voucher\ benefits\ per\ quarter|shuffleboard\ voucher\ benefit\ every\ semester|shuffleboard\ voucher\ benefits\ every\ semester|shuffleboard\ voucher\ benefit\ each\ semester|shuffleboard\ voucher\ benefits\ each\ semester|shuffleboard\ voucher\ benefit\ per\ semester|shuffleboard\ voucher\ benefits\ per\ semester|shuffleboard\ voucher\ benefit\ every\ trimester|shuffleboard\ voucher\ benefits\ every\ trimester|shuffleboard\ voucher\ benefit\^|shuffleboard\ voucher\ benefits\^|shuffleboard\ voucher\ benefit\#|shuffleboard\ voucher\ benefits\#|shuffleboard\ voucher\ benefit@|shuffleboard\ voucher\ benefits@|•shuffleboard\ voucher\ benefit|•shuffleboard\ voucher\ benefits|\*\ shuffleboard\ voucher\ benefit|\*\ shuffleboard\ voucher\ benefits|>\ shuffleboard\ voucher\ benefit|>\ shuffleboard\ voucher\ benefits|—\ shuffleboard\ voucher\ benefit|—\ shuffleboard\ voucher\ benefits|–\ shuffleboard\ voucher\ benefit|–\ shuffleboard\ voucher\ benefits|enjoy\ shuffleboard\ voucher\ benefit|enjoy\ shuffleboard\ voucher\ benefits|enjoy\ shuffleboard\ voucher\ benefit\ program|enjoy\ shuffleboard\ voucher\ benefits\ program|get\ shuffleboard\ voucher\ benefit|get\ shuffleboard\ voucher\ benefits|get\ shuffleboard\ voucher\ benefit\ program|get\ shuffleboard\ voucher\ benefits\ program|receive\ shuffleboard\ voucher\ benefit|receive\ shuffleboard\ voucher\ benefits|receive\ shuffleboard\ voucher\ benefit\ program|receive\ shuffleboard\ voucher\ benefits\ program|offering\ shuffleboard\ voucher\ benefit|offering\ shuffleboard\ voucher\ benefits|offering\ shuffleboard\ voucher\ benefit\ program|offering\ shuffleboard\ voucher\ benefits\ program|providing\ shuffleboard\ voucher\ benefit|providing\ shuffleboard\ voucher\ benefits|providing\ shuffleboard\ voucher\ benefit\ program|providing\ shuffleboard\ voucher\ benefits\ program|featuring\ shuffleboard\ voucher\ benefit|featuring\ shuffleboard\ voucher\ benefits|featuring\ shuffleboard\ voucher\ benefit\ program|featuring\ shuffleboard\ voucher\ benefits\ program|shuffleboard\ voucher\ benefit\ \&\ rewards|shuffleboard\ voucher\ benefits\ \&\ rewards|shuffleboard\ voucher\ benefit\ \+\ rewards|shuffleboard\ voucher\ benefits\ \+\ rewards|shuffleboard\ voucher\ benefit\ \&\ savings|shuffleboard\ voucher\ benefits\ \&\ savings|shuffleboard\ voucher\ benefit\ \+\ savings|shuffleboard\ voucher\ benefits\ \+\ savings|shuffleboard\ voucher\ benefit\ \&\ discounts|shuffleboard\ voucher\ benefits\ \&\ discounts|shuffleboard\ voucher\ benefit\ \+\ discounts|shuffleboard\ voucher\ benefits\ \+\ discounts|‹shuffleboard\ voucher\ benefit›|‹shuffleboard\ voucher\ benefits›|„shuffleboard\ voucher\ benefit“|„shuffleboard\ voucher\ benefits“|〈shuffleboard\ voucher\ benefit〉|〈shuffleboard\ voucher\ benefits〉|​shuffleboard\ voucher\ benefit|​shuffleboard\ voucher\ benefits|shuffleboard\ voucher\ benefit​|shuffleboard\ voucher\ benefits​|⁠shuffleboard\ voucher\ benefit|⁠shuffleboard\ voucher\ benefits|shuffleboard\ voucher\ benefit⁠|shuffleboard\ voucher\ benefits⁠|﻿shuffleboard\ voucher\ benefit|﻿shuffleboard\ voucher\ benefits|shuffleboard\ voucher\ benefit﻿|shuffleboard\ voucher\ benefits﻿|great\ shuffleboard\ voucher\ benefit|great\ shuffleboard\ voucher\ benefits|great\ shuffleboard\ voucher\ benefit\ program|discounted\ shuffleboard\ voucher\ benefit|discounted\ shuffleboard\ voucher\ benefits|discounted\ shuffleboard\ voucher\ benefit\ program|employer\-paid\ shuffleboard\ voucher\ benefit|employer\-paid\ shuffleboard\ voucher\ benefits|employer\-paid\ shuffleboard\ voucher\ benefit\ program|company\-paid\ shuffleboard\ voucher\ benefit|company\-paid\ shuffleboard\ voucher\ benefits|company\-paid\ shuffleboard\ voucher\ benefit\ program|exclusive\ shuffleboard\ voucher\ benefit|exclusive\ shuffleboard\ voucher\ benefits|exclusive\ shuffleboard\ voucher\ benefit\ program|premium\ shuffleboard\ voucher\ benefit|premium\ shuffleboard\ voucher\ benefits|premium\ shuffleboard\ voucher\ benefit\ program|shuffleboard\ voucher\ benefit\ after\ probation|shuffleboard\ voucher\ benefits\ after\ probation|shuffleboard\ voucher\ benefit\ for\ part\-time\ employees|shuffleboard\ voucher\ benefits\ for\ part\-time\ employees|shuffleboard\ voucher\ benefit\ for\ full\-time\ employees|shuffleboard\ voucher\ benefits\ for\ full\-time\ employees|shuffleboard\ voucher\ benefit\?\?|shuffleboard\ voucher\ benefits\?\?|shuffleboard\ voucher\ benefits!\?|shuffleboard\ voucher\ benefit\ for\ customers|shuffleboard\ voucher\ benefits\ for\ customers|shuffleboard\ voucher\ benefit\ for\ clients|shuffleboard\ voucher\ benefits\ for\ clients|shuffleboard\ voucher\ benefits\ for\ members|shuffleboard\ voucher\ benefit\ for\ subscribers|shuffleboard\ voucher\ benefits\ for\ subscribers|shuffleboard\ voucher\ benefit\ for\ patrons|shuffleboard\ voucher\ benefits\ for\ patrons|shuffleboard\ voucher\ benefit\ for\ shoppers|shuffleboard\ voucher\ benefits\ for\ shoppers|shuffleboard\ voucher\ benefit\ for\ buyers|shuffleboard\ voucher\ benefits\ for\ buyers|shuffleboard\ voucher\ benefit\ for\ users|shuffleboard\ voucher\ benefits\ for\ users|shuffleboard\ voucher\ benefit\ studio|shuffleboard\ voucher\ benefits\ studio|shuffleboard\ voucher\ benefit\ gymnasium|shuffleboard\ voucher\ benefits\ gymnasium|shuffleboard\ voucher\ benefit\ courtyard|shuffleboard\ voucher\ benefits\ courtyard|shuffleboard\ voucher\ benefit\ garden|shuffleboard\ voucher\ benefits\ garden|shuffleboard\ voucher\ benefit\ rooftop|shuffleboard\ voucher\ benefits\ rooftop|shuffleboard\ voucher\ benefit\ clubhouse|shuffleboard\ voucher\ benefits\ clubhouse|shuffleboard\ voucher\ benefit\ lodge|shuffleboard\ voucher\ benefits\ lodge|shuffleboard\ voucher\ benefit\ resort|shuffleboard\ voucher\ benefits\ resort|shuffleboard\ voucher\ benefit\ \$5000|shuffleboard\ voucher\ benefits\ \$5000|shuffleboard\ voucher\ benefit\ worth\ \$5000|shuffleboard\ voucher\ benefits\ worth\ \$5000|shuffleboard\ voucher\ benefit\ up\ to\ \$5000|shuffleboard\ voucher\ benefits\ up\ to\ \$5000|shuffleboard\ voucher\ benefit\ \$925|shuffleboard\ voucher\ benefits\ \$925|shuffleboard\ voucher\ benefit\ \$975|shuffleboard\ voucher\ benefits\ \$975|shuffleboard\ voucher\ benefit\ per\ annum|shuffleboard\ voucher\ benefits\ per\ annum|shuffleboard\ voucher\ benefit\ each\ trimester|shuffleboard\ voucher\ benefits\ each\ trimester|shuffleboard\ voucher\ benefit\ per\ trimester|shuffleboard\ voucher\ benefits\ per\ trimester|shuffleboard\ voucher\ benefit\ every\ academic\ year|shuffleboard\ voucher\ benefits\ every\ academic\ year|shuffleboard\ voucher\ benefit\ each\ academic\ year|shuffleboard\ voucher\ benefits\ each\ academic\ year|claim\ shuffleboard\ voucher\ benefit|claim\ shuffleboard\ voucher\ benefits|redeem\ shuffleboard\ voucher\ benefit|redeem\ shuffleboard\ voucher\ benefits|unlock\ shuffleboard\ voucher\ benefit|unlock\ shuffleboard\ voucher\ benefits|access\ shuffleboard\ voucher\ benefit|access\ shuffleboard\ voucher\ benefits|explore\ shuffleboard\ voucher\ benefit|explore\ shuffleboard\ voucher\ benefits|discover\ shuffleboard\ voucher\ benefit|discover\ shuffleboard\ voucher\ benefits|shuffleboard\ voucher\ benefit\ \&\ bonuses|shuffleboard\ voucher\ benefits\ \&\ bonuses|shuffleboard\ voucher\ benefit\ \+\ bonuses|shuffleboard\ voucher\ benefits\ \+\ bonuses|shuffleboard\ voucher\ benefit\ \&\ offers|shuffleboard\ voucher\ benefits\ \&\ offers|shuffleboard\ voucher\ benefit\ \+\ offers|shuffleboard\ voucher\ benefits\ \+\ offers|shuffleboard\ voucher\ benefit\ \&\ deals|shuffleboard\ voucher\ benefits\ \&\ deals|shuffleboard\ voucher\ benefit\ \+\ deals|shuffleboard\ voucher\ benefits\ \+\ deals|《shuffleboard\ voucher\ benefit》|《shuffleboard\ voucher\ benefits》|「shuffleboard\ voucher\ benefit」|「shuffleboard\ voucher\ benefits」|【shuffleboard\ voucher\ benefit】|【shuffleboard\ voucher\ benefits】|shuffleboard\ voucher\ benefit%|shuffleboard\ voucher\ benefits%|shuffleboard\ voucher\ benefit\ worth\ \$5001|shuffleboard\ voucher\ benefits\ worth\ \$5001|shuffleboard\ voucher\ benefit\ worth\ \$5002|redeem\ shuffleboard\ voucher\ benefit\ program|redeem\ shuffleboard\ voucher\ benefits\ program|redeem\ shuffleboard\ voucher\ benefit\ plan|shuffleboard\ voucher\ benefit\ program\ worth\ \$580|shuffleboard\ voucher\ benefits\ program\ worth\ \$580|shuffleboard\ voucher\ benefit\ plan\ worth\ \$580|festive\ shuffleboard\ voucher\ benefit|festive\ shuffleboard\ voucher\ benefits|festive\ shuffleboard\ voucher\ benefit\ program|shuffleboard\ voucher\ benefit\ opt\-in|shuffleboard\ voucher\ benefits\ opt\-in|shuffleboard\ voucher\ benefit\ opt\ in|shuffleboard\ voucher\ benefit\ subject\ to\ policy|shuffleboard\ voucher\ benefits\ subject\ to\ policy|shuffleboard\ voucher\ benefit\ \$999|shuffleboard\ voucher\ benefits\ \$999|shuffleboard\ voucher\ benefit\ worth\ \$999|the\ shuffleboard\ voucher\ benefit\ provided|the\ shuffleboard\ voucher\ benefits\ provided|claim\ shuffleboard\ voucher\ benefit\ program|shuffleboard\ voucher\ benefit\ program\ \$580|shuffleboard\ voucher\ benefit\ worth\ \$5001\.|shuffleboard\ voucher\ benefit\ for\ gig\-workers|shuffleboard\ voucher\ benefit\ for\ shift\-workers|shuffleboard\ voucher\ benefit\ program\ onsite|shuffleboard\ voucher\ benefits\ program\ onsite|shuffleboard\ voucher\ benefit\ plan\ onsite|shuffleboard\ voucher\ benefit\ package\ onsite|shuffleboard\ voucher\ benefit\ program\ on\-site|shuffleboard\ voucher\ benefits\ program\ on\-site|shuffleboard\ voucher\ benefit\ worth\ \$5003|shuffleboard\ voucher\ benefits\ worth\ \$5003|shuffleboard\ voucher\ benefit\ worth\ \$5004|shuffleboard\ voucher\ benefit\ worth\ having|shuffleboard\ voucher\ benefits\ worth\ having|shuffleboard\ voucher\ benefit—included|shuffleboard\ voucher\ benefits—included|shuffleboard\ voucher\ benefit\ \-\ program|shuffleboard\ voucher\ benefits\ \-\ program|shuffleboard\ voucher\ benefit\ —\ program|shuffleboard\ voucher\ benefits\ —\ program|shuffleboard\ voucher\ benefit\ \-\ plan|shuffleboard\ voucher\ benefit\ —\ plan|shuffleboard\ voucher\ benefit\ \-\ package|shuffleboard\ voucher\ benefit\ —\ included|shuffleboard\ ﻿voucher\ benefit|shuffleboard\ ﻿\ voucher\ benefit|shuffleboard\ voucher\ ﻿benefit|shuffleboard\ voucher\ ﻿\ benefits|shuffleboard\ voucher\ benefit﻿program|shuffleboard\ voucher\ benefits﻿program|shuffleboard\ voucher\ benefit​program|shuffleboard\ voucher\ benefit\ ​program|shuffleboard\ voucher\ benefit\ worth\ \$5003\.|shuffleboard\ voucher\ benefit\ program\ worth\ \$581|redeem\ shuffleboard\ voucher\ benefit\ package|claim\ shuffleboard\ voucher\ benefit\ plan|shuffleboard\ voucher\ benefit\ program\ hybrid|shuffleboard\ voucher\ benefit\ plan\ hybrid|shuffleboard\ voucher\ benefit\ worth\ \$5005|shuffleboard\ voucher\ benefits\ worth\ \$5005|shuffleboard\ voucher\ benefit\ worth\ \$5006|shuffleboard\ voucher\ benefit\ worth\ claiming|shuffleboard\ voucher\ benefits\ worth\ claiming|shuffleboard\ voucher\ benefit–included|shuffleboard\ voucher\ benefits–included|shuffleboard\ voucher\ benefit\ \-\ scheme|shuffleboard\ voucher\ benefit\ —\ scheme|shuffleboard\ voucher\ benefit\ \-\ policy|shuffleboard\ voucher\ benefit﻿plan|shuffleboard\ voucher\ benefits﻿plan|shuffleboard\ voucher\ benefit​plan|shuffleboard\ voucher\ benefit\ ​plan|shuffleboard\ voucher\ ﻿benefits|shuffleboard\ voucher\ benefit\ ﻿program|shuffleboard\ voucher\ benefits\ ﻿\ program|redeem\ shuffleboard\ voucher\ benefit\ scheme|claim\ shuffleboard\ voucher\ benefit\ package|shuffleboard\ voucher\ benefit\ program\ worth\ \$582|shuffleboard\ voucher\ benefit\ plan\ worth\ \$582|shuffleboard\ voucher\ benefit\ package\ hybrid|shuffleboard\ voucher\ benefits\ program\ hybrid|shuffleboard\ voucher\ benefit\ worth\ \$5005\.|shuffleboard\ voucher\ benefit\ worth\ \$5007|shuffleboard\ voucher\ benefits\ worth\ \$5007|shuffleboard\ voucher\ benefit\ worth\ \$5008|shuffleboard\ voucher\ benefit\ worth\ redeeming|shuffleboard\ voucher\ benefits\ worth\ redeeming|shuffleboard\ voucher\ benefit–scheme|shuffleboard\ voucher\ benefits–scheme|shuffleboard\ voucher\ benefit\ \-\ offer|shuffleboard\ voucher\ benefit\ —\ offer|shuffleboard\ voucher\ benefit\ \-\ perk|shuffleboard\ voucher\ benefit\ —\ perk|shuffleboard\ voucher\ benefit﻿package|shuffleboard\ voucher\ benefits﻿package|shuffleboard\ voucher\ benefit​package|shuffleboard\ voucher\ benefit\ ​package|shuffleboard\ voucher\ benefit\ ﻿package|shuffleboard\ voucher\ benefits\ ﻿\ package|redeem\ shuffleboard\ voucher\ benefits\ scheme|claim\ shuffleboard\ voucher\ benefits\ package|shuffleboard\ voucher\ benefit\ package\ worth\ \$583|shuffleboard\ voucher\ benefit\ scheme\ worth\ \$583|shuffleboard\ voucher\ benefit\ for\ temporary\ workers|shuffleboard\ voucher\ benefits\ for\ temporary\ workers|shuffleboard\ voucher\ benefit\ scheme\ hybrid|shuffleboard\ voucher\ benefits\ package\ hybrid|shuffleboard\ voucher\ benefit\ worth\ \$5007\.|shuffleboard\ voucher\ benefit\ worth\ \$5009|shuffleboard\ voucher\ benefits\ worth\ \$5009|shuffleboard\ voucher\ benefit\ worth\ \$5010|shuffleboard\ voucher\ benefit\ worth\ taking|shuffleboard\ voucher\ benefits\ worth\ taking|shuffleboard\ voucher\ benefit–offer|shuffleboard\ voucher\ benefits–offer|shuffleboard\ voucher\ benefit\ \-\ bonus|shuffleboard\ voucher\ benefit\ —\ bonus|shuffleboard\ voucher\ benefit\ \-\ reward|shuffleboard\ voucher\ benefit\ —\ reward|shuffleboard\ voucher\ benefit﻿scheme|shuffleboard\ voucher\ benefits﻿scheme|shuffleboard\ voucher\ benefit​scheme|shuffleboard\ voucher\ benefit\ ​scheme|shuffleboard\ voucher\ benefit\ ﻿scheme|shuffleboard\ voucher\ benefits\ ﻿\ scheme|redeem\ shuffleboard\ voucher\ benefits\ plan|claim\ shuffleboard\ voucher\ benefits\ scheme|shuffleboard\ voucher\ benefit\ plan\ worth\ \$584|shuffleboard\ voucher\ benefit\ program\ worth\ \$584|shuffleboard\ voucher\ benefit\ for\ casual\ workers|shuffleboard\ voucher\ benefits\ for\ casual\ workers|shuffleboard\ voucher\ benefit\ policy\ hybrid|shuffleboard\ voucher\ benefits\ scheme\ hybrid|shuffleboard\ voucher\ benefit\ worth\ \$5009\.|shuffleboard\ voucher\ benefit\ worth\ \$5011|shuffleboard\ voucher\ benefits\ worth\ \$5011|shuffleboard\ voucher\ benefit\ worth\ \$5012|shuffleboard\ voucher\ benefit\ worth\ using|shuffleboard\ voucher\ benefits\ worth\ using|shuffleboard\ voucher\ benefit–perk|shuffleboard\ voucher\ benefits–perk|shuffleboard\ voucher\ benefit\ \-\ gift|shuffleboard\ voucher\ benefit\ —\ gift|shuffleboard\ voucher\ benefit\ \-\ grant|shuffleboard\ voucher\ benefit\ —\ grant|shuffleboard\ voucher\ benefit﻿policy|shuffleboard\ voucher\ benefits﻿policy|shuffleboard\ voucher\ benefit​policy|shuffleboard\ voucher\ benefit\ ​policy|shuffleboard\ voucher\ benefit\ ﻿policy|shuffleboard\ voucher\ benefits\ ﻿\ policy|redeem\ shuffleboard\ voucher\ benefits\ package|claim\ shuffleboard\ voucher\ benefits\ plan|shuffleboard\ voucher\ benefit\ scheme\ worth\ \$585|shuffleboard\ voucher\ benefit\ package\ worth\ \$585|shuffleboard\ voucher\ benefit\ for\ agency\ workers|shuffleboard\ voucher\ benefits\ for\ agency\ workers|shuffleboard\ voucher\ benefit\ offer\ hybrid|shuffleboard\ voucher\ benefits\ policy\ hybrid|shuffleboard\ voucher\ benefit\ worth\ \$5011\.|shuffleboard\ voucher\ benefit\ worth\ \$5013|shuffleboard\ voucher\ benefits\ worth\ \$5013|shuffleboard\ voucher\ benefit\ worth\ \$5014|shuffleboard\ voucher\ benefit\ worth\ keeping|shuffleboard\ voucher\ benefits\ worth\ keeping|shuffleboard\ voucher\ benefit–reward|shuffleboard\ voucher\ benefits–reward|shuffleboard\ voucher\ benefit\ \-\ award|shuffleboard\ voucher\ benefit\ —\ award|shuffleboard\ voucher\ benefit\ \-\ prize|shuffleboard\ voucher\ benefit\ —\ prize|shuffleboard\ voucher\ benefit﻿offer|shuffleboard\ voucher\ benefits﻿offer|shuffleboard\ voucher\ benefit​offer|shuffleboard\ voucher\ benefit\ ​offer|shuffleboard\ voucher\ benefit\ ﻿offer|shuffleboard\ voucher\ benefits\ ﻿\ offer|redeem\ shuffleboard\ voucher\ benefit\ policy|claim\ shuffleboard\ voucher\ benefit\ offer|shuffleboard\ voucher\ benefit\ policy\ worth\ \$586|shuffleboard\ voucher\ benefit\ offer\ worth\ \$586|shuffleboard\ voucher\ benefit\ for\ freelance\ workers|shuffleboard\ voucher\ benefits\ for\ freelance\ workers|shuffleboard\ voucher\ benefit\ bonus\ hybrid|shuffleboard\ voucher\ benefits\ reward\ hybrid|shuffleboard\ voucher\ benefit\ worth\ \$5013\.|shuffleboard\ voucher\ benefit\ worth\ \$5015|shuffleboard\ voucher\ benefits\ worth\ \$5015|shuffleboard\ voucher\ benefit\ worth\ \$5016|shuffleboard\ voucher\ benefit\ worth\ retaining|shuffleboard\ voucher\ benefits\ worth\ retaining|shuffleboard\ voucher\ benefit–award|shuffleboard\ voucher\ benefits–award|shuffleboard\ voucher\ benefit\ \-\ stipend|shuffleboard\ voucher\ benefit\ —\ stipend|shuffleboard\ voucher\ benefit\ \-\ allowance|shuffleboard\ voucher\ benefit\ —\ allowance|shuffleboard\ voucher\ benefit﻿bonus|shuffleboard\ voucher\ benefits﻿bonus|shuffleboard\ voucher\ benefit​bonus|shuffleboard\ voucher\ benefit\ ​bonus|shuffleboard\ voucher\ benefit\ ﻿bonus|shuffleboard\ voucher\ benefits\ ﻿\ bonus|redeem\ shuffleboard\ voucher\ benefit\ bonus|claim\ shuffleboard\ voucher\ benefit\ voucher|shuffleboard\ voucher\ benefit\ bonus\ worth\ \$587|shuffleboard\ voucher\ benefit\ voucher\ worth\ \$587|shuffleboard\ voucher\ benefit\ for\ salaried\ workers|shuffleboard\ voucher\ benefits\ for\ salaried\ workers|shuffleboard\ voucher\ benefit\ voucher\ hybrid|shuffleboard\ voucher\ benefits\ bonus\ hybrid|shuffleboard\ voucher\ benefit\ worth\ \$5015\.|shuffleboard\ voucher\ benefit\ worth\ \$5017|shuffleboard\ voucher\ benefits\ worth\ \$5017|shuffleboard\ voucher\ benefit\ worth\ \$5018|shuffleboard\ voucher\ benefit\ worth\ collecting|shuffleboard\ voucher\ benefits\ worth\ collecting|shuffleboard\ voucher\ benefit–prize|shuffleboard\ voucher\ benefits–prize|shuffleboard\ voucher\ benefit\ \-\ voucher|shuffleboard\ voucher\ benefit\ —\ voucher|shuffleboard\ voucher\ benefit\ \-\ ticket|shuffleboard\ voucher\ benefit\ —\ ticket|shuffleboard\ voucher\ benefit﻿voucher|shuffleboard\ voucher\ benefits﻿voucher|shuffleboard\ voucher\ benefit​voucher|shuffleboard\ voucher\ benefit\ ​voucher|shuffleboard\ voucher\ benefit\ ﻿voucher|shuffleboard\ voucher\ benefits\ ﻿\ voucher|redeem\ shuffleboard\ voucher\ benefit\ voucher|claim\ shuffleboard\ voucher\ benefit\ ticket|shuffleboard\ voucher\ benefit\ voucher\ worth\ \$588|shuffleboard\ voucher\ benefit\ ticket\ worth\ \$588|shuffleboard\ voucher\ benefit\ ticket\ hybrid|shuffleboard\ voucher\ benefits\ voucher\ hybrid|shuffleboard\ voucher\ benefit\ worth\ \$5017\.|shuffleboard\ voucher\ benefit\ worth\ \$5019|shuffleboard\ voucher\ benefits\ worth\ \$5019|shuffleboard\ voucher\ benefit\ worth\ \$5020|shuffleboard\ voucher\ benefit\ worth\ gathering|shuffleboard\ voucher\ benefits\ worth\ gathering|shuffleboard\ voucher\ benefit–ticket|shuffleboard\ voucher\ benefits–ticket|shuffleboard\ voucher\ benefit\ \-\ pass|shuffleboard\ voucher\ benefit\ —\ pass|shuffleboard\ voucher\ benefit\ \-\ credit|shuffleboard\ voucher\ benefit\ —\ credit|shuffleboard\ voucher\ benefit﻿ticket|shuffleboard\ voucher\ benefits﻿ticket|shuffleboard\ voucher\ benefit​ticket|shuffleboard\ voucher\ benefit\ ​ticket|shuffleboard\ voucher\ benefit\ ﻿ticket|shuffleboard\ voucher\ benefits\ ﻿\ ticket|redeem\ shuffleboard\ voucher\ benefit\ ticket|claim\ shuffleboard\ voucher\ benefit\ pass|shuffleboard\ voucher\ benefit\ pass\ worth\ \$589|shuffleboard\ voucher\ benefit\ credit\ worth\ \$589|shuffleboard\ voucher\ benefit\ pass\ hybrid|shuffleboard\ voucher\ benefits\ ticket\ hybrid|shuffleboard\ voucher\ benefit\ worth\ \$5019\.|shuffleboard\ voucher\ benefit\ worth\ \$5021|shuffleboard\ voucher\ benefits\ worth\ \$5021|shuffleboard\ voucher\ benefit\ worth\ \$5022|shuffleboard\ voucher\ benefit\ worth\ harvesting|shuffleboard\ voucher\ benefits\ worth\ harvesting|shuffleboard\ voucher\ benefit–pass|shuffleboard\ voucher\ benefits–pass|shuffleboard\ voucher\ benefit\ \-\ rental|shuffleboard\ voucher\ benefit\ —\ rental|shuffleboard\ voucher\ benefit﻿pass|shuffleboard\ voucher\ benefits﻿pass|shuffleboard\ voucher\ benefit​pass|shuffleboard\ voucher\ benefit\ ​pass|shuffleboard\ voucher\ benefit\ ﻿pass|shuffleboard\ voucher\ benefits\ ﻿\ pass|redeem\ shuffleboard\ voucher\ benefit\ pass|claim\ shuffleboard\ voucher\ benefit\ allowance|shuffleboard\ voucher\ benefit\ allowance\ worth\ \$590|shuffleboard\ voucher\ benefit\ rental\ worth\ \$590|shuffleboard\ voucher\ benefit\ for\ permanent\ workers|shuffleboard\ voucher\ benefits\ for\ permanent\ workers|shuffleboard\ voucher\ benefit\ allowance\ hybrid|shuffleboard\ voucher\ benefits\ pass\ hybrid|shuffleboard\ voucher\ benefit\ worth\ \$5021\.|shuffleboard\ voucher\ benefit\ worth\ \$5023|shuffleboard\ voucher\ benefits\ worth\ \$5023|shuffleboard\ voucher\ benefit\ worth\ \$5024|shuffleboard\ voucher\ benefit\ worth\ storing|shuffleboard\ voucher\ benefits\ worth\ storing|shuffleboard\ voucher\ benefit–rental|shuffleboard\ voucher\ benefits–rental|shuffleboard\ voucher\ benefit\ \-\ lease|shuffleboard\ voucher\ benefit\ —\ lease|shuffleboard\ voucher\ benefit\ \-\ hire|shuffleboard\ voucher\ benefit\ —\ hire|shuffleboard\ voucher\ benefit﻿rental|shuffleboard\ voucher\ benefits﻿rental|shuffleboard\ voucher\ benefit​rental|shuffleboard\ voucher\ benefit\ ​rental|shuffleboard\ voucher\ benefit\ ﻿rental|shuffleboard\ voucher\ benefits\ ﻿\ rental|redeem\ shuffleboard\ voucher\ benefit\ rental|claim\ shuffleboard\ voucher\ benefit\ lease|shuffleboard\ voucher\ benefit\ lease\ worth\ \$591|shuffleboard\ voucher\ benefit\ hire\ worth\ \$591|shuffleboard\ voucher\ benefit\ for\ union\ workers|shuffleboard\ voucher\ benefits\ for\ union\ workers|shuffleboard\ voucher\ benefit\ lease\ hybrid|shuffleboard\ voucher\ benefits\ rental\ hybrid|shuffleboard\ voucher\ benefit\ worth\ \$5023\.|shuffleboard\ voucher\ benefit\ worth\ \$5025|shuffleboard\ voucher\ benefits\ worth\ \$5025|shuffleboard\ voucher\ benefit\ worth\ \$5026|shuffleboard\ voucher\ benefit\ worth\ banking|shuffleboard\ voucher\ benefits\ worth\ banking|shuffleboard\ voucher\ benefit–lease|shuffleboard\ voucher\ benefits–lease|shuffleboard\ voucher\ benefit\ \-\ deposit|shuffleboard\ voucher\ benefit\ —\ deposit|shuffleboard\ voucher\ benefit\ \-\ subsidy|shuffleboard\ voucher\ benefit\ —\ subsidy|shuffleboard\ voucher\ benefit﻿lease|shuffleboard\ voucher\ benefits﻿lease|shuffleboard\ voucher\ benefit​lease|shuffleboard\ voucher\ benefit\ ​lease|shuffleboard\ voucher\ benefit\ ﻿lease|shuffleboard\ voucher\ benefits\ ﻿\ lease|redeem\ shuffleboard\ voucher\ benefit\ lease|claim\ shuffleboard\ voucher\ benefit\ deposit|shuffleboard\ voucher\ benefit\ deposit\ worth\ \$592|shuffleboard\ voucher\ benefit\ subsidy\ worth\ \$592|shuffleboard\ voucher\ benefit\ for\ night\ workers|shuffleboard\ voucher\ benefits\ for\ night\ workers|shuffleboard\ voucher\ benefit\ deposit\ hybrid|shuffleboard\ voucher\ benefits\ lease\ hybrid|shuffleboard\ voucher\ benefit\ worth\ \$5025\.|shuffleboard\ voucher\ benefit\ worth\ \$5027|shuffleboard\ voucher\ benefits\ worth\ \$5027|shuffleboard\ voucher\ benefit\ worth\ \$5028|shuffleboard\ voucher\ benefit\ worth\ saving|shuffleboard\ voucher\ benefits\ worth\ saving|shuffleboard\ voucher\ benefit–deposit|shuffleboard\ voucher\ benefits–deposit|shuffleboard\ voucher\ benefit﻿deposit|shuffleboard\ voucher\ benefits﻿deposit|shuffleboard\ voucher\ benefit​deposit|shuffleboard\ voucher\ benefit\ ​deposit|shuffleboard\ voucher\ benefit\ ﻿deposit|shuffleboard\ voucher\ benefits\ ﻿\ deposit|redeem\ shuffleboard\ voucher\ benefit\ deposit|shuffleboard\ voucher\ benefit\ lease\ worth\ \$593|shuffleboard\ voucher\ benefit\ credit\ worth\ \$593|shuffleboard\ voucher\ benefit\ for\ day\ workers|shuffleboard\ voucher\ benefits\ for\ day\ workers|shuffleboard\ voucher\ benefits\ deposit\ hybrid|shuffleboard\ voucher\ benefit\ worth\ \$5027\.)[.!)]?$/.test(x));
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
