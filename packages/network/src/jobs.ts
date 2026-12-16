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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:sprint\ ticket\ benefit|sprint\ ticket\ benefit\ program|sprint\ ticket\ provided\ benefit|sprint\ ticket\ allowance\ benefit|sprint\ ticket\ stipend\ benefit|sprint\ ticket\ coverage\ benefit|sprint\ ticket\ perk\ benefit\ program|sprint\ ticket\ access\ benefit\ program|sprint\ ticket\ benefit\ provided|employee\ sprint\ ticket\ benefit|sprint\ ticket\ benefit\ program\ provided|sprint\ ticket\ benefits|sprint\ ticket\ benefit\ included|sprint\ ticket\ benefit\ package|includes\ sprint\ ticket\ benefit|free\ sprint\ ticket\ benefit|sprint\ ticket\ benefit\-program|sprint\-ticket\ benefit\-program|sprint\ ticket\ benefit\ plan|sprint\ ticket\ benefit\ offered|sprint\ ticket\ benefits\ program|sprint\ ticket\-benefit|sprint\-ticket\ benefit|sprint\-ticket\-benefit|sprint\ ticket\-benefit\ program|sprint\ ticket\ benefits\ package|employee\ sprint\ ticket\ benefits|sprint\ ticket\ benefits\ included|sprint\-ticket\ benefits|sprint\ ticket\ benefits\ plan|sprint\ ticket\ benefits\ offered|includes\ sprint\ ticket\ benefits|free\ sprint\ ticket\ benefits|a\ sprint\ ticket\ benefit|the\ sprint\ ticket\ benefit|\(sprint\ ticket\ benefit\)|sprint\ ticket\ benefit\?|sprint\ ticket\ benefit:|sprint\ ticket\ benefits\ program\ provided|sprint–ticket\ benefit|a\ sprint\ ticket\ benefits|the\ sprint\ ticket\ benefits|free\ sprint\ ticket\ benefits\ program|includes\ sprint\ ticket\ benefit\ program|free\ sprint\ ticket\ benefit\ program|sprint\ ticket\ benefit\ available|sprint\ ticket\ benefits\ available|employee\ sprint\ ticket\ benefits\ program|our\ sprint\ ticket\ benefit|with\ sprint\ ticket\ benefit|sprint\ ticket–benefit|sprint\ ticket\ benefit\ for\ employees|sprint\ ticket\ benefits\ for\ employees|sprint\ ticket\ benefit\ for\ all\ employees|sprint\ ticket\ benefits\ for\ all\ employees|sprint\ ticket\ benefit\ for\ staff|sprint\ ticket\ benefits\ for\ staff|sprint\ ticket\ benefit\ for\ all\ staff|sprint\ ticket\ benefits\ for\ all\ staff|sprint—ticket\ benefit|sprint\ ticket—benefit|sprint—ticket\ benefits|sprint\ ticket—benefits|sprint–ticket\ benefits|sprint\ ticket–benefits|sprint\ ticket\-benefits|sprint\-ticket\-benefits|sprint\ ticket\-benefits\ program|sprint\-ticket\ benefits\ program|sprint\-ticket\ benefit\ program|sprint\-ticket\ benefit\ plan|sprint\-ticket\ benefits\ plan|sprint\ ticket\ benefit\ programs|sprint\ ticket\ benefits\ programs|sprint\ ticket\ benefits\-program|sprint–ticket\ benefit\ program|sprint—ticket\ benefit\ program|a\ sprint\ ticket\ benefit\ program|the\ sprint\ ticket\ benefit\ program|a\ sprint\ ticket\ benefits\ program|sprint–ticket–benefit|sprint–ticket–benefits|sprint—ticket—benefit|sprint\ ticket\ benefit\ for\ team|sprint\ ticket\ benefits\ for\ team|sprint\ ticket\ benefit\ for\ the\ team|sprint\ ticket\ benefits\ for\ the\ team|including\ sprint\ ticket\ benefit|including\ sprint\ ticket\ benefits|includes\ a\ sprint\ ticket\ benefit|includes\ the\ sprint\ ticket\ benefit|including\ a\ sprint\ ticket\ benefit|including\ the\ sprint\ ticket\ benefit|your\ sprint\ ticket\ benefit|sprint\ ticket\ benefit\ packages|sprint\ ticket\ benefit\ plans|sprint\ ticket\ benefits\ packages|sprint\ ticket\ benefits\ plans|sprint\ ticket\ benefit\ for\ everyone|sprint\ ticket\ benefits\ for\ everyone|sprint\ ticket\ benefit\ for\ members|sprint\ ticket\ benefit\ for\ workers|sprint—ticket—benefits|sprint\ ticket\ benefit\ for\ team\ members|sprint\ ticket\ benefits\ for\ team\ members|sprint\ ticket\ benefit\ for\ colleagues|sprint\ ticket\ benefits\ for\ colleagues|sprint\ ticket\ benefit\ for\ teammates|sprint\ ticket\ benefits\ for\ teammates|sprint\ ticket\ benefits\ for\ workers|sprint\ ticket\ benefit\ for\ all\ workers|sprint\ ticket\ benefit\ for\ personnel|sprint\ ticket\ benefits\ for\ personnel|sprint\ ticket\ benefits\ for\ all\ workers|sprint\ ticket\ benefit\ for\ all\ colleagues|sprint\ ticket\ benefit\ for\ all\ teammates|sprint\ ticket\ benefits\ for\ all\ teammates|sprint\ ticket\ benefit\ for\ all\ personnel|sprint\ ticket\ benefits\ for\ all\ personnel|sprint\ ticket\ benefits\ for\ all\ members|sprint\ ticket\ benefit\ for\ all\ members|sprint\ ticket\ benefit\ program\ for\ employees|sprint\ ticket\ benefits\ program\ for\ employees|sprint\ ticket\ benefit\ plan\ for\ staff|sprint\ ticket\ benefits\ plan\ for\ staff|sprint\ ticket\ benefit\ program\ for\ staff|sprint\ ticket\ benefit\ plan\ for\ employees|sprint\ ticket\ benefits\ program\ for\ staff|sprint\ ticket\ benefits\ plan\ for\ employees|sprint\ ticket\ benefit\ for\ our\ staff|sprint\ ticket\ benefits\ for\ our\ staff|sprint\ ticket\ benefit\ for\ our\ team|sprint\ ticket\ benefits\ for\ our\ team|sprint\ ticket\ benefit\ for\ our\ employees|employee\ sprint\ ticket\ benefit\ program|employee\ sprint\ ticket\ benefit\ plan|employees\ sprint\ ticket\ benefit\ program|staff\ sprint\ ticket\ benefit\ program|monthly\ sprint\ ticket\ benefit|monthly\ sprint\ ticket\ benefits|monthly\ sprint\ ticket\ benefit\ program|monthly\ sprint\ ticket\ benefits\ program|monthly\ sprint\ ticket\ benefit\ plan|monthly\ sprint\ ticket\ benefits\ plan|free\ sprint\ ticket\ benefit\ plan|free\ sprint\ ticket\ benefits\ plan|sprint\ ticket\ benefit\ plan\ provided|sprint\ ticket\ benefits\ plan\ provided|sprint\ ticket\ benefit\ package\ provided|our\ sprint\ ticket\ benefits|sprint\-ticket\ benefit\ for\ staff|sprint\-ticket\ benefits\ for\ staff|sprint\-ticket\ benefit\ for\ employees|sprint\-ticket\ benefit\ for\ team|sprint\-ticket\ benefit\ for\ all\ employees|sprint\-ticket\ benefit\ for\ all\ staff|sprint\ ticket\ benefit\ for\ contractors|sprint\ ticket\ benefits\ for\ contractors|sprint\ ticket\ benefit\ scheme|sprint\ ticket\ benefits\ scheme|a\ sprint\-ticket\-benefit|a\ sprint\-ticket\ benefit|a\ sprint\ ticket\-benefit|the\ sprint\-ticket\-benefit|the\ sprint\-ticket\ benefits|the\ sprint\ ticket\-benefits|the\ sprint\-ticket\-benefits|sprint\-ticket\ benefits\ programs|sprint\-ticket\-benefits\ programs|sprint\ ticket\-benefits\ programs|annual\ sprint\ ticket\ benefit|annual\ sprint\ ticket\ benefits|annual\ sprint\ ticket\ benefit\ program|annual\ sprint\ ticket\ benefit\ plan|sprint\ ticket\ benefit\ for\ interns|sprint\ ticket\ benefits\ for\ interns|sprint\ ticket\ benefit\ program\ for\ interns|generous\ sprint\ ticket\ benefit|generous\ sprint\ ticket\ benefits|sprint\ ticket\ benefit\ for\ you|sprint\ ticket\ benefits\ for\ you|with\ a\ sprint\ ticket\ benefit|with\ a\ sprint\ ticket\ benefits|sprint\ ticket\ benefit\ program\ for\ team|sprint\ ticket\ benefits\ program\ for\ team|sprint\ ticket\ benefit\ plan\ for\ team|sprint\ ticket\ benefits\ plan\ for\ team|sprint\ ticket\ benefit\ program\ for\ the\ team|sprint\ ticket\ benefit\ plan\ for\ the\ team|sprint\ ticket\ benefit\ program\ for\ our\ team|sprint\ ticket\ benefit\ plan\ for\ our\ team|sprint\ ticket\ benefit\ package\ for\ team|sprint\ ticket\ benefits\ package\ for\ team|sprint\ ticket\ benefit\ programs\ for\ team|sprint\ ticket\ benefit\ plans\ for\ team|sprint\ ticket\ benefit\ for\ new\ hires|sprint\ ticket\ benefits\ for\ new\ hires|sprint\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ sprint\ ticket\ benefit|quarterly\ sprint\ ticket\ benefits|quarterly\ sprint\ ticket\ benefit\ program|quarterly\ sprint\ ticket\ benefit\ plan|sprint\ tickets\ benefit|sprint\ tickets\ benefits|sprint\ ticket\ benefit\ monthly|sprint\ ticket\ benefits\ monthly|wellness\ sprint\ ticket\ benefit|sprint\ ticket\ benefit\.\.\.|sprint\ ticket\ benefit\ program\ for\ all\ employees|sprint\ ticket\ benefit\ plan\ for\ all\ staff|sprint\ ticket\ benefit\ package\ for\ employees|sprint\ ticket\ benefit\ program\ for\ contractors|sprint\ ticket\ benefit\ scheme\ for\ employees|sprint\ ticket\ benefit\ for\ all\ team\ members|sprint\ ticket\ benefit\ available\ for\ employees|sprint\ ticket\ benefit\ included\ for\ staff|sprint\ ticket\ benefit\ stipend|sprint\ ticket\ benefit\ of\ \$100|sprint\ ticket\ benefits\ program\ for\ all\ employees|sprint\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ sprint\ ticket\ benefit|free\ monthly\ sprint\ ticket\ benefits|monthly\ free\ sprint\ ticket\ benefit|free\ weekly\ sprint\ ticket\ benefit|free\ annual\ sprint\ ticket\ benefit|free\ quarterly\ sprint\ ticket\ benefit|weekly\ sprint\ ticket\ benefit|weekly\ sprint\ ticket\ benefits|daily\ sprint\ ticket\ benefit|daily\ sprint\ ticket\ benefits|generous\ sprint\ ticket\ benefit\ program|generous\ sprint\ ticket\ benefits\ program|generous\ sprint\ ticket\ benefit\ plan|generous\ sprint\ ticket\ benefit\ package|monthly\ sprint\ ticket\ benefit\ package|monthly\ sprint\ ticket\ benefits\ package|annual\ sprint\ ticket\ benefit\ package|quarterly\ sprint\ ticket\ benefit\ package|weekly\ sprint\ ticket\ benefit\ package|monthly\ sprint\ ticket\ stipend\ benefit|sprint\ ticket\ benefit\ entitlement|sprint\ ticket\ benefits\ entitlement|sprint\ ticket\ benefit\ offer|sprint\ ticket\ benefits\ offer|sprint\ ticket\ benefit\ perk|sprint\ ticket\ benefits\ perk|sprint\ ticket\ benefit\ available\ for\ staff|sprint\ ticket\ benefit\ \(included\)|sprint\ ticket\ benefits\ \(included\)|free\ sprint\ ticket\ benefit\ for\ staff|free\ sprint\ ticket\ benefits\ for\ staff|free\ sprint\ ticket\ benefit\ for\ employees|free\ sprint\ ticket\ benefits\ for\ employees|free\ sprint\ ticket\ benefit\ for\ team|free\ sprint\ ticket\ benefit\ for\ all\ staff|free\ sprint\ ticket\ benefit\ for\ our\ staff|free\ sprint\ ticket\ benefit\ for\ our\ team|our\ sprint\ ticket\ benefit\ program|our\ sprint\ ticket\ benefits\ program|our\ sprint\ ticket\ benefit\ plan|our\ sprint\ ticket\ benefits\ plan|our\ sprint\ ticket\ benefit\ package|our\ sprint\ ticket\ benefits\ package|your\ sprint\ ticket\ benefit\ program|your\ sprint\ ticket\ benefit\ plan|sprint\ ticket\ benefit\ for\ remote\ staff|sprint\ ticket\ benefits\ for\ remote\ staff|sprint\ ticket\ benefit\ for\ remote\ employees|sprint\ ticket\ benefits\ for\ remote\ employees|sprint\ ticket\ benefit\ for\ remote\ team|sprint\ ticket\ benefit\ for\ remote\ workers|sprint\ ticket\ benefit\ for\ remote\ team\ members|remote\ sprint\ ticket\ benefit|remote\ sprint\ ticket\ benefits|remote\ sprint\ ticket\ benefit\ program|sprint\ ticket\ benefit\ for\ hybrid\ staff|sprint\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ sprint\ ticket\ benefit|sprint\ ticket\ benefit\ for\ on\-site\ staff|staff\ sprint\ ticket\ benefit|staff\ sprint\ ticket\ benefits|sprint\ ticket\ benefit\ schemes|sprint\ ticket\ benefits\ schemes|sprint\ ticket\ benefit\ of\ \$50|sprint\ ticket\ benefits\ of\ \$50|sprint\ ticket\ benefit\ of\ \$25|sprint\ ticket\ benefit\ of\ \$200|monthly\ free\ sprint\ ticket\ benefits|free\ monthly\ sprint\ ticket\ benefit\ program|with\ sprint\ ticket\ benefits|with\ the\ sprint\ ticket\ benefit|with\ the\ sprint\ ticket\ benefits|our\ sprint\ ticket\ benefit\ for\ staff|our\ sprint\ ticket\ benefits\ for\ staff|our\ sprint\ ticket\ benefit\ for\ employees|our\ sprint\ ticket\ benefit\ for\ team|your\ sprint\ ticket\ benefit\ for\ staff|sprint\ ticket\ benefits\ provided|sprint\ ticket\ benefit\ provided\ for\ staff|weekly\ sprint\ ticket\ benefit\ program|weekly\ sprint\ ticket\ benefits\ program|weekly\ sprint\ ticket\ benefit\ plan|daily\ sprint\ ticket\ benefit\ program|sprint\ ticket\ benefit\ for\ part\-timers|sprint\ ticket\ benefits\ for\ part\-timers|sprint\ ticket\ benefit\ for\ part\-time\ staff|sprint\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ sprint\ ticket\ benefit|complimentary\ sprint\ ticket\ benefits|sprint\ ticket\ benefit\ for\ vendors|sprint\ ticket\ benefits\ for\ vendors|sprint\ ticket\ benefit\ onsite|sprint\ ticket\ benefits\ onsite|sprint\ ticket\ benefit\ on\-site|sprint\ ticket\ benefit\ for\ seasonal\ staff|sprint\ ticket\ benefits\ for\ seasonal\ staff|sprint\ ticket\ benefit\ for\ temporary\ staff|sprint\ ticket\ benefits\ for\ temporary\ staff|sprint\ ticket\ benefit\ for\ contract\ staff|sprint\ ticket\ benefits\ for\ contract\ staff|sprint\ ticket\ benefits\ for\ on\-site\ staff|sprint\ ticket\ benefits\ for\ on\-site\ employees|sprint\ ticket\ benefits\ for\ hybrid\ staff|sprint\ ticket\ benefits\ for\ hybrid\ employees|sprint\ ticket\ benefit\ for\ hybrid\ team|sprint\ ticket\ benefits\ for\ hybrid\ team|sprint\ ticket\ benefits\ for\ remote\ workers|sprint\ ticket\ benefit\ for\ on\-site\ team|sprint\ ticket\ benefits\ for\ on\-site\ team|sprint\ ticket\ benefit\ for\ on\-site\ workers|sprint\ ticket\ benefits\ for\ on\-site\ workers|sprint\ ticket\ benefit\ included\ for\ everyone|sprint\ ticket\ benefits\ included\ for\ everyone|sprint\ ticket\ benefit\ \(free\)|sprint\ ticket\ benefits\ \(free\)|sprint\ ticket\ benefit\ for\ seasonal\ employees|sprint\ ticket\ benefit\ for\ temporary\ employees|seasonal\ sprint\ ticket\ benefit|temporary\ sprint\ ticket\ benefit|sprint\ ticket\ benefit\ for\ seasonal\ workers|sprint\ ticket\ benefits\ for\ seasonal\ workers|sprint\ ticket\ benefit\ for\ contract\ workers|sprint\ ticket\ benefits\ for\ contract\ workers|sprint\ ticket\ benefit\ for\ hybrid\ workers|sprint\ ticket\ benefits\ for\ hybrid\ workers|sprint\ ticket\ benefit\ options|sprint\ ticket\ benefits\ options|sprint\ ticket\ benefit\ option|sprint\ ticket\ benefit\ for\ volunteers|sprint\ ticket\ benefits\ for\ volunteers|sprint\ ticket\ benefits\?|sprint\ ticket\ benefits:|sprint\ ticket\ benefits\.|sprint\ ticket\ benefits!|sprint\ ticket\ benefits\)|sprint\ ticket\ benefit\ included\ for\ all|employees\ sprint\ ticket\ benefit|employees\ sprint\ ticket\ benefits|a\ sprint\ ticket\ benefit\ for\ employees|a\ sprint\ ticket\ benefit\ for\ staff|the\ sprint\ ticket\ benefit\ for\ employees|the\ sprint\ ticket\ benefit\ for\ staff|sprint\ ticket\ benefit\ for\ the\ whole\ team|sprint\ ticket\ benefits\ for\ the\ whole\ team|sprint\ ticket\ benefit\ for\ everybody|sprint\ ticket\ benefits\ for\ everybody|paid\ sprint\ ticket\ benefit|paid\ sprint\ ticket\ benefits|sprint\ ticket\ benefit\ reimbursement|sprint\ ticket\ benefits\ reimbursement|sprint\ ticket\ benefit\ for\ new\ staff|sprint\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ sprint\ ticket\ benefit|includes\ generous\ sprint\ ticket\ benefit|sprint\ ticket\ benefit\ for\ new\ employees|sprint\ ticket\ benefits\ for\ new\ employees|sprint\ ticket\ benefit\ for\ all|sprint\ ticket\ benefits\ for\ all|sprint\ ticket\ benefit\ for\ the\ staff|sprint\ ticket\ benefits\ for\ the\ staff|sprint\ ticket\ benefit\ for\ the\ employees|sprint\ ticket\ benefits\ for\ the\ employees|sprint\ ticket\ benefit\ for\ people|sprint\ ticket\ benefits\ for\ people|sprint\ ticket\ benefit\ for\ the\ office|sprint\ ticket\ benefits\ for\ the\ office|offers\ sprint\ ticket\ benefit|offers\ sprint\ ticket\ benefits|sprint\ ticket\ benefit\ at\ no\ cost|sprint\ ticket\ benefits\ at\ no\ cost|sprint\ ticket\ benefit\ annually|sprint\ ticket\ benefits\ annually|sprint\ ticket\ benefit\ yearly|sprint\ ticket\ benefits\ yearly|sprint\ ticket\ benefit\ for\ staff\ members|sprint\ ticket\ benefits\ for\ staff\ members|sprint\ ticket\ benefit\ of\ \$75|sprint\ ticket\ benefit\ of\ \$150|sprint\ ticket\ benefit\ of\ \$1000|yearly\ sprint\ ticket\ benefit|yearly\ sprint\ ticket\ benefits|we\ offer\ a\ sprint\ ticket\ benefit|we\ offer\ sprint\ ticket\ benefit|sprint\ ticket\ benefit\ applies|sprint\ ticket\ benefits\ apply|sprint\ ticket\ benefit\ eligibility|sprint\ ticket\ benefits\ eligibility|sprint\ ticket\ benefit\ for\ freelancers|sprint\ ticket\ benefits\ for\ freelancers|sprint\ ticket\ benefit\ for\ gig\ workers|sprint\ ticket\ benefit\ for\ shift\ workers|sprint\ ticket\ benefit\ for\ night\ staff|sprint\ ticket\ benefit\ for\ weekend\ staff|sprint\ ticket\ benefit\ for\ hourly\ staff|sprint\ ticket\ benefit\ for\ managers|sprint\ ticket\ benefit\ for\ directors|sprint\ ticket\ benefit\ for\ drivers|sprint\ ticket\ benefit\ for\ nurses|sprint\ ticket\ benefit\ for\ trainees|sprint\ ticket\ benefit\ for\ part\-time\ workers|sprint\ ticket\ benefits\ for\ part\-time\ workers|sprint\ ticket\ benefit\ for\ full\-time\ workers|sprint\ ticket\ benefits\ for\ full\-time\ workers|sprint\ ticket\ benefit\ for\ our\ contractors|sprint\ ticket\ benefits\ for\ our\ contractors|sprint\ ticket\ benefit\ of\ \$250|sprint\ ticket\ benefit\ of\ \$300|sprint\ ticket\ benefit\ worth\ \$100|sprint\ ticket\ benefit\ worth\ \$500|sprint\ ticket\ benefit\ up\ to\ \$100|sprint\ ticket\ benefits\ up\ to\ \$100|sprint\ ticket\ benefit\ \(monthly\)|sprint\ ticket\ benefits\ \(monthly\)|sprint\ ticket\ benefit\ \(remote\)|sprint\ ticket\ benefit\ \(for\ employees\)|sprint\ ticket\ benefit\ subsidy|sprint\ ticket\ benefit\ discount|sprint\ ticket\ benefit\ voucher|subsidized\ sprint\ ticket\ benefit|subsidized\ sprint\ ticket\ benefits|company\ sprint\ ticket\ benefit|company\ sprint\ ticket\ benefits|sprint\ ticket\ benefit\ –\ program|sprint\ ticket\ benefit\ –\ included|sprint\ ticket\ benefit!!|sprint\ ticket\ benefits!!|sprint\ ticket\ benefit!\?|sprint\ ticket\ benefit\ for\ students|sprint\ ticket\ benefits\ for\ students|sprint\ ticket\ benefit\ for\ learners|sprint\ ticket\ benefits\ for\ learners|sprint\ ticket\ benefit\ for\ pupils|sprint\ ticket\ benefit\ for\ teachers|sprint\ ticket\ benefit\ for\ parents|sprint\ ticket\ benefit\ for\ graduates|sprint\ ticket\ benefit\ for\ alumni|sprint\ ticket\ benefit\ for\ a\ student|student\ sprint\ ticket\ benefit|student\ sprint\ ticket\ benefits|sprint\ ticket\ benefit\ credit|sprint\ ticket\ benefits\ credit|sprint\ ticket\ benefit\ credits|sprint\ ticket\ benefit\ worth\ \$250|sprint\ ticket\ benefits\ worth\ \$250|sprint\ ticket\ benefit\ worth\ \$50|sprint\ ticket\ benefit\ worth\ \$200|sprint\ ticket\ benefit\ worth\ \$75|sprint\ ticket\ benefit\ worth\ \$150|sprint\ ticket\ benefit\ of\ \$500|sprint\ ticket\ benefits\ of\ \$500|sprint\ ticket\ benefit\ up\ to\ \$250|sprint\ ticket\ benefits\ up\ to\ \$250|sprint\ ticket\ benefit\ allowance|sprint\ ticket\ benefits\ allowance|sprint\ ticket\ benefit\ cashback|sprint\ ticket\ benefit\ rebate|sprint\ ticket\ benefit\ refund|sprint\ ticket\ benefit\-programs|sprint\ ticket\ benefits\-programs|sprint\ ticket\ benefit\-plans|sprint\ ticket\ benefit\-packages|sprint\ ticket\ benefit–program|sprint\ ticket\ benefit–programs|sprint\ ticket\ benefit–plan|sprint\ ticket\ benefit–plans|sprint\ ticket\ benefit–package|sprint\ ticket\ benefit–packages|sprint\ ticket\ benefits–program|sprint\ ticket\ benefits–programs|sprint\ ticket\ benefit—program|sprint\ ticket\ benefit—programs|sprint\ ticket\ benefit—plan|sprint\ ticket\ benefit—package|sprint\ ticket\ benefit\ \(staff\)|sprint\ ticket\ benefits\ \(staff\)|sprint\ ticket\ benefit\ \(employees\)|sprint\ ticket\ benefit\ \(team\)|sprint\ ticket\ benefit\ \(all\ staff\)|sprint\ ticket\ benefit\ \(everyone\)|sprint\ ticket\ benefit\ \(for\ staff\)|no\ sprint\ ticket\ benefit|no\ sprint\ ticket\ benefits|sprint\ ticket\ benefit\ policy|sprint\ ticket\ benefits\ policy|sprint\ ticket\ benefit\ policies|sprint\ ticket\ benefits–plan|sprint\ ticket\ benefits–plans|sprint\ ticket\ benefits–package|sprint\ ticket\ benefits–packages|sprint\ ticket\ benefits—program|sprint\ ticket\ benefits—programs|sprint\ ticket\ benefits—plan|sprint\ ticket\ benefits—plans|sprint\ ticket\ benefits—package|sprint\ ticket\ benefits—packages|sprint\ ticket\ benefit—plans|sprint\ ticket\ benefit—packages|sprint\ ticket\ benefit\-perk|sprint\ ticket\ benefit\-perks|sprint\ ticket\ benefits\-perk|sprint\ ticket\ benefit\-scheme|sprint\ ticket\ benefit\-schemes|sprint\ ticket\ benefit\-option|sprint\ ticket\ benefit\-options|sprint\ ticket\ benefit\-policy|sprint\ ticket\ benefit\-policies|sprint\ ticket\ benefit\-entitlement|sprint\ ticket\ benefit\-reimbursement|sprint\ ticket\ benefit\-stipend|sprint\ ticket\ benefit\-allowance|a\ sprint\ ticket\ benefit\ plan|a\ sprint\ ticket\ benefit\ plans|a\ sprint\ ticket\ benefit\ package|a\ sprint\ ticket\ benefit\ packages|a\ sprint\ ticket\ benefits\ plan|a\ sprint\ ticket\ benefits\ package|a\ sprint\ ticket\ benefit\ perk|a\ sprint\ ticket\ benefit\ scheme|a\ sprint\ ticket\ benefit\ policy|the\ sprint\ ticket\ benefit\ plan|the\ sprint\ ticket\ benefit\ package|the\ sprint\ ticket\ benefits\ plan|the\ sprint\ ticket\ benefits\ package|the\ sprint\ ticket\ benefit\ perk|the\ sprint\ ticket\ benefit\ scheme|sprint\ ticket\ benefit\ today|sprint\ ticket\ benefits\ today|sprint\ ticket\ benefit\ now|sprint\ ticket\ benefits\ now|sprint\ ticket\ benefit\ plan\ today|sprint\ ticket\ benefit\ program\ today|sprint\ ticket\ benefit\ of\ \$400|sprint\ ticket\ benefits\ of\ \$400|sprint\ ticket\ benefit\ worth\ \$400|sprint\ ticket\ benefits\ worth\ \$400|sprint\ ticket\ benefit\ up\ to\ \$400|sprint\ ticket\ benefits\ up\ to\ \$400|sprint\ ticket\ benefit\ of\ \$600|sprint\ ticket\ benefits\ of\ \$600|sprint\ ticket\ benefit\ worth\ \$600|sprint\ ticket\ benefits\ worth\ \$600|sprint\ ticket\ benefit\ up\ to\ \$600|sprint\ ticket\ benefits\ up\ to\ \$600|sprint\ ticket\ benefit\ of\ \$800|sprint\ ticket\ benefits\ of\ \$800|sprint\ ticket\ benefit\ worth\ \$800|sprint\ ticket\ benefits\ worth\ \$800|sprint\ ticket\ benefit\ up\ to\ \$800|sprint\ ticket\ benefits\ up\ to\ \$800|sprint\ ticket\ benefit\ for\ dads|sprint\ ticket\ benefits\ for\ dads|sprint\ ticket\ benefit\ for\ fathers|sprint\ ticket\ benefits\ for\ fathers|sprint\ ticket\ benefits\ for\ parents|sprint\ ticket\ benefit\ for\ crew|sprint\ ticket\ benefits\ for\ crew|sprint\ ticket\ benefit\ for\ aides|sprint\ ticket\ benefits\ for\ aides|sprint\ ticket\ benefit\ for\ temps|sprint\ ticket\ benefits\ for\ temps|sprint\ ticket\ benefit\ for\ helpers|sprint\ ticket\ benefits\ for\ helpers|sprint\ ticket\ benefit\ for\ apprentices|sprint\ ticket\ benefits\ for\ apprentices|sprint\ ticket\ benefit\ for\ applicants|sprint\ ticket\ benefits\ for\ applicants|sprint\ ticket\ benefit\ for\ candidates|sprint\ ticket\ benefits\ for\ candidates|sprint\ ticket\ benefit\ for\ executives|sprint\ ticket\ benefits\ for\ executives|sprint\ ticket\ benefit\ bonus|sprint\ ticket\ benefits\ bonus|sprint\ ticket\ benefit\ grant|sprint\ ticket\ benefits\ grant|sprint\ ticket\ benefit\ points|sprint\ ticket\ benefits\ points|sprint\ ticket\ benefit\ reward|sprint\ ticket\ benefits\ reward|sprint\ ticket\ benefit\ coverage|sprint\ ticket\ benefits\ coverage|sprint\ ticket\ benefit\ fund|sprint\ ticket\ benefits\ fund|sprint\ ticket\ benefit\ support|sprint\ ticket\ benefits\ support|additional\ sprint\ ticket\ benefit|additional\ sprint\ ticket\ benefits|extra\ sprint\ ticket\ benefit|extra\ sprint\ ticket\ benefits|sprint\ ticket\ benefit\ \$400|sprint\ ticket\ benefits\ \$400|sprint\ ticket\ benefit\ \$600|sprint\ ticket\ benefits\ \$600|sprint\ ticket\ benefit\ \$800|sprint\ ticket\ benefits\ \$800|sprint\ ticket\ benefit\ \$900|sprint\ ticket\ benefits\ \$900|sprint\ ticket\ benefit\ of\ \$900|sprint\ ticket\ benefits\ of\ \$900|sprint\ ticket\ benefit\ worth\ \$900|sprint\ ticket\ benefits\ worth\ \$900|sprint\ ticket\ benefit\ up\ to\ \$900|sprint\ ticket\ benefits\ up\ to\ \$900|sprint\ ticket\ benefit\ for\ moms|sprint\ ticket\ benefits\ for\ moms|sprint\ ticket\ benefit\ for\ mothers|sprint\ ticket\ benefits\ for\ mothers|sprint\ ticket\ benefit\ for\ kids|sprint\ ticket\ benefits\ for\ kids|sprint\ ticket\ benefit\ for\ children|sprint\ ticket\ benefits\ for\ children|sprint\ ticket\ benefit\ for\ seniors|sprint\ ticket\ benefits\ for\ seniors|sprint\ ticket\ benefit\ for\ retirees|sprint\ ticket\ benefits\ for\ retirees|sprint\ ticket\ benefit\ for\ veterans|sprint\ ticket\ benefits\ for\ veterans|sprint\ ticket\ benefit\ for\ spouses|sprint\ ticket\ benefits\ for\ spouses|sprint\ ticket\ benefit\ for\ partners|sprint\ ticket\ benefits\ for\ partners|sprint\ ticket\ benefit\ for\ families|sprint\ ticket\ benefits\ for\ families|sprint\ ticket\ benefit\ for\ dependents|sprint\ ticket\ benefits\ for\ dependents|sprint\ ticket\ benefit\ card|sprint\ ticket\ benefits\ card|sprint\ ticket\ benefit\ pass|sprint\ ticket\ benefits\ pass|sprint\ ticket\ benefit\ access|sprint\ ticket\ benefits\ access|sprint\ ticket\ benefit\ entry|sprint\ ticket\ benefits\ entry|sprint\ ticket\ benefit\ \$1000|sprint\ ticket\ benefits\ \$1000|sprint\ ticket\ benefit\ worth\ \$1000|sprint\ ticket\ benefits\ worth\ \$1000|sprint\ ticket\ benefit\ up\ to\ \$1000|sprint\ ticket\ benefits\ up\ to\ \$1000|sprint\ ticket\ benefit\ \$125|sprint\ ticket\ benefits\ \$125|sprint\ ticket\ benefit\ \$175|sprint\ ticket\ benefits\ \$175|sprint\ ticket\ benefit\ for\ grandparents|sprint\ ticket\ benefits\ for\ grandparents|sprint\ ticket\ benefit\ for\ toddlers|sprint\ ticket\ benefits\ for\ toddlers|sprint\ ticket\ benefit\ for\ infants|sprint\ ticket\ benefits\ for\ infants|sprint\ ticket\ benefit\ for\ babies|sprint\ ticket\ benefits\ for\ babies|sprint\ ticket\ benefit\ for\ teens|sprint\ ticket\ benefits\ for\ teens|sprint\ ticket\ benefit\ for\ teenagers|sprint\ ticket\ benefits\ for\ teenagers|sprint\ ticket\ benefit\ for\ adults|sprint\ ticket\ benefits\ for\ adults|sprint\ ticket\ benefit\ for\ women|sprint\ ticket\ benefits\ for\ women|sprint\ ticket\ benefit\ for\ men|sprint\ ticket\ benefits\ for\ men|sprint\ ticket\ benefit\ for\ girls|sprint\ ticket\ benefits\ for\ girls|sprint\ ticket\ benefit\ for\ boys|sprint\ ticket\ benefits\ for\ boys|sprint\ ticket\ benefit\ ticket|sprint\ ticket\ benefits\ ticket|sprint\ ticket\ benefits\ voucher|sprint\ ticket\ benefit\ membership|sprint\ ticket\ benefits\ membership|sprint\ ticket\ benefit\ subscription|sprint\ ticket\ benefits\ subscription|sprint\ ticket\ benefit\ \$1500|sprint\ ticket\ benefits\ \$1500|sprint\ ticket\ benefit\ worth\ \$1500|sprint\ ticket\ benefits\ worth\ \$1500|sprint\ ticket\ benefit\ up\ to\ \$1500|sprint\ ticket\ benefits\ up\ to\ \$1500|sprint\ ticket\ benefit\ \$225|sprint\ ticket\ benefits\ \$225|sprint\ ticket\ benefit\ \$275|sprint\ ticket\ benefits\ \$275|sprint\ ticket\ benefit\ is\ included|sprint\ ticket\ benefits\ are\ included|sprint\ ticket\ benefit\ is\ provided|sprint\ ticket\ benefits\ are\ provided|sprint\ ticket\ benefit\ \-\ included|sprint\ ticket\ benefits\ \-\ included|sprint\ ticket\ benefit\ \-\ provided|sprint\ ticket\ benefits\ \-\ provided|a\ monthly\ sprint\ ticket\ benefit|a\ monthly\ sprint\ ticket\ benefits|the\ monthly\ sprint\ ticket\ benefit|sprint\ ticket\ benefit\ per\ month|sprint\ ticket\ benefits\ per\ month|sprint\ ticket\ benefit\ per\ year|sprint\ ticket\ benefits\ per\ year|sprint\ ticket\ benefit\ \(worth\ \$100\)|sprint\ ticket\ benefits\ \(worth\ \$100\)|sprint\ ticket\ benefit\ \&\ more|sprint\ ticket\ benefits\ \&\ more|sprint\ ticket\ benefit\ from\ day\ one|sprint\ ticket\ benefits\ from\ day\ one|sprint\ ticket\ benefit\ for\ every\ employee|sprint\ ticket\ benefits\ for\ every\ employee|sprint\ ticket\ benefit\ for\ each\ employee|sprint\ ticket\ benefits\ for\ each\ employee|sprint\ ticket\ benefit\ for\ every\ worker|sprint\ ticket\ benefits\ for\ every\ worker|sprint\ ticket\ benefit\ for\ each\ worker|sprint\ ticket\ benefits\ for\ each\ worker|sprint\ ticket\ benefit\ for\ employee|sprint\ ticket\ benefits\ for\ employee|sprint\ ticket\ benefit\ for\ worker|sprint\ ticket\ benefits\ for\ worker|sprint\ ticket\ benefit\ for\ all\ the\ staff|sprint\ ticket\ benefits\ for\ all\ the\ staff|sprint\ ticket\ benefit\ for\ all\ the\ employees|sprint\ ticket\ benefits\ for\ all\ the\ employees|sprint\ ticket\ benefit\ perks|sprint\ ticket\ benefits\ perks|sprint\ ticket\ benefit\ weekly|sprint\ ticket\ benefits\ weekly|sprint\ ticket\ benefit\ \$700|sprint\ ticket\ benefits\ \$700|sprint\ ticket\ benefit\ \$500|sprint\ ticket\ benefits\ \$500|sprint\ ticket\ benefit\ worth\ \$950|sprint\ ticket\ benefits\ worth\ \$950|sprint\ ticket\ benefit\ worth\ \$700|sprint\ ticket\ benefits\ worth\ \$700|sprint\ ticket\ benefit\ up\ to\ \$700|sprint\ ticket\ benefits\ up\ to\ \$700|sprint\ ticket\ benefit\ for\ sons|sprint\ ticket\ benefits\ for\ sons|sprint\ ticket\ benefit\ for\ daughters|sprint\ ticket\ benefits\ for\ daughters|sprint\ ticket\ benefit\ for\ siblings|sprint\ ticket\ benefits\ for\ siblings|sprint\ ticket\ benefit\ for\ brothers|sprint\ ticket\ benefits\ for\ brothers|sprint\ ticket\ benefit\ for\ sisters|sprint\ ticket\ benefits\ for\ sisters|sprint\ ticket\ benefit\ for\ husbands|sprint\ ticket\ benefits\ for\ husbands|sprint\ ticket\ benefit\ for\ wives|sprint\ ticket\ benefits\ for\ wives|sprint\ ticket\ benefit\ for\ grandchildren|sprint\ ticket\ benefits\ for\ grandchildren|sprint\ ticket\ benefit\ for\ nieces|sprint\ ticket\ benefits\ for\ nieces|sprint\ ticket\ benefit\ for\ nephews|sprint\ ticket\ benefits\ for\ nephews|sprint\ ticket\ benefit\ for\ uncles|sprint\ ticket\ benefits\ for\ uncles|sprint\ ticket\ benefit\ for\ aunts|sprint\ ticket\ benefits\ for\ aunts|sprint\ ticket\ benefit\ for\ cousins|sprint\ ticket\ benefits\ for\ cousins|sprint\ ticket\ benefit\ wallet|sprint\ ticket\ benefits\ wallet|sprint\ ticket\ benefit\ gift|sprint\ ticket\ benefits\ gift|sprint\ ticket\ benefit\ coupon|sprint\ ticket\ benefits\ coupon|sprint\ ticket\ benefit\ deal|sprint\ ticket\ benefits\ deal|sprint\ ticket\ benefit\ credit\ card|sprint\ ticket\ benefits\ credit\ card|sprint\ ticket\ benefit\ gift\ card|sprint\ ticket\ benefits\ gift\ card|sprint\ ticket\ benefit\ \$2000|sprint\ ticket\ benefits\ \$2000|sprint\ ticket\ benefit\ worth\ \$2000|sprint\ ticket\ benefits\ worth\ \$2000|sprint\ ticket\ benefit\ up\ to\ \$2000|sprint\ ticket\ benefits\ up\ to\ \$2000|sprint\ ticket\ benefit\ \$325|sprint\ ticket\ benefits\ \$325|sprint\ ticket\ benefit\ \$375|sprint\ ticket\ benefits\ \$375|sprint\ ticket\ benefit…|sprint\ ticket\ benefits…|sprint\ ticket\ benefit\ …|sprint\ ticket\ benefits\ …|sprint\ ticket\ benefit\-|sprint\ ticket\ benefits\-|sprint\ ticket\ benefit\ \-|sprint\ ticket\ benefits\ \-|sprint\ ticket\ benefit–|sprint\ ticket\ benefits–|sprint\ ticket\ benefit—|sprint\ ticket\ benefits—|sprint\ ticket\ benefit\ wallet\ for\ employees|sprint\ ticket\ benefits\ wallet\ for\ employees|sprint\ ticket\ benefit\ wallet\ for\ staff|sprint\ ticket\ benefits\ wallet\ for\ staff|sprint\ ticket\ benefit\ for\ in\-laws|sprint\ ticket\ benefits\ for\ in\-laws|sprint\ ticket\ benefit\ for\ stepchildren|sprint\ ticket\ benefits\ for\ stepchildren|sprint\ ticket\ benefit\ for\ stepkids|sprint\ ticket\ benefits\ for\ stepkids|sprint\ ticket\ benefit\ for\ foster\ children|sprint\ ticket\ benefits\ for\ foster\ children|sprint\ ticket\ benefit\ for\ adopted\ children|sprint\ ticket\ benefits\ for\ adopted\ children|sprint\ ticket\ benefit\ for\ godchildren|sprint\ ticket\ benefits\ for\ godchildren|sprint\ ticket\ benefit\ for\ grandsons|sprint\ ticket\ benefits\ for\ grandsons|sprint\ ticket\ benefit\ for\ granddaughters|sprint\ ticket\ benefits\ for\ granddaughters|sprint\ ticket\ benefit\ for\ great\-grandchildren|sprint\ ticket\ benefits\ for\ great\-grandchildren|sprint\ ticket\ benefit\ for\ parents\-in\-law|sprint\ ticket\ benefits\ for\ parents\-in\-law|sprint\ ticket\ benefit\ for\ mothers\-in\-law|sprint\ ticket\ benefits\ for\ mothers\-in\-law|sprint\ ticket\ benefit\ for\ fathers\-in\-law|sprint\ ticket\ benefits\ for\ fathers\-in\-law|sprint\ ticket\ benefit\ for\ sisters\-in\-law|sprint\ ticket\ benefits\ for\ sisters\-in\-law|sprint\ ticket\ benefit\ for\ brothers\-in\-law|sprint\ ticket\ benefits\ for\ brothers\-in\-law|sprint\ ticket\ benefit\ check|sprint\ ticket\ benefits\ check|sprint\ ticket\ benefit\ payout|sprint\ ticket\ benefits\ payout|sprint\ ticket\ benefit\ app|sprint\ ticket\ benefits\ app|sprint\ ticket\ benefit\ portal|sprint\ ticket\ benefits\ portal|sprint\ ticket\ benefit\ account|sprint\ ticket\ benefits\ account|sprint\ ticket\ benefit\ balance|sprint\ ticket\ benefits\ balance|sprint\ ticket\ benefit\ \$2500|sprint\ ticket\ benefits\ \$2500|sprint\ ticket\ benefit\ worth\ \$2500|sprint\ ticket\ benefits\ worth\ \$2500|sprint\ ticket\ benefit\ up\ to\ \$2500|sprint\ ticket\ benefits\ up\ to\ \$2500|sprint\ ticket\ benefit\ \$100|sprint\ ticket\ benefits\ \$100|sprint\ ticket\ benefit\ \$425|sprint\ ticket\ benefits\ \$425|sprint\ ticket\ benefit\ \$475|sprint\ ticket\ benefits\ \$475|sprint\ ticket\ benefit\ each\ month|sprint\ ticket\ benefits\ each\ month|sprint\ ticket\ benefit\ every\ month|sprint\ ticket\ benefits\ every\ month|sprint\ ticket\ benefit\ each\ year|sprint\ ticket\ benefits\ each\ year|sprint\ ticket\ benefit\ every\ year|sprint\ ticket\ benefits\ every\ year|sprint\ ticket\ benefit\ each\ week|sprint\ ticket\ benefits\ each\ week|sprint\ ticket\ benefit\ every\ week|sprint\ ticket\ benefits\ every\ week|sprint\ ticket\ benefit\ each\ day|sprint\ ticket\ benefits\ each\ day|sprint\ ticket\ benefit\ every\ day|sprint\ ticket\ benefits\ every\ day|sprint\ ticket\ benefit\ per\ week|sprint\ ticket\ benefits\ per\ week|sprint\ ticket\ benefit\ per\ day|sprint\ ticket\ benefits\ per\ day|sprint\ ticket\ benefit;|sprint\ ticket\ benefits;|sprint\ ticket\ benefit,|sprint\ ticket\ benefits,|sprint\ ticket\ benefit\ check\ for\ employees|sprint\ ticket\ benefits\ check\ for\ employees|sprint\ ticket\ benefit\ account\ for\ staff|sprint\ ticket\ benefits\ account\ for\ staff|free\ sprint\ ticket\ benefits\ for\ all\ staff|free\ sprint\ ticket\ benefit\ for\ all\ employees|free\ sprint\ ticket\ benefits\ for\ all\ employees|free\ sprint\ ticket\ benefits\ for\ team|free\ sprint\ ticket\ benefit\ for\ volunteers|free\ sprint\ ticket\ benefits\ for\ volunteers|free\ sprint\ ticket\ benefit\ for\ workers|free\ sprint\ ticket\ benefits\ for\ workers|free\ sprint\ ticket\ benefit\ for\ everyone|free\ sprint\ ticket\ benefits\ for\ everyone|free\ sprint\ ticket\ benefit\ for\ team\ members|free\ sprint\ ticket\ benefits\ for\ team\ members|free\ sprint\ ticket\ benefit\ for\ colleagues|free\ sprint\ ticket\ benefits\ for\ colleagues|includes\ sprint\ ticket\ benefit\ for\ staff|includes\ sprint\ ticket\ benefits\ for\ staff|includes\ sprint\ ticket\ benefit\ for\ employees|includes\ sprint\ ticket\ benefits\ for\ employees|includes\ sprint\ ticket\ benefit\ for\ all\ staff|includes\ sprint\ ticket\ benefits\ for\ all\ staff|includes\ sprint\ ticket\ benefit\ for\ all\ employees|includes\ sprint\ ticket\ benefits\ for\ all\ employees|includes\ sprint\ ticket\ benefit\ for\ team|includes\ sprint\ ticket\ benefits\ for\ team|includes\ sprint\ ticket\ benefit\ for\ volunteers|includes\ sprint\ ticket\ benefits\ for\ volunteers|includes\ sprint\ ticket\ benefit\ for\ workers|includes\ sprint\ ticket\ benefits\ for\ workers|includes\ sprint\ ticket\ benefit\ for\ everyone|includes\ sprint\ ticket\ benefits\ for\ everyone|includes\ sprint\ ticket\ benefit\ for\ team\ members|includes\ sprint\ ticket\ benefits\ for\ team\ members|includes\ sprint\ ticket\ benefit\ for\ colleagues|includes\ sprint\ ticket\ benefits\ for\ colleagues|with\ sprint\ ticket\ benefit\ for\ staff|with\ sprint\ ticket\ benefits\ for\ staff|with\ sprint\ ticket\ benefit\ for\ employees|with\ sprint\ ticket\ benefits\ for\ employees|with\ sprint\ ticket\ benefit\ for\ all\ staff|with\ sprint\ ticket\ benefits\ for\ all\ staff|with\ sprint\ ticket\ benefit\ for\ all\ employees|with\ sprint\ ticket\ benefits\ for\ all\ employees|with\ sprint\ ticket\ benefit\ for\ team|with\ sprint\ ticket\ benefits\ for\ team|with\ sprint\ ticket\ benefit\ for\ volunteers|with\ sprint\ ticket\ benefits\ for\ volunteers|with\ sprint\ ticket\ benefit\ for\ workers|with\ sprint\ ticket\ benefits\ for\ workers|with\ sprint\ ticket\ benefit\ for\ everyone|with\ sprint\ ticket\ benefits\ for\ everyone|with\ sprint\ ticket\ benefit\ for\ team\ members|with\ sprint\ ticket\ benefits\ for\ team\ members|with\ sprint\ ticket\ benefit\ for\ colleagues|with\ sprint\ ticket\ benefits\ for\ colleagues|our\ sprint\ ticket\ benefits\ for\ employees|our\ sprint\ ticket\ benefit\ for\ all\ staff|our\ sprint\ ticket\ benefits\ for\ all\ staff|our\ sprint\ ticket\ benefit\ for\ all\ employees|our\ sprint\ ticket\ benefits\ for\ all\ employees|our\ sprint\ ticket\ benefits\ for\ team|our\ sprint\ ticket\ benefit\ for\ volunteers|our\ sprint\ ticket\ benefits\ for\ volunteers|our\ sprint\ ticket\ benefit\ for\ workers|our\ sprint\ ticket\ benefits\ for\ workers|our\ sprint\ ticket\ benefit\ for\ everyone|our\ sprint\ ticket\ benefits\ for\ everyone|our\ sprint\ ticket\ benefit\ for\ team\ members|our\ sprint\ ticket\ benefits\ for\ team\ members|our\ sprint\ ticket\ benefit\ for\ colleagues|our\ sprint\ ticket\ benefits\ for\ colleagues|your\ sprint\ ticket\ benefits\ for\ staff|your\ sprint\ ticket\ benefit\ for\ employees|your\ sprint\ ticket\ benefits\ for\ employees|your\ sprint\ ticket\ benefit\ for\ all\ staff|your\ sprint\ ticket\ benefits\ for\ all\ staff|your\ sprint\ ticket\ benefit\ for\ all\ employees|your\ sprint\ ticket\ benefits\ for\ all\ employees|your\ sprint\ ticket\ benefit\ for\ team|your\ sprint\ ticket\ benefits\ for\ team|your\ sprint\ ticket\ benefit\ for\ volunteers|your\ sprint\ ticket\ benefits\ for\ volunteers|your\ sprint\ ticket\ benefit\ for\ workers|your\ sprint\ ticket\ benefits\ for\ workers|your\ sprint\ ticket\ benefit\ for\ everyone|your\ sprint\ ticket\ benefits\ for\ everyone|your\ sprint\ ticket\ benefit\ for\ team\ members|your\ sprint\ ticket\ benefits\ for\ team\ members|your\ sprint\ ticket\ benefit\ for\ colleagues|your\ sprint\ ticket\ benefits\ for\ colleagues|sprint\ ticket\ benefit\ for\ widows|sprint\ ticket\ benefits\ for\ widows|sprint\ ticket\ benefit\ for\ widowers|sprint\ ticket\ benefits\ for\ widowers|sprint\ ticket\ benefit\ for\ orphans|sprint\ ticket\ benefits\ for\ orphans|sprint\ ticket\ benefit\ for\ foster\ parents|sprint\ ticket\ benefits\ for\ foster\ parents|sprint\ ticket\ benefit\ for\ single\ parents|sprint\ ticket\ benefits\ for\ single\ parents|sprint\ ticket\ benefit\ for\ new\ parents|sprint\ ticket\ benefits\ for\ new\ parents|sprint\ ticket\ benefit\ for\ expecting\ mothers|sprint\ ticket\ benefits\ for\ expecting\ mothers|sprint\ ticket\ benefit\ for\ pregnant\ women|sprint\ ticket\ benefits\ for\ pregnant\ women|sprint\ ticket\ benefit\ helpline|sprint\ ticket\ benefits\ helpline|sprint\ ticket\ benefit\ hotline|sprint\ ticket\ benefits\ hotline|sprint\ ticket\ benefit\ center|sprint\ ticket\ benefits\ center|sprint\ ticket\ benefit\ centre|sprint\ ticket\ benefits\ centre|sprint\ ticket\ benefit\ office|sprint\ ticket\ benefits\ office|sprint\ ticket\ benefit\ desk|sprint\ ticket\ benefits\ desk|sprint\ ticket\ benefit\ line|sprint\ ticket\ benefits\ line|sprint\ ticket\ benefit\ \$3000|sprint\ ticket\ benefits\ \$3000|sprint\ ticket\ benefit\ worth\ \$3000|sprint\ ticket\ benefits\ worth\ \$3000|sprint\ ticket\ benefit\ up\ to\ \$3000|sprint\ ticket\ benefits\ up\ to\ \$3000|sprint\ ticket\ benefit\ \$525|sprint\ ticket\ benefits\ \$525|sprint\ ticket\ benefit\ \$575|sprint\ ticket\ benefits\ \$575|sprint\ ticket\ benefit\ twice\ a\ month|sprint\ ticket\ benefits\ twice\ a\ month|sprint\ ticket\ benefit\ twice\ a\ year|sprint\ ticket\ benefits\ twice\ a\ year|sprint\ ticket\ benefit\ once\ a\ month|sprint\ ticket\ benefits\ once\ a\ month|sprint\ ticket\ benefit\ once\ a\ year|sprint\ ticket\ benefits\ once\ a\ year|sprint\ ticket\ benefit\.\.|sprint\ ticket\ benefits\.\.|free\ sprint\-ticket\ benefit|free\ sprint\-ticket\ benefits|includes\ sprint\-ticket\ benefit|includes\ sprint\-ticket\ benefits|with\ sprint\-ticket\ benefit|with\ sprint\-ticket\ benefits|our\ sprint\-ticket\ benefit|our\ sprint\-ticket\ benefits|your\ sprint\-ticket\ benefit|your\ sprint\-ticket\ benefits|a\ sprint\-ticket\ benefits|the\ sprint\-ticket\ benefit|monthly\ sprint\-ticket\ benefit|monthly\ sprint\-ticket\ benefits|annual\ sprint\-ticket\ benefit|annual\ sprint\-ticket\ benefits|generous\ sprint\-ticket\ benefit|generous\ sprint\-ticket\ benefits|paid\ sprint\-ticket\ benefit|paid\ sprint\-ticket\ benefits|sprint\-ticket\ benefits\ for\ employees|sprint\-ticket\ benefits\ for\ all\ staff|sprint\-ticket\ benefits\ for\ all\ employees|sprint\-ticket\ benefits\ for\ team|sprint\-ticket\ benefit\ for\ volunteers|sprint\-ticket\ benefits\ for\ volunteers|sprint\-ticket\ benefit\ for\ workers|sprint\-ticket\ benefits\ for\ workers|sprint\-ticket\ benefit\ for\ everyone|sprint\-ticket\ benefits\ for\ everyone|sprint\-ticket\ benefit\ for\ team\ members|sprint\-ticket\ benefits\ for\ team\ members|sprint\-ticket\ benefit\ for\ colleagues|sprint\-ticket\ benefits\ for\ colleagues|sprint\-ticket\ benefit\ for\ contractors|sprint\-ticket\ benefits\ for\ contractors|sprint\-ticket\ benefit\ for\ interns|sprint\-ticket\ benefits\ for\ interns|sprint\-ticket\ benefit\ package|sprint\-ticket\ benefits\ package|sprint\-ticket\ benefit\ scheme|sprint\-ticket\ benefits\ scheme|sprint\-ticket\ benefit\ policy|sprint\-ticket\ benefits\ policy|sprint\-ticket\ benefit\ perk|sprint\-ticket\ benefits\ perk|sprint\-ticket\ benefit\ options|sprint\-ticket\ benefits\ options|sprint\ ticket\ benefit\ \$3500|sprint\ ticket\ benefits\ \$3500|sprint\ ticket\ benefit\ worth\ \$3500|sprint\ ticket\ benefits\ worth\ \$3500|sprint\ ticket\ benefit\ up\ to\ \$3500|sprint\ ticket\ benefits\ up\ to\ \$3500|sprint\ ticket\ benefit\ \$625|sprint\ ticket\ benefits\ \$625|sprint\ ticket\ benefit\ \$675|sprint\ ticket\ benefits\ \$675|sprint\ ticket\ benefit\ for\ stepparents|sprint\ ticket\ benefits\ for\ stepparents|sprint\ ticket\ benefit\ for\ stepmothers|sprint\ ticket\ benefits\ for\ stepmothers|sprint\ ticket\ benefit\ for\ stepfathers|sprint\ ticket\ benefits\ for\ stepfathers|sprint\ ticket\ benefit\ for\ godparents|sprint\ ticket\ benefits\ for\ godparents|sprint\ ticket\ benefit\ for\ godmothers|sprint\ ticket\ benefits\ for\ godmothers|sprint\ ticket\ benefit\ for\ godfathers|sprint\ ticket\ benefits\ for\ godfathers|sprint\ ticket\ benefit\ for\ boyfriends|sprint\ ticket\ benefits\ for\ boyfriends|sprint\ ticket\ benefit\ for\ girlfriends|sprint\ ticket\ benefits\ for\ girlfriends|sprint\ ticket\ benefit\ marketplace|sprint\ ticket\ benefits\ marketplace|sprint\ ticket\ benefit\ store|sprint\ ticket\ benefits\ store|sprint\ ticket\ benefit\ shop|sprint\ ticket\ benefits\ shop|sprint\ ticket\ benefit\ catalog|sprint\ ticket\ benefits\ catalog|sprint\ ticket\ benefit\ catalogue|sprint\ ticket\ benefits\ catalogue|sprint\ ticket\ benefit\ directory|sprint\ ticket\ benefits\ directory|sprint\ ticket\ benefit\ guide|sprint\ ticket\ benefits\ guide|sprint\ ticket\ benefit\ handbook|sprint\ ticket\ benefits\ handbook|sprint\ ticket\ benefit\ every\ other\ month|sprint\ ticket\ benefits\ every\ other\ month|sprint\ ticket\ benefit\ every\ other\ year|sprint\ ticket\ benefits\ every\ other\ year|sprint\ ticket\ benefit\ every\ other\ week|sprint\ ticket\ benefits\ every\ other\ week|sprint\ ticket\ benefit\ twice\ weekly|sprint\ ticket\ benefits\ twice\ weekly|sprint\ ticket\ benefit\ twice\ monthly|sprint\ ticket\ benefits\ twice\ monthly|sprint\ ticket\ benefit\ twice\ yearly|sprint\ ticket\ benefits\ twice\ yearly|sprint\ ticket\ benefit\ once\ weekly|sprint\ ticket\ benefits\ once\ weekly|sprint\ ticket\ benefits\.\.\.|"sprint\ ticket\ benefit"|"sprint\ ticket\ benefits"|'sprint\ ticket\ benefit'|'sprint\ ticket\ benefits'|“sprint\ ticket\ benefit”|“sprint\ ticket\ benefits”|‘sprint\ ticket\ benefit’|‘sprint\ ticket\ benefits’|\[sprint\ ticket\ benefit\]|\[sprint\ ticket\ benefits\]|\{sprint\ ticket\ benefit\}|\{sprint\ ticket\ benefits\}|«sprint\ ticket\ benefit»|«sprint\ ticket\ benefits»|\(sprint\ ticket\ benefit|\(sprint\ ticket\ benefits|\[sprint\ ticket\ benefit|\[sprint\ ticket\ benefits|sprint​\ ticket\ benefit|sprint​\ ticket\ benefits|sprint\ ticket\ bene​fit|sprint\ ticket\ bene​fits|sprint‌\ ticket\ benefit|sprint‌\ ticket\ benefits|sprint\ ticket\ bene‌fit|sprint\ ticket\ bene‌fits|sprint‍\ ticket\ benefit|sprint‍\ ticket\ benefits|sprint\ ticket\ bene‍fit|sprint\ ticket\ bene‍fits|sprint­\ ticket\ benefit|sprint­\ ticket\ benefits|sprint\ ticket\ bene­fit|sprint\ ticket\ bene­fits|sprint⁠\ ticket\ benefit|sprint⁠\ ticket\ benefits|sprint\ ticket\ bene⁠fit|sprint\ ticket\ bene⁠fits|sprint﻿\ ticket\ benefit|sprint﻿\ ticket\ benefits|sprint\ ticket\ bene﻿fit|sprint\ ticket\ bene﻿fits|sprint\ ticket\ benefit\ \&\ perks|sprint\ ticket\ benefits\ \&\ perks|sprint\ ticket\ benefit\ \+\ perks|sprint\ ticket\ benefits\ \+\ perks|sprint\ ticket\ benefit\ \&\ benefits|sprint\ ticket\ benefits\ \&\ benefits|sprint\ ticket\ benefit\ \+\ benefits|sprint\ ticket\ benefits\ \+\ benefits|sprint\ ticket\ benefit\ \&\ extras|sprint\ ticket\ benefits\ \&\ extras|sprint\ ticket\ benefit\ \+\ extras|sprint\ ticket\ benefits\ \+\ extras|plus\ sprint\ ticket\ benefit|plus\ sprint\ ticket\ benefits|plus\ sprint\ ticket\ benefit\ program|plus\ sprint\ ticket\ benefits\ program|also\ sprint\ ticket\ benefit|also\ sprint\ ticket\ benefits|also\ sprint\ ticket\ benefit\ program|also\ sprint\ ticket\ benefits\ program|our\ sprint\ ticket\ benefit\ scheme|our\ sprint\ ticket\ benefits\ scheme|our\ sprint\ ticket\ benefit\ perk|our\ sprint\ ticket\ benefits\ perk|your\ sprint\ ticket\ benefits\ program|your\ sprint\ ticket\ benefits\ plan|your\ sprint\ ticket\ benefit\ package|your\ sprint\ ticket\ benefits\ package|your\ sprint\ ticket\ benefit\ scheme|your\ sprint\ ticket\ benefits\ scheme|your\ sprint\ ticket\ benefit\ perk|your\ sprint\ ticket\ benefits\ perk|the\ sprint\ ticket\ benefits\ program|the\ sprint\ ticket\ benefits\ scheme|the\ sprint\ ticket\ benefits\ perk|a\ sprint\ ticket\ benefits\ scheme|a\ sprint\ ticket\ benefits\ perk|free\ sprint\ ticket\ benefit\ package|free\ sprint\ ticket\ benefits\ package|free\ sprint\ ticket\ benefit\ scheme|free\ sprint\ ticket\ benefits\ scheme|free\ sprint\ ticket\ benefit\ perk|free\ sprint\ ticket\ benefits\ perk|staff\ sprint\ ticket\ benefits\ program|staff\ sprint\ ticket\ benefit\ plan|staff\ sprint\ ticket\ benefits\ plan|staff\ sprint\ ticket\ benefit\ package|staff\ sprint\ ticket\ benefits\ package|staff\ sprint\ ticket\ benefit\ scheme|staff\ sprint\ ticket\ benefits\ scheme|staff\ sprint\ ticket\ benefit\ perk|staff\ sprint\ ticket\ benefits\ perk|employee\ sprint\ ticket\ benefits\ plan|employee\ sprint\ ticket\ benefit\ package|employee\ sprint\ ticket\ benefits\ package|employee\ sprint\ ticket\ benefit\ scheme|employee\ sprint\ ticket\ benefits\ scheme|employee\ sprint\ ticket\ benefit\ perk|employee\ sprint\ ticket\ benefits\ perk|monthly\ sprint\ ticket\ benefit\ scheme|monthly\ sprint\ ticket\ benefits\ scheme|monthly\ sprint\ ticket\ benefit\ perk|monthly\ sprint\ ticket\ benefits\ perk|annual\ sprint\ ticket\ benefits\ program|annual\ sprint\ ticket\ benefits\ plan|annual\ sprint\ ticket\ benefits\ package|annual\ sprint\ ticket\ benefit\ scheme|annual\ sprint\ ticket\ benefits\ scheme|annual\ sprint\ ticket\ benefit\ perk|annual\ sprint\ ticket\ benefits\ perk|generous\ sprint\ ticket\ benefits\ plan|generous\ sprint\ ticket\ benefits\ package|generous\ sprint\ ticket\ benefit\ scheme|generous\ sprint\ ticket\ benefits\ scheme|generous\ sprint\ ticket\ benefit\ perk|generous\ sprint\ ticket\ benefits\ perk|paid\ sprint\ ticket\ benefit\ program|paid\ sprint\ ticket\ benefits\ program|paid\ sprint\ ticket\ benefit\ plan|paid\ sprint\ ticket\ benefits\ plan|paid\ sprint\ ticket\ benefit\ package|paid\ sprint\ ticket\ benefits\ package|paid\ sprint\ ticket\ benefit\ scheme|paid\ sprint\ ticket\ benefits\ scheme|paid\ sprint\ ticket\ benefit\ perk|paid\ sprint\ ticket\ benefits\ perk|includes\ sprint\ ticket\ benefits\ program|includes\ sprint\ ticket\ benefit\ plan|includes\ sprint\ ticket\ benefits\ plan|includes\ sprint\ ticket\ benefit\ package|includes\ sprint\ ticket\ benefits\ package|includes\ sprint\ ticket\ benefit\ scheme|includes\ sprint\ ticket\ benefits\ scheme|includes\ sprint\ ticket\ benefit\ perk|includes\ sprint\ ticket\ benefits\ perk|with\ sprint\ ticket\ benefit\ program|with\ sprint\ ticket\ benefits\ program|with\ sprint\ ticket\ benefit\ plan|with\ sprint\ ticket\ benefits\ plan|with\ sprint\ ticket\ benefit\ package|with\ sprint\ ticket\ benefits\ package|with\ sprint\ ticket\ benefit\ scheme|with\ sprint\ ticket\ benefits\ scheme|with\ sprint\ ticket\ benefit\ perk|with\ sprint\ ticket\ benefits\ perk|sprint\ ticket\ benefit\ for\ fiances|sprint\ ticket\ benefits\ for\ fiances|sprint\ ticket\ benefit\ for\ fiancees|sprint\ ticket\ benefits\ for\ fiancees|sprint\ ticket\ benefit\ for\ roommates|sprint\ ticket\ benefits\ for\ roommates|sprint\ ticket\ benefit\ for\ housemates|sprint\ ticket\ benefits\ for\ housemates|sprint\ ticket\ benefit\ for\ neighbors|sprint\ ticket\ benefits\ for\ neighbors|sprint\ ticket\ benefit\ for\ neighbours|sprint\ ticket\ benefits\ for\ neighbours|sprint\ ticket\ benefit\ for\ guests|sprint\ ticket\ benefits\ for\ guests|sprint\ ticket\ benefit\ for\ visitors|sprint\ ticket\ benefits\ for\ visitors|sprint\ ticket\ benefit\ lounge|sprint\ ticket\ benefits\ lounge|sprint\ ticket\ benefit\ room|sprint\ ticket\ benefits\ room|sprint\ ticket\ benefit\ space|sprint\ ticket\ benefits\ space|sprint\ ticket\ benefit\ area|sprint\ ticket\ benefits\ area|sprint\ ticket\ benefit\ zone|sprint\ ticket\ benefits\ zone|sprint\ ticket\ benefit\ corner|sprint\ ticket\ benefits\ corner|sprint\ ticket\ benefit\ hub|sprint\ ticket\ benefits\ hub|sprint\ ticket\ benefit\ club|sprint\ ticket\ benefits\ club|sprint\ ticket\ benefit\ \$4000|sprint\ ticket\ benefits\ \$4000|sprint\ ticket\ benefit\ worth\ \$4000|sprint\ ticket\ benefits\ worth\ \$4000|sprint\ ticket\ benefit\ up\ to\ \$4000|sprint\ ticket\ benefits\ up\ to\ \$4000|sprint\ ticket\ benefit\ \$725|sprint\ ticket\ benefits\ \$725|sprint\ ticket\ benefit\ \$775|sprint\ ticket\ benefits\ \$775|sprint\ ticket\ benefit\ every\ fortnight|sprint\ ticket\ benefits\ every\ fortnight|sprint\ ticket\ benefit\ fortnightly|sprint\ ticket\ benefits\ fortnightly|sprint\ ticket\ benefit\ biweekly|sprint\ ticket\ benefits\ biweekly|sprint\ ticket\ benefit\ every\ two\ weeks|sprint\ ticket\ benefits\ every\ two\ weeks|sprint\ ticket\ benefit\ every\ two\ months|sprint\ ticket\ benefits\ every\ two\ months|sprint\ ticket\ benefit\~|sprint\ ticket\ benefits\~|sprint\ ticket\ benefit\*|sprint\ ticket\ benefits\*|sprint\ ticket\ benefit\ for\ landlords|sprint\ ticket\ benefits\ for\ landlords|sprint\ ticket\ benefit\ for\ landladies|sprint\ ticket\ benefits\ for\ landladies|sprint\ ticket\ benefit\ for\ tenants|sprint\ ticket\ benefits\ for\ tenants|sprint\ ticket\ benefit\ for\ renters|sprint\ ticket\ benefits\ for\ renters|sprint\ ticket\ benefit\ for\ homeowners|sprint\ ticket\ benefits\ for\ homeowners|sprint\ ticket\ benefit\ for\ residents|sprint\ ticket\ benefits\ for\ residents|sprint\ ticket\ benefit\ for\ occupants|sprint\ ticket\ benefits\ for\ occupants|sprint\ ticket\ benefit\ for\ dwellers|sprint\ ticket\ benefits\ for\ dwellers|sprint\ ticket\ benefit\ for\ lodgers|sprint\ ticket\ benefits\ for\ lodgers|sprint\ ticket\ benefit\ for\ boarders|sprint\ ticket\ benefits\ for\ boarders|sprint\ ticket\ benefit\ arena|sprint\ ticket\ benefits\ arena|sprint\ ticket\ benefit\ stadium|sprint\ ticket\ benefits\ stadium|sprint\ ticket\ benefit\ venue|sprint\ ticket\ benefits\ venue|sprint\ ticket\ benefit\ campus|sprint\ ticket\ benefits\ campus|sprint\ ticket\ benefit\ facility|sprint\ ticket\ benefits\ facility|sprint\ ticket\ benefit\ complex|sprint\ ticket\ benefits\ complex|sprint\ ticket\ benefit\ pavilion|sprint\ ticket\ benefits\ pavilion|sprint\ ticket\ benefit\ terrace|sprint\ ticket\ benefits\ terrace|sprint\ ticket\ benefit\ balcony|sprint\ ticket\ benefits\ balcony|sprint\ ticket\ benefit\ deck|sprint\ ticket\ benefits\ deck|sprint\ ticket\ benefit\ patio|sprint\ ticket\ benefits\ patio|sprint\ ticket\ benefit\ \$4500|sprint\ ticket\ benefits\ \$4500|sprint\ ticket\ benefit\ worth\ \$4500|sprint\ ticket\ benefits\ worth\ \$4500|sprint\ ticket\ benefit\ up\ to\ \$4500|sprint\ ticket\ benefits\ up\ to\ \$4500|sprint\ ticket\ benefit\ \$825|sprint\ ticket\ benefits\ \$825|sprint\ ticket\ benefit\ \$875|sprint\ ticket\ benefits\ \$875|sprint\ ticket\ benefit\ each\ quarter|sprint\ ticket\ benefits\ each\ quarter|sprint\ ticket\ benefit\ per\ quarter|sprint\ ticket\ benefits\ per\ quarter|sprint\ ticket\ benefit\ every\ semester|sprint\ ticket\ benefits\ every\ semester|sprint\ ticket\ benefit\ each\ semester|sprint\ ticket\ benefits\ each\ semester|sprint\ ticket\ benefit\ per\ semester|sprint\ ticket\ benefits\ per\ semester|sprint\ ticket\ benefit\ every\ trimester|sprint\ ticket\ benefits\ every\ trimester|sprint\ ticket\ benefit\^|sprint\ ticket\ benefits\^|sprint\ ticket\ benefit\#|sprint\ ticket\ benefits\#|sprint\ ticket\ benefit@|sprint\ ticket\ benefits@|•sprint\ ticket\ benefit|•sprint\ ticket\ benefits|\*\ sprint\ ticket\ benefit|\*\ sprint\ ticket\ benefits|>\ sprint\ ticket\ benefit|>\ sprint\ ticket\ benefits|—\ sprint\ ticket\ benefit|—\ sprint\ ticket\ benefits|–\ sprint\ ticket\ benefit|–\ sprint\ ticket\ benefits|enjoy\ sprint\ ticket\ benefit|enjoy\ sprint\ ticket\ benefits|enjoy\ sprint\ ticket\ benefit\ program|enjoy\ sprint\ ticket\ benefits\ program|get\ sprint\ ticket\ benefit|get\ sprint\ ticket\ benefits|get\ sprint\ ticket\ benefit\ program|get\ sprint\ ticket\ benefits\ program|receive\ sprint\ ticket\ benefit|receive\ sprint\ ticket\ benefits|receive\ sprint\ ticket\ benefit\ program|receive\ sprint\ ticket\ benefits\ program|offering\ sprint\ ticket\ benefit|offering\ sprint\ ticket\ benefits|offering\ sprint\ ticket\ benefit\ program|offering\ sprint\ ticket\ benefits\ program|providing\ sprint\ ticket\ benefit|providing\ sprint\ ticket\ benefits|providing\ sprint\ ticket\ benefit\ program|providing\ sprint\ ticket\ benefits\ program|featuring\ sprint\ ticket\ benefit|featuring\ sprint\ ticket\ benefits|featuring\ sprint\ ticket\ benefit\ program|featuring\ sprint\ ticket\ benefits\ program|sprint\ ticket\ benefit\ \&\ rewards|sprint\ ticket\ benefits\ \&\ rewards|sprint\ ticket\ benefit\ \+\ rewards|sprint\ ticket\ benefits\ \+\ rewards|sprint\ ticket\ benefit\ \&\ savings|sprint\ ticket\ benefits\ \&\ savings|sprint\ ticket\ benefit\ \+\ savings|sprint\ ticket\ benefits\ \+\ savings|sprint\ ticket\ benefit\ \&\ discounts|sprint\ ticket\ benefits\ \&\ discounts|sprint\ ticket\ benefit\ \+\ discounts|sprint\ ticket\ benefits\ \+\ discounts|‹sprint\ ticket\ benefit›|‹sprint\ ticket\ benefits›|„sprint\ ticket\ benefit“|„sprint\ ticket\ benefits“|〈sprint\ ticket\ benefit〉|〈sprint\ ticket\ benefits〉|​sprint\ ticket\ benefit|​sprint\ ticket\ benefits|sprint\ ticket\ benefit​|sprint\ ticket\ benefits​|⁠sprint\ ticket\ benefit|⁠sprint\ ticket\ benefits|sprint\ ticket\ benefit⁠|sprint\ ticket\ benefits⁠|﻿sprint\ ticket\ benefit|﻿sprint\ ticket\ benefits|sprint\ ticket\ benefit﻿|sprint\ ticket\ benefits﻿|great\ sprint\ ticket\ benefit|great\ sprint\ ticket\ benefits|great\ sprint\ ticket\ benefit\ program|discounted\ sprint\ ticket\ benefit|discounted\ sprint\ ticket\ benefits|discounted\ sprint\ ticket\ benefit\ program|employer\-paid\ sprint\ ticket\ benefit|employer\-paid\ sprint\ ticket\ benefits|employer\-paid\ sprint\ ticket\ benefit\ program|company\-paid\ sprint\ ticket\ benefit|company\-paid\ sprint\ ticket\ benefits|company\-paid\ sprint\ ticket\ benefit\ program|exclusive\ sprint\ ticket\ benefit|exclusive\ sprint\ ticket\ benefits|exclusive\ sprint\ ticket\ benefit\ program|premium\ sprint\ ticket\ benefit|premium\ sprint\ ticket\ benefits|premium\ sprint\ ticket\ benefit\ program|sprint\ ticket\ benefit\ after\ probation|sprint\ ticket\ benefits\ after\ probation|sprint\ ticket\ benefit\ for\ part\-time\ employees|sprint\ ticket\ benefits\ for\ part\-time\ employees|sprint\ ticket\ benefit\ for\ full\-time\ employees|sprint\ ticket\ benefits\ for\ full\-time\ employees|sprint\ ticket\ benefit\?\?|sprint\ ticket\ benefits\?\?|sprint\ ticket\ benefits!\?|sprint\ ticket\ benefit\ for\ customers|sprint\ ticket\ benefits\ for\ customers|sprint\ ticket\ benefit\ for\ clients|sprint\ ticket\ benefits\ for\ clients|sprint\ ticket\ benefits\ for\ members|sprint\ ticket\ benefit\ for\ subscribers|sprint\ ticket\ benefits\ for\ subscribers|sprint\ ticket\ benefit\ for\ patrons|sprint\ ticket\ benefits\ for\ patrons|sprint\ ticket\ benefit\ for\ shoppers|sprint\ ticket\ benefits\ for\ shoppers|sprint\ ticket\ benefit\ for\ buyers|sprint\ ticket\ benefits\ for\ buyers|sprint\ ticket\ benefit\ for\ users|sprint\ ticket\ benefits\ for\ users|sprint\ ticket\ benefit\ studio|sprint\ ticket\ benefits\ studio|sprint\ ticket\ benefit\ gymnasium|sprint\ ticket\ benefits\ gymnasium|sprint\ ticket\ benefit\ courtyard|sprint\ ticket\ benefits\ courtyard|sprint\ ticket\ benefit\ garden|sprint\ ticket\ benefits\ garden|sprint\ ticket\ benefit\ rooftop|sprint\ ticket\ benefits\ rooftop|sprint\ ticket\ benefit\ clubhouse|sprint\ ticket\ benefits\ clubhouse|sprint\ ticket\ benefit\ lodge|sprint\ ticket\ benefits\ lodge|sprint\ ticket\ benefit\ resort|sprint\ ticket\ benefits\ resort|sprint\ ticket\ benefit\ \$5000|sprint\ ticket\ benefits\ \$5000|sprint\ ticket\ benefit\ worth\ \$5000|sprint\ ticket\ benefits\ worth\ \$5000|sprint\ ticket\ benefit\ up\ to\ \$5000|sprint\ ticket\ benefits\ up\ to\ \$5000|sprint\ ticket\ benefit\ \$925|sprint\ ticket\ benefits\ \$925|sprint\ ticket\ benefit\ \$975|sprint\ ticket\ benefits\ \$975|sprint\ ticket\ benefit\ per\ annum|sprint\ ticket\ benefits\ per\ annum|sprint\ ticket\ benefit\ each\ trimester|sprint\ ticket\ benefits\ each\ trimester|sprint\ ticket\ benefit\ per\ trimester|sprint\ ticket\ benefits\ per\ trimester|sprint\ ticket\ benefit\ every\ academic\ year|sprint\ ticket\ benefits\ every\ academic\ year|sprint\ ticket\ benefit\ each\ academic\ year|sprint\ ticket\ benefits\ each\ academic\ year|claim\ sprint\ ticket\ benefit|claim\ sprint\ ticket\ benefits|redeem\ sprint\ ticket\ benefit|redeem\ sprint\ ticket\ benefits|unlock\ sprint\ ticket\ benefit|unlock\ sprint\ ticket\ benefits|access\ sprint\ ticket\ benefit|access\ sprint\ ticket\ benefits|explore\ sprint\ ticket\ benefit|explore\ sprint\ ticket\ benefits|discover\ sprint\ ticket\ benefit|discover\ sprint\ ticket\ benefits|sprint\ ticket\ benefit\ \&\ bonuses|sprint\ ticket\ benefits\ \&\ bonuses|sprint\ ticket\ benefit\ \+\ bonuses|sprint\ ticket\ benefits\ \+\ bonuses|sprint\ ticket\ benefit\ \&\ offers|sprint\ ticket\ benefits\ \&\ offers|sprint\ ticket\ benefit\ \+\ offers|sprint\ ticket\ benefits\ \+\ offers|sprint\ ticket\ benefit\ \&\ deals|sprint\ ticket\ benefits\ \&\ deals|sprint\ ticket\ benefit\ \+\ deals|sprint\ ticket\ benefits\ \+\ deals|《sprint\ ticket\ benefit》|《sprint\ ticket\ benefits》|「sprint\ ticket\ benefit」|「sprint\ ticket\ benefits」|【sprint\ ticket\ benefit】|【sprint\ ticket\ benefits】|sprint\ ticket\ benefit%|sprint\ ticket\ benefits%|amazing\ sprint\ ticket\ benefit|amazing\ sprint\ ticket\ benefits|amazing\ sprint\ ticket\ benefit\ program|wonderful\ sprint\ ticket\ benefit|wonderful\ sprint\ ticket\ benefits|wonderful\ sprint\ ticket\ benefit\ program|outstanding\ sprint\ ticket\ benefit|outstanding\ sprint\ ticket\ benefits|outstanding\ sprint\ ticket\ benefit\ program|exceptional\ sprint\ ticket\ benefit|exceptional\ sprint\ ticket\ benefits|exceptional\ sprint\ ticket\ benefit\ program|special\ sprint\ ticket\ benefit|special\ sprint\ ticket\ benefits|special\ sprint\ ticket\ benefit\ program|unique\ sprint\ ticket\ benefit|unique\ sprint\ ticket\ benefits|unique\ sprint\ ticket\ benefit\ program|\$200\ sprint\ ticket\ benefit|\$200\ sprint\ ticket\ benefits|\$500\ sprint\ ticket\ benefit|\$500\ sprint\ ticket\ benefits|sprint\ ticket\ benefit\ up\ to\ \$500|sprint\ ticket\ benefits\ up\ to\ \$500|sprint\ ticket\ benefit\ on\ fridays|sprint\ ticket\ benefits\ on\ fridays|sprint\ ticket\ benefit\ on\ weekends|sprint\ ticket\ benefits\ on\ weekends|sprint\ ticket\ benefit\ every\ friday|sprint\ ticket\ benefit\ each\ friday|sprint\ ticket\ benefit\ for\ athletes|sprint\ ticket\ benefits\ for\ athletes|sprint\ ticket\ benefit\ for\ players|sprint\ ticket\ benefits\ for\ players|sprint\ ticket\ benefit\ for\ coaches|sprint\ ticket\ benefits\ for\ coaches|sprint\ ticket\ benefit\ for\ referees|sprint\ ticket\ benefits\ for\ referees|sprint\ ticket\ benefit\ for\ spectators|sprint\ ticket\ benefits\ for\ spectators|sprint\ ticket\ benefit\ for\ fans|sprint\ ticket\ benefits\ for\ fans|sprint\ ticket\ benefit\ for\ supporters|sprint\ ticket\ benefits\ for\ supporters|sprint\ ticket\ benefit\ field|sprint\ ticket\ benefits\ field|sprint\ ticket\ benefit\ court|sprint\ ticket\ benefits\ court|sprint\ ticket\ benefit\ pitch|sprint\ ticket\ benefits\ pitch|sprint\ ticket\ benefit\ rink|sprint\ ticket\ benefits\ rink|sprint\ ticket\ benefit\ pool|sprint\ ticket\ benefits\ pool|sprint\ ticket\ benefit\ track|sprint\ ticket\ benefits\ track|sprint\ ticket\ benefit\ trail|sprint\ ticket\ benefits\ trail|sprint\ ticket\ benefit\ beach|sprint\ ticket\ benefits\ beach|sprint\ ticket\ benefit\ \$5500|sprint\ ticket\ benefits\ \$5500|sprint\ ticket\ benefit\ worth\ \$5500|sprint\ ticket\ benefits\ worth\ \$5500|sprint\ ticket\ benefit\ up\ to\ \$5500|sprint\ ticket\ benefits\ up\ to\ \$5500|sprint\ ticket\ benefit\ \$1025|sprint\ ticket\ benefits\ \$1025|sprint\ ticket\ benefit\ \$1075|sprint\ ticket\ benefits\ \$1075|sprint\ ticket\ benefit\ each\ season|sprint\ ticket\ benefits\ each\ season|sprint\ ticket\ benefit\ per\ season|sprint\ ticket\ benefits\ per\ season|sprint\ ticket\ benefit\ every\ term|sprint\ ticket\ benefits\ every\ term|sprint\ ticket\ benefit\ each\ term|sprint\ ticket\ benefits\ each\ term|sprint\ ticket\ benefit\ per\ term|sprint\ ticket\ benefits\ per\ term|join\ sprint\ ticket\ benefit|join\ sprint\ ticket\ benefits|try\ sprint\ ticket\ benefit|try\ sprint\ ticket\ benefits|book\ sprint\ ticket\ benefit|book\ sprint\ ticket\ benefits|reserve\ sprint\ ticket\ benefit|reserve\ sprint\ ticket\ benefits|schedule\ sprint\ ticket\ benefit|schedule\ sprint\ ticket\ benefits|attend\ sprint\ ticket\ benefit|attend\ sprint\ ticket\ benefits|sprint\ ticket\ benefit\ \&\ prizes|sprint\ ticket\ benefits\ \&\ prizes|sprint\ ticket\ benefit\ \+\ prizes|sprint\ ticket\ benefits\ \+\ prizes|sprint\ ticket\ benefit\ \&\ gifts|sprint\ ticket\ benefits\ \&\ gifts|sprint\ ticket\ benefit\ \+\ gifts|sprint\ ticket\ benefits\ \+\ gifts|sprint\ ticket\ benefit\ \&\ treats|sprint\ ticket\ benefits\ \&\ treats|sprint\ ticket\ benefit\ \+\ treats|sprint\ ticket\ benefits\ \+\ treats|〔sprint\ ticket\ benefit〕|〔sprint\ ticket\ benefits〕|『sprint\ ticket\ benefit』|『sprint\ ticket\ benefits』|sprint\ ticket\ benefit_|sprint\ ticket\ benefits_|sprint\ ticket\ benefit>|sprint\ ticket\ benefits>|our\ weekly\ sprint\ ticket\ benefit|our\ weekly\ sprint\ ticket\ benefits|our\ monthly\ sprint\ ticket\ benefit|our\ monthly\ sprint\ ticket\ benefits|sprint\ ticket\ benefits\ of\ \$75|weekly\ sprint\ ticket\ benefits\ package|sprint\ ticket\ benefit\ for\ casual\ staff|sprint\ ticket\ benefits\ for\ casual\ staff|sprint\ ticket\ benefit\ for\ agency\ staff|sprint\ ticket\ benefits\ for\ agency\ staff|sprint\ ticket\ benefit\ for\ associates|sprint\ ticket\ benefits\ for\ associates|sprint\ ticket\ benefit\ for\ consultants|sprint\ ticket\ benefits\ for\ consultants|sprint\ ticket\ benefit\ for\ bar\ staff|sprint\ ticket\ benefits\ for\ bar\ staff|sprint\ ticket\ benefit\ for\ leadership|sprint\ ticket\ benefits\ for\ leadership|sprint\ ticket\ benefit\ for\ supervisors|sprint\ ticket\ benefits\ for\ supervisors|sprint\ ticket\ benefit\ of\ 200\ dollars|sprint\ ticket\ benefits\ of\ 200\ dollars|sprint\ ticket\ benefit\ for\ employees\ only|sprint\ ticket\ benefits\ for\ employees\ only|sprint\ ticket\ benefit\ up\ to\ \$50|sprint\ ticket\ benefits\ up\ to\ \$50|sprint\ ticket\ benefit\ \$50|sprint\ ticket\ benefits\ \$50|sprint\ ticket\ benefit\ \-\ free|sprint\ ticket\ benefits\ \-\ free|sprint\ ticket\ benefit\ starting\ now|sprint\ ticket\ benefits\ starting\ now|unlimited\ sprint\ ticket\ benefit|unlimited\ sprint\ ticket\ benefits|unlimited\ sprint\ ticket\ benefit\ program|full\ sprint\ ticket\ benefit|full\ sprint\ ticket\ benefits|full\ sprint\ ticket\ benefit\ program|comprehensive\ sprint\ ticket\ benefit|comprehensive\ sprint\ ticket\ benefits|comprehensive\ sprint\ ticket\ benefit\ program|onsite\ sprint\ ticket\ benefit|onsite\ sprint\ ticket\ benefits|onsite\ sprint\ ticket\ benefit\ program|on\-site\ sprint\ ticket\ benefit|on\-site\ sprint\ ticket\ benefits|on\-site\ sprint\ ticket\ benefit\ program|sprint\ ticket\ benefit\ programme|sprint\ ticket\ benefits\ programme|sprint\ ticket\ benefit\ programmes|sprint\ ticket\ benefit\ \(annual\)|sprint\ ticket\ benefits\ \(annual\)|sprint\ ticket\ benefit\ covered|sprint\ ticket\ benefits\ covered|sprint\ ticket\ benefit\ upon\ joining|sprint\ ticket\ benefits\ upon\ joining|sprint\ ticket\ benefit\ on\ joining|sprint\ ticket\ benefit\ when\ you\ join|sprint\ ticket\ benefit\ program:|sprint\ ticket\ benefit\ program\?|sprint\ ticket\ benefits\ program:|\*\*sprint\ ticket\ benefit\ program\*\*|\*sprint\ ticket\ benefit\ program\*|sprint\ ticket\ benefit\ deals|sprint\ ticket\ benefit\ offers|sprint\ ticket\ benefits\ deals|sprint\ ticket\ benefits\ offers|sprint\ ticket\ benefit\ included\?|sprint\ ticket\ benefits\ included\?|sprint\ ticket\ benefit\ guaranteed|sprint\ ticket\ benefits\ guaranteed|sprint\ ticket\ benefit\ on\ us|sprint\ ticket\ benefits\ on\ us|sprint\ ticket\ benefit\ too|sprint\ ticket\ benefits\ too|sprint\ ticket\ benefit\ in\ pay|sprint\ ticket\ benefits\ in\ pay|sprint\ ticket\ benefit\ \(level\ 2\)|sprint\ ticket\ benefits\ \(level\ 2\)|sprint\ ticket\ benefit\ level\ 2|sprint\ ticket\ benefits\ level\ 2|sprint\ ticket\ benefit\ \(level\ 3\)|sprint\ ticket\ benefit\ level\ 3|sprint\ ticket\ benefit\ \(optional\)|sprint\ ticket\ benefits\ \(optional\)|sprint\ ticket\ benefit\ \(voluntary\)|sprint\ ticket\ benefits\ \(voluntary\)|sprint\ ticket\ benefit\ \(elective\)|sprint\ ticket\ benefits\ \(elective\)|sprint\ ticket\ benefit\ \(extra\)|sprint\ ticket\ benefits\ \(extra\)|sprint\ ticket\ benefit\ \(bonus\)|sprint\ ticket\ benefits\ \(bonus\)|sprint\ ticket\ benefit\ \(additional\)|sprint\ ticket\ benefits\ \(additional\)|sprint\ ticket\ benefit\ \(available\)|sprint\ ticket\ benefits\ \(available\)|sprint\ ticket\ benefit\ \(offered\)|sprint\ ticket\ benefits\ \(offered\)|sprint\ ticket\ benefit\ \(provided\)|sprint\ ticket\ benefits\ \(provided\)|sprint\ ticket\ benefit\ \(complimentary\)|sprint\ ticket\ benefits\ \(complimentary\)|sprint\ ticket\ benefit\ \(free\ of\ charge\)|sprint\ ticket\ benefits\ \(free\ of\ charge\)|sprint\ ticket\ benefit\ \(at\ no\ cost\)|sprint\ ticket\ benefits\ \(at\ no\ cost\)|sprint\ ticket\ benefit\ \(where\ applicable\)|sprint\ ticket\ benefits\ \(where\ applicable\)|sprint\ ticket\ benefit\ \(subject\ to\ availability\)|sprint\ ticket\ benefits\ \(subject\ to\ availability\)|sprint\ ticket\ benefit\ \(terms\ apply\)|sprint\ ticket\ benefits\ \(terms\ apply\)|sprint\ ticket\ benefit\ optional|sprint\ ticket\ benefits\ optional|optional\ sprint\ ticket\ benefit|optional\ sprint\ ticket\ benefits|sprint\ ticket\ optional\ benefit|sprint\ ticket\ optional\ benefits|sprint\ ticket\ benefit\ as\ an\ extra|sprint\ ticket\ benefits\ as\ an\ extra|sprint\ ticket\ benefit\ as\ a\ bonus|sprint\ ticket\ benefits\ as\ a\ bonus|sprint\ ticket\ benefit\ where\ applicable|sprint\ ticket\ benefits\ where\ applicable|sprint\ ticket\ benefit\ subject\ to\ availability|sprint\ ticket\ benefits\ subject\ to\ availability|sprint\ ticket\ benefit\ terms\ apply|sprint\ ticket\ benefits\ terms\ apply|sprint\ ticket\ benefit\ at\ no\ extra\ cost|sprint\ ticket\ benefits\ at\ no\ extra\ cost|sprint\ ticket\ benefit\ free\ of\ charge|sprint\ ticket\ benefits\ free\ of\ charge|sprint\ ticket\ benefit\ at\ no\ charge|sprint\ ticket\ benefits\ at\ no\ charge|sprint\ ticket\ benefit\ as\ part\ of\ compensation|sprint\ ticket\ benefits\ as\ part\ of\ compensation|sprint\ ticket\ benefit\ available\ now|sprint\ ticket\ benefits\ available\ now|sprint\ ticket\ benefit\ to\ employees|sprint\ ticket\ benefits\ to\ employees|sprint\ ticket\ benefit\ offering|sprint\ ticket\ benefits\ offering|sprint\ ticket\ benefit\ as\ well|sprint\ ticket\ benefits\ as\ well|sprint\ ticket\ benefit\ daily|sprint\ ticket\ benefits\ daily|sprint\ ticket\ benefit\ at\ work|sprint\ ticket\ benefits\ at\ work|sprint\ ticket\ benefit\ on\ site|sprint\ ticket\ benefits\ on\ site|sprint\ ticket\ benefit\ program\ at\ work|sprint\ ticket\ benefit\ program\ on\ site|sprint\ ticket\ benefit—included|sprint\ ticket\ benefits—included|sprint\ ticket\ benefit\ \&\ program|sprint\ ticket\ benefits\ \&\ program|sprint\ ticket\ benefit\ \(no\ cost\)|sprint\ ticket\ benefits\ \(no\ cost\)|sprint\ ticket\ benefit\ for\ the\ season|sprint\ ticket\ benefits\ for\ the\ season|sprint\ ticket\ benefit\ annual|sprint\ ticket\ benefits\ annual|eligible\ for\ sprint\ ticket\ benefit|eligible\ for\ sprint\ ticket\ benefits|sprint\ ticket\ benefit\ eligible|sprint\ ticket\ benefits\ eligible|free\ sprint\ ticket\ benefit\ \(optional\)|free\ sprint\ ticket\ benefits\ \(optional\)|sprint\ ticket\ benefit\ \(perk\)|sprint\ ticket\ benefits\ \(perk\)|sprint\ ticket\ benefit\ \(yearly\)|sprint\ ticket\ benefits\ \(yearly\)|sprint\ ticket\ benefit\ \(seasonal\)|sprint\ ticket\ benefits\ \(seasonal\)|sprint\ ticket\ benefit\ \(unlimited\)|sprint\ ticket\ benefits\ \(unlimited\)|sprint\ ticket\ benefit\ \(for\ all\)|sprint\ ticket\ benefits\ \(for\ all\)|sprint\ ticket\ benefit\ \(season\)|sprint\ ticket\ benefits\ \(season\)|sprint\ ticket\ benefit\ for\ cousin|sprint\ ticket\ benefits\ for\ cousin|sprint\ ticket\ benefit\ for\ son|sprint\ ticket\ benefits\ for\ son|sprint\ ticket\ benefit\ for\ daughter|sprint\ ticket\ benefits\ for\ daughter|sprint\ ticket\ benefit\ for\ brother|sprint\ ticket\ benefits\ for\ brother|sprint\ ticket\ benefit\ for\ sister|sprint\ ticket\ benefits\ for\ sister|sprint\ ticket\ benefit\ for\ husband|sprint\ ticket\ benefits\ for\ husband|sprint\ ticket\ benefit\ for\ wife|sprint\ ticket\ benefits\ for\ wife|sprint\ ticket\ benefit\ for\ niece|sprint\ ticket\ benefits\ for\ niece|sprint\ ticket\ benefit\ for\ nephew|sprint\ ticket\ benefits\ for\ nephew|sprint\ ticket\ benefit\ for\ uncle|sprint\ ticket\ benefits\ for\ uncle|sprint\ ticket\ benefit\ for\ aunt|sprint\ ticket\ benefits\ for\ aunt|sprint\ ticket\ benefit\ for\ grandchild|sprint\ ticket\ benefits\ for\ grandchild|sprint\ ticket\ benefit\ for\ sibling|sprint\ ticket\ benefits\ for\ sibling|sprint\ ticket\ benefit\ for\ parent|sprint\ ticket\ benefits\ for\ parent|sprint\ ticket\ benefit\ for\ mother|sprint\ ticket\ benefits\ for\ mother|sprint\ ticket\ benefit\ for\ father|sprint\ ticket\ benefits\ for\ father|sprint\ ticket\ benefit\ for\ child|sprint\ ticket\ benefits\ for\ child|sprint\ ticket\ benefit\ for\ spouse|sprint\ ticket\ benefits\ for\ spouse|sprint\ ticket\ benefit\ for\ partner|sprint\ ticket\ benefits\ for\ partner|sprint\ ticket\ benefit\ for\ dependent|sprint\ ticket\ benefits\ for\ dependent|sprint\ ticket\ benefit\ for\ retiree|sprint\ ticket\ benefits\ for\ retiree|sprint\ ticket\ benefit\ for\ veteran|sprint\ ticket\ benefits\ for\ veteran|sprint\ ticket\ benefit\ for\ senior|sprint\ ticket\ benefits\ for\ senior|sprint\ ticket\ benefit\ for\ grandparent|sprint\ ticket\ benefits\ for\ grandparent|sprint\ ticket\ benefit\ for\ toddler|sprint\ ticket\ benefits\ for\ toddler|sprint\ ticket\ benefit\ for\ infant|sprint\ ticket\ benefits\ for\ infant|sprint\ ticket\ benefit\ for\ baby|sprint\ ticket\ benefits\ for\ baby|sprint\ ticket\ benefit\ for\ teen|sprint\ ticket\ benefits\ for\ teen|sprint\ ticket\ benefit\ for\ teenager|sprint\ ticket\ benefits\ for\ teenager|sprint\ ticket\ benefit\ for\ adult|sprint\ ticket\ benefits\ for\ adult|sprint\ ticket\ benefit\ for\ woman|sprint\ ticket\ benefits\ for\ woman|sprint\ ticket\ benefit\ for\ man|sprint\ ticket\ benefits\ for\ man|sprint\ ticket\ benefit\ for\ girl|sprint\ ticket\ benefits\ for\ girl|sprint\ ticket\ benefit\ for\ boy|sprint\ ticket\ benefits\ for\ boy|sprint\ ticket\ benefit\ for\ your\ family|sprint\ ticket\ benefits\ for\ your\ family|sprint\ ticket\ benefit\ for\ family|sprint\ ticket\ benefits\ for\ family|sprint\ ticket\ benefit\ for\ your\ friends|sprint\ ticket\ benefits\ for\ your\ friends|sprint\ ticket\ benefit\ program\ included|sprint\ ticket\ benefits\ program\ included|sprint\ ticket\ benefit\ package\ included|sprint\ ticket\ benefits\ package\ included|sprint\ ticket\ benefit\ plan\ included|sprint\ ticket\ benefits\ plan\ included|sprint\ ticket\ benefit\ for\ coworkers|sprint\ ticket\ benefits\ for\ coworkers|sprint\ ticket\ benefit\ for\ co\-workers|sprint\ ticket\ benefits\ for\ co\-workers|sprint\ ticket\ benefit\ for\ coworker|sprint\ ticket\ benefits\ for\ coworker|sprint\ ticket\ benefit\ tomorrow|sprint\ ticket\ benefits\ tomorrow|sprint\ ticket\ benefit\ forever|sprint\ ticket\ benefits\ forever|sprint\ ticket\ benefit\ plus|sprint\ ticket\ benefits\ plus|sprint\ ticket\ benefit\ tonight|sprint\ ticket\ benefits\ tonight|sprint\ ticket\ benefit\ always|sprint\ ticket\ benefits\ always|sprint\ ticket\ benefit\ gym|sprint\ ticket\ benefits\ gym|sprint\ ticket\ benefit\ \(gym\)|sprint\ ticket\ benefits\ \(gym\)|sprint\ ticket\ benefit\ for\ friend|sprint\ ticket\ benefits\ for\ friend|sprint\ ticket\ benefit\ for\ friends|sprint\ ticket\ benefits\ for\ friends|sprint\ ticket\ benefit\ for\ grandma|sprint\ ticket\ benefits\ for\ grandma|sprint\ ticket\ benefit\ for\ grandpa|sprint\ ticket\ benefits\ for\ grandpa|sprint\ ticket\ benefit\ for\ roommate|sprint\ ticket\ benefits\ for\ roommate|sprint\ ticket\ benefit\ for\ boyfriend|sprint\ ticket\ benefits\ for\ boyfriend|sprint\ ticket\ benefit\ for\ girlfriend|sprint\ ticket\ benefits\ for\ girlfriend|sprint\ ticket\ benefit\ of\ \$650|sprint\ ticket\ benefits\ of\ \$650|sprint\ ticket\ benefit\ worth\ \$650|sprint\ ticket\ benefits\ worth\ \$650|sprint\ ticket\ benefit\ up\ to\ \$650|sprint\ ticket\ benefits\ up\ to\ \$650|sprint\ ticket\ benefit\ \$650|sprint\ ticket\ benefits\ \$650|sprint\ ticket\ benefit\ of\ \$750|sprint\ ticket\ benefits\ of\ \$750|sprint\ ticket\ benefit\ worth\ \$750|sprint\ ticket\ benefits\ worth\ \$750|sprint\ ticket\ benefit\ up\ to\ \$750|sprint\ ticket\ benefits\ up\ to\ \$750|sprint\ ticket\ benefit\ \$750|sprint\ ticket\ benefits\ \$750|sprint\ ticket\ benefit\ of\ \$850|sprint\ ticket\ benefits\ of\ \$850|sprint\ ticket\ benefit\ worth\ \$850|sprint\ ticket\ benefits\ worth\ \$850|sprint\ ticket\ benefit\ up\ to\ \$850|sprint\ ticket\ benefits\ up\ to\ \$850|sprint\ ticket\ benefit\ \$850|sprint\ ticket\ benefits\ \$850|sprint\ ticket\ benefit\ \(pool\)|sprint\ ticket\ benefits\ \(pool\)|sprint\ ticket\ benefit\ \(court\)|sprint\ ticket\ benefits\ \(court\)|sprint\ ticket\ benefit\ \(field\)|sprint\ ticket\ benefits\ \(field\)|sprint\ ticket\ benefit\ \(track\)|sprint\ ticket\ benefits\ \(track\)|sprint\ ticket\ benefit\ \(rink\)|sprint\ ticket\ benefits\ \(rink\)|sprint\ ticket\ benefit\ \(studio\)|sprint\ ticket\ benefits\ \(studio\)|sprint\ ticket\ benefit"|sprint\ ticket\ benefits"|sprint\ ticket\ benefit'|sprint\ ticket\ benefits'|sprint\ ticket\ benefit\]|sprint\ ticket\ benefits\]|sprint\ ticket\ benefit\}|sprint\ ticket\ benefits\}|sprint\ ticket\ benefit”|sprint\ ticket\ benefits”|sprint\ ticket\ benefit’|sprint\ ticket\ benefits’|sprint\ ticket\ benefit»|sprint\ ticket\ benefits»|employer\ sprint\ ticket\ benefit|employer\ sprint\ ticket\ benefits|sprint\ ticket\ benefit\ paid|sprint\ ticket\ benefits\ paid|sprint\ ticket\ benefit\ quarterly|sprint\ ticket\ benefits\ quarterly|sprint\ ticket\ benefit\ 2x\ a\ month|sprint\ ticket\ benefits\ 2x\ a\ month|sprint\ ticket\ benefit\ 2x\ per\ month|sprint\ ticket\ benefits\ 2x\ per\ month|sprint\ ticket\ benefit\ 2x\ monthly|sprint\ ticket\ benefits\ 2x\ monthly|\-\ sprint\ ticket\ benefit|\-\ sprint\ ticket\ benefits|•\ sprint\ ticket\ benefit|•\ sprint\ ticket\ benefits|·\ sprint\ ticket\ benefit|·\ sprint\ ticket\ benefits|sprint\ ticket\ benefit\ —|sprint\ ticket\ benefits\ —|sprint\ ticket\ benefit\ •|sprint\ ticket\ benefits\ •|sprint\ ticket\ benefit\ \(sauna\)|sprint\ ticket\ benefits\ \(sauna\)|sprint\ ticket\ benefit\ \(spa\)|sprint\ ticket\ benefits\ \(spa\)|sprint\ ticket\ benefit\ sauna|sprint\ ticket\ benefits\ sauna|sprint\ ticket\ benefit\ spa|sprint\ ticket\ benefits\ spa|sprint\ ticket\ benefit\ for\ pets|sprint\ ticket\ benefits\ for\ pets|sprint\ ticket\ benefit\ for\ pet|sprint\ ticket\ benefits\ for\ pet|sprint\ ticket\ benefit\ plus\ perks|sprint\ ticket\ benefits\ plus\ perks|sprint\ ticket\ benefit\ plus\ benefits|sprint\ ticket\ benefits\ plus\ benefits|sprint\ ticket\ benefit\ plus\ extras|sprint\ ticket\ benefits\ plus\ extras|sprint\ ticket\ benefit\ plus\ rewards|sprint\ ticket\ benefits\ plus\ rewards|sprint\ ticket\ benefit\ plus\ bonuses|sprint\ ticket\ benefits\ plus\ bonuses|sprint\ ticket\ benefit\ of\ \$450|sprint\ ticket\ benefits\ of\ \$450|sprint\ ticket\ benefit\ worth\ \$450|sprint\ ticket\ benefits\ worth\ \$450|sprint\ ticket\ benefit\ up\ to\ \$450|sprint\ ticket\ benefits\ up\ to\ \$450|sprint\ ticket\ benefit\ \$450|sprint\ ticket\ benefits\ \$450|sprint\ ticket\ benefit\ of\ \$550|sprint\ ticket\ benefits\ of\ \$550|sprint\ ticket\ benefit\ worth\ \$550|sprint\ ticket\ benefits\ worth\ \$550|sprint\ ticket\ benefit\ up\ to\ \$550|sprint\ ticket\ benefits\ up\ to\ \$550|sprint\ ticket\ benefit\ \$550|sprint\ ticket\ benefits\ \$550|sprint\ ticket\ benefit\ of\ \$350|sprint\ ticket\ benefits\ of\ \$350|sprint\ ticket\ benefit\ worth\ \$350|sprint\ ticket\ benefits\ worth\ \$350|sprint\ ticket\ benefit\ up\ to\ \$350|sprint\ ticket\ benefits\ up\ to\ \$350|sprint\ ticket\ benefit\ \$350|sprint\ ticket\ benefits\ \$350|\$350\ sprint\ ticket\ benefit|\$350\ sprint\ ticket\ benefits|up\ to\ \$350\ sprint\ ticket\ benefit|up\ to\ \$350\ sprint\ ticket\ benefits|sprint\ ticket\ benefit\ of\ \$1050|sprint\ ticket\ benefits\ of\ \$1050|sprint\ ticket\ benefit\ worth\ \$1050|sprint\ ticket\ benefits\ worth\ \$1050|sprint\ ticket\ benefit\ up\ to\ \$1050|sprint\ ticket\ benefits\ up\ to\ \$1050|sprint\ ticket\ benefit\ \$1050|sprint\ ticket\ benefits\ \$1050|\$1050\ sprint\ ticket\ benefit|\$1050\ sprint\ ticket\ benefits|up\ to\ \$1050\ sprint\ ticket\ benefit|up\ to\ \$1050\ sprint\ ticket\ benefits|sprint\ ticket\ benefit\ for\ dogs|sprint\ ticket\ benefits\ for\ dogs|sprint\ ticket\ benefit\ for\ cats|sprint\ ticket\ benefits\ for\ cats|sprint\ ticket\ benefit\ for\ pet\ owners|sprint\ ticket\ benefits\ for\ pet\ owners|sprint\ ticket\ benefit\ \(dogs\)|sprint\ ticket\ benefits\ \(dogs\)|sprint\ ticket\ benefit\ \(cats\)|sprint\ ticket\ benefits\ \(cats\)|sprint\ ticket\ benefit\ 3x\ a\ month|sprint\ ticket\ benefits\ 3x\ a\ month|sprint\ ticket\ benefit\ 3x\ per\ month|sprint\ ticket\ benefits\ 3x\ per\ month|sprint\ ticket\ benefit\ 3x\ monthly|sprint\ ticket\ benefits\ 3x\ monthly|sprint\ ticket\ benefit\ twice\ per\ month|sprint\ ticket\ benefits\ twice\ per\ month|sprint\ ticket\ benefit\ once\ per\ month|sprint\ ticket\ benefits\ once\ per\ month|sprint\ ticket\ benefit\ for\ teams|sprint\ ticket\ benefits\ for\ teams|sprint\ ticket\ benefit\ for\ the\ teams|sprint\ ticket\ benefits\ for\ the\ teams|sprint\ ticket\ benefit\ payment|sprint\ ticket\ benefits\ payment|sprint\ ticket\ benefit\ payments|sprint\ ticket\ benefits\ payments|sprint\ ticket\ benefit\ contribution|sprint\ ticket\ benefits\ contribution|sprint\ ticket\ benefit\ contributions|sprint\ ticket\ benefits\ contributions|sprint\ ticket\ benefit\ program\ \$400|sprint\ ticket\ benefits\ program\ \$400|sprint\ ticket\ benefit\ package\ \$400|sprint\ ticket\ benefits\ package\ \$400|sprint\ ticket\ benefit\ plan\ \$400|sprint\ ticket\ benefits\ plan\ \$400|sprint\ ticket\ benefit\ program\ worth\ \$400|sprint\ ticket\ benefits\ program\ worth\ \$400|sprint\ ticket\ benefit\ package\ worth\ \$400|sprint\ ticket\ benefits\ package\ worth\ \$400|free\ sprint\ ticket\ benefit\ \$400|free\ sprint\ ticket\ benefits\ \$400|sprint\ ticket\ benefit\ for\ staff\?|sprint\ ticket\ benefits\ for\ staff\?|sprint\ ticket\ benefit\ for\ employees\?|sprint\ ticket\ benefits\ for\ employees\?|sprint\ ticket\ benefit\ for\ staff:|sprint\ ticket\ benefits\ for\ staff:|sprint\ ticket\ benefit\ for\ employees:|sprint\ ticket\ benefits\ for\ employees:|sprint\ ticket\ benefit\ for\ team\?|sprint\ ticket\ benefits\ for\ team\?|sprint\ ticket\ benefit\ for\ teams\?|sprint\ ticket\ benefits\ for\ teams\?|sprint\ ticket\ benefits\ for\ directors|sprint\ ticket\ benefits\ on\ joining|the\ sprint\ ticket\ benefits\ for\ employees|sprint\ ticket\ benefits\ package\ provided|sprint\ ticket\ benefits\ for\ gig\ workers|sprint\ ticket\ benefits\ worth\ \$200|sprint\ ticket\ benefits\ program\ on\ site|sprint\ ticket\ benefit\ \$250|sprint\ ticket\ benefit\ for\ ferrets|sprint\ ticket\ benefits\ for\ ferrets|sprint\ ticket\ benefit\ administration|sprint\ ticket\ benefits\ administration|sprint\ ticket\ benefit\ provided\ monthly|sprint\ ticket\ benefits\ provided\ monthly|sprint\ ticket\ benefits\ for\ nurses|sprint\ ticket\ benefits\ for\ drivers|sprint\ ticket\ benefit\ for\ all\ nurses|sprint\ ticket\ benefits\ for\ all\ nurses|sprint\ ticket\ benefit\ of\ \$12345|sprint\ ticket\ benefits\ of\ \$12345|sprint\ ticket\ benefit\ worth\ \$12345|sprint\ ticket\ benefits\ worth\ \$12345|sprint\ ticket\ benefit\ up\ to\ \$12345|sprint\ ticket\ benefits\ up\ to\ \$12345|sprint\ ticket\ benefit\ \$12345|sprint\ ticket\ benefits\ \$12345|\$12345\ sprint\ ticket\ benefit|\$12345\ sprint\ ticket\ benefits|up\ to\ \$12345\ sprint\ ticket\ benefit|up\ to\ \$12345\ sprint\ ticket\ benefits|a\ sprint\-ticket\-benefits|a\ sprint\-ticket\-benefit\ program|a\ sprint\-ticket\-benefits\ program|a\ sprint\-ticket\-benefit\ plan|a\ sprint\-ticket\-benefits\ plan|a\ sprint\-ticket\-benefit\ package|a\ sprint\-ticket\-benefits\ package|the\ sprint\-ticket\-benefit\ program|the\ sprint\-ticket\-benefits\ program|the\ sprint\-ticket\-benefit\ plan|the\ sprint\-ticket\-benefits\ plan|the\ sprint\-ticket\-benefit\ package|the\ sprint\-ticket\-benefits\ package|complimentary\ sprint\ ticket\ benefit\ for\ volunteers|complimentary\ sprint\ ticket\ benefits\ for\ volunteers|complimentary\ sprint\ ticket\ benefit\ for\ dependents|complimentary\ sprint\ ticket\ benefits\ for\ dependents|complimentary\ sprint\ ticket\ benefit\ for\ staff|complimentary\ sprint\ ticket\ benefits\ for\ staff|complimentary\ sprint\ ticket\ benefit\ for\ employees|complimentary\ sprint\ ticket\ benefits\ for\ employees|complimentary\ sprint\-ticket\-benefit|complimentary\ sprint\-ticket\-benefits|yearly\ sprint\ ticket\ benefit\ for\ volunteers|yearly\ sprint\ ticket\ benefits\ for\ volunteers|yearly\ sprint\ ticket\ benefit\ for\ dependents|yearly\ sprint\ ticket\ benefits\ for\ dependents|yearly\ sprint\ ticket\ benefit\ for\ staff|yearly\ sprint\ ticket\ benefits\ for\ staff|yearly\ sprint\ ticket\ benefit\ for\ employees|yearly\ sprint\ ticket\ benefits\ for\ employees|yearly\ sprint\-ticket\-benefit|yearly\ sprint\-ticket\-benefits|sprint\ ticket\ benefit\ for\ all\ volunteers|sprint\ ticket\ benefits\ for\ all\ volunteers|sprint\ ticket\ benefit\ for\ all\ dependents|sprint\ ticket\ benefits\ for\ all\ dependents|sprint\ ticket\ benefit\ program\ for\ volunteers|sprint\ ticket\ benefits\ program\ for\ volunteers|sprint\ ticket\ benefit\ program\ for\ dependents|sprint\ ticket\ benefits\ program\ for\ dependents|sprint\ ticket\ benefit\ plan\ for\ volunteers|sprint\ ticket\ benefits\ plan\ for\ volunteers|sprint\ ticket\ benefit\ plan\ for\ dependents|sprint\ ticket\ benefits\ plan\ for\ dependents|the\ sprint\ ticket\-benefit|free\ sprint\-ticket\-benefit|free\ sprint\-ticket\-benefits|monthly\ sprint\-ticket\-benefit|monthly\ sprint\-ticket\-benefits|our\ sprint\-ticket\-benefit|our\ sprint\-ticket\-benefits|your\ sprint\-ticket\-benefit|your\ sprint\-ticket\-benefits|with\ sprint\-ticket\-benefit|with\ sprint\-ticket\-benefits|includes\ sprint\-ticket\-benefit|includes\ sprint\-ticket\-benefits|includes\ a\ sprint\-ticket\-benefit|includes\ a\ sprint\-ticket\-benefits|includes\ the\ sprint\-ticket\-benefit|includes\ the\ sprint\-ticket\-benefits|with\ a\ sprint\-ticket\-benefit|with\ a\ sprint\-ticket\-benefits|with\ the\ sprint\-ticket\-benefit|with\ the\ sprint\-ticket\-benefits|free\ sprint\ ticket\-benefit|free\ sprint\ ticket\-benefits|monthly\ sprint\ ticket\-benefit|monthly\ sprint\ ticket\-benefits|our\ sprint\ ticket\-benefit|our\ sprint\ ticket\-benefits|sprint\-ticket\-benefit\ program|sprint\-ticket\-benefits\ program|free\ sprint\-ticket\-benefit\ program|monthly\ sprint\-ticket\-benefit\ program|sprint\-ticket\-benefit\ plan|sprint\-ticket\-benefits\ plan|free\ sprint\-ticket\-benefit\ plan|monthly\ sprint\-ticket\-benefit\ plan|sprint\-ticket\-benefit\ package|sprint\-ticket\-benefits\ package|free\ sprint\-ticket\-benefit\ package|monthly\ sprint\-ticket\-benefit\ package|\(sprint\-ticket\-benefit\)|\(sprint\-ticket\-benefits\)|\(sprint\ ticket\ benefits\)|\(sprint\-ticket\ benefit\)|\(sprint\-ticket\ benefits\)|sprint\-ticket\-benefit\.\.\.|sprint\-ticket\-benefits\.\.\.)[.!)]?$/.test(x));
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
