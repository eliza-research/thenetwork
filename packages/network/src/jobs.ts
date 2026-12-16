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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:lapta\ allowance\ benefit|lapta\ allowance\ benefit\ program|lapta\ allowance\ provided\ benefit|lapta\ allowance\ allowance\ benefit|lapta\ allowance\ stipend\ benefit|lapta\ allowance\ coverage\ benefit|lapta\ allowance\ perk\ benefit\ program|lapta\ allowance\ access\ benefit\ program|lapta\ allowance\ benefit\ provided|employee\ lapta\ allowance\ benefit|lapta\ allowance\ benefit\ program\ provided|lapta\ allowance\ benefits|lapta\ allowance\ benefit\ included|lapta\ allowance\ benefit\ package|includes\ lapta\ allowance\ benefit|free\ lapta\ allowance\ benefit|lapta\ allowance\ benefit\-program|lapta\-allowance\ benefit\-program|lapta\ allowance\ benefit\ plan|lapta\ allowance\ benefit\ offered|lapta\ allowance\ benefits\ program|lapta\ allowance\-benefit|lapta\-allowance\ benefit|lapta\-allowance\-benefit|lapta\ allowance\-benefit\ program|lapta\ allowance\ benefits\ package|employee\ lapta\ allowance\ benefits|lapta\ allowance\ benefits\ included|lapta\-allowance\ benefits|lapta\ allowance\ benefits\ plan|lapta\ allowance\ benefits\ offered|includes\ lapta\ allowance\ benefits|free\ lapta\ allowance\ benefits|a\ lapta\ allowance\ benefit|the\ lapta\ allowance\ benefit|\(lapta\ allowance\ benefit\)|lapta\ allowance\ benefit\?|lapta\ allowance\ benefit:|lapta–allowance\ benefit|a\ lapta\ allowance\ benefits|the\ lapta\ allowance\ benefits|free\ lapta\ allowance\ benefits\ program|includes\ lapta\ allowance\ benefit\ program|free\ lapta\ allowance\ benefit\ program|lapta\ allowance\ benefit\ available|lapta\ allowance\ benefits\ available|our\ lapta\ allowance\ benefit|with\ lapta\ allowance\ benefit|lapta\ allowance–benefit|lapta\ allowance\ benefit\ for\ employees|lapta\ allowance\ benefits\ for\ employees|lapta\ allowance\ benefit\ for\ staff|lapta\ allowance\ benefits\ for\ staff|lapta\ allowance\ benefit\ for\ all\ staff|lapta\ allowance\ benefits\ for\ all\ staff|lapta—allowance\ benefit|lapta\ allowance—benefit|lapta—allowance\ benefits|lapta\ allowance—benefits|lapta–allowance\ benefits|lapta\ allowance–benefits|lapta\ allowance\-benefits|lapta\-allowance\-benefits|lapta\ allowance\-benefits\ program|lapta\-allowance\ benefits\ program|lapta\ allowance\ benefit\ for\ all\ employees|lapta\ allowance\ benefits\ for\ all\ employees|lapta\-allowance\ benefit\ program|lapta\-allowance\ benefit\ plan|lapta\-allowance\ benefits\ plan|lapta\ allowance\ benefit\ programs|lapta\ allowance\ benefits\ programs|lapta\ allowance\ benefits\-program|lapta–allowance\ benefit\ program|lapta—allowance\ benefit\ program|a\ lapta\ allowance\ benefit\ program|the\ lapta\ allowance\ benefit\ program|a\ lapta\ allowance\ benefits\ program|lapta–allowance–benefit|lapta–allowance–benefits|lapta—allowance—benefit|lapta\ allowance\ benefit\ for\ team|lapta\ allowance\ benefits\ for\ team|lapta\ allowance\ benefit\ for\ the\ team|lapta\ allowance\ benefits\ for\ the\ team|including\ lapta\ allowance\ benefit|including\ lapta\ allowance\ benefits|includes\ a\ lapta\ allowance\ benefit|includes\ the\ lapta\ allowance\ benefit|including\ a\ lapta\ allowance\ benefit|including\ the\ lapta\ allowance\ benefit|your\ lapta\ allowance\ benefit|lapta\ allowance\ benefit\ packages|lapta\ allowance\ benefit\ plans|lapta\ allowance\ benefits\ packages|lapta\ allowance\ benefits\ plans|lapta\ allowance\ benefit\ for\ everyone|lapta\ allowance\ benefits\ for\ everyone|lapta\ allowance\ benefit\ for\ members|lapta\ allowance\ benefit\ for\ workers|lapta—allowance—benefits|lapta\ allowance\ benefit\ for\ team\ members|lapta\ allowance\ benefit\ for\ colleagues|lapta\ allowance\ benefits\ for\ colleagues|lapta\ allowance\ benefit\ for\ teammates|lapta\ allowance\ benefits\ for\ teammates|lapta\ allowance\ benefits\ for\ workers|lapta\ allowance\ benefit\ for\ all\ workers|lapta\ allowance\ benefit\ for\ personnel|lapta\ allowance\ benefits\ for\ personnel|lapta\ allowance\ benefits\ for\ all\ workers|lapta\ allowance\ benefits\ for\ all\ members|lapta\ allowance\ benefit\ for\ all\ members|lapta\ allowance\ benefit\ program\ for\ employees|lapta\ allowance\ benefits\ program\ for\ employees|lapta\ allowance\ benefit\ plan\ for\ staff|lapta\ allowance\ benefits\ plan\ for\ staff|lapta\ allowance\ benefit\ program\ for\ staff|lapta\ allowance\ benefit\ plan\ for\ employees|lapta\ allowance\ benefits\ program\ for\ staff|lapta\ allowance\ benefits\ plan\ for\ employees|lapta\ allowance\ benefit\ for\ our\ staff|lapta\ allowance\ benefits\ for\ our\ staff|lapta\ allowance\ benefit\ for\ our\ team|lapta\ allowance\ benefits\ for\ our\ team|lapta\ allowance\ benefit\ for\ our\ employees|employee\ lapta\ allowance\ benefit\ program|employee\ lapta\ allowance\ benefits\ program|employee\ lapta\ allowance\ benefit\ plan|employees\ lapta\ allowance\ benefit\ program|staff\ lapta\ allowance\ benefit\ program|monthly\ lapta\ allowance\ benefit|monthly\ lapta\ allowance\ benefits|monthly\ lapta\ allowance\ benefit\ program|monthly\ lapta\ allowance\ benefits\ program|monthly\ lapta\ allowance\ benefit\ plan|monthly\ lapta\ allowance\ benefits\ plan|free\ lapta\ allowance\ benefit\ plan|free\ lapta\ allowance\ benefits\ plan|lapta\ allowance\ benefit\ plan\ provided|lapta\ allowance\ benefits\ plan\ provided|lapta\ allowance\ benefit\ package\ provided|our\ lapta\ allowance\ benefits|lapta\-allowance\ benefit\ for\ staff|lapta\-allowance\ benefits\ for\ staff|lapta\-allowance\ benefit\ for\ employees|lapta\-allowance\ benefit\ for\ team|lapta\-allowance\ benefit\ for\ all\ employees|lapta\-allowance\ benefit\ for\ all\ staff|lapta\ allowance\ benefit\ for\ contractors|lapta\ allowance\ benefits\ for\ contractors|lapta\ allowance\ benefit\ scheme|lapta\ allowance\ benefits\ scheme|a\ lapta\-allowance\-benefit|a\ lapta\-allowance\ benefit|a\ lapta\ allowance\-benefit|the\ lapta\-allowance\-benefit|the\ lapta\-allowance\ benefits|the\ lapta\ allowance\-benefits|the\ lapta\-allowance\-benefits|lapta\-allowance\ benefits\ programs|lapta\-allowance\-benefits\ programs|lapta\ allowance\-benefits\ programs|annual\ lapta\ allowance\ benefit|annual\ lapta\ allowance\ benefits|annual\ lapta\ allowance\ benefit\ program|annual\ lapta\ allowance\ benefit\ plan|lapta\ allowance\ benefit\ for\ interns|lapta\ allowance\ benefits\ for\ interns|lapta\ allowance\ benefit\ program\ for\ interns|generous\ lapta\ allowance\ benefit|generous\ lapta\ allowance\ benefits|lapta\ allowance\ benefit\ for\ you|lapta\ allowance\ benefits\ for\ you|with\ a\ lapta\ allowance\ benefit|with\ a\ lapta\ allowance\ benefits|lapta\ allowance\ benefit\ program\ for\ team|lapta\ allowance\ benefits\ program\ for\ team|lapta\ allowance\ benefit\ plan\ for\ team|lapta\ allowance\ benefits\ plan\ for\ team|lapta\ allowance\ benefit\ program\ for\ the\ team|lapta\ allowance\ benefit\ plan\ for\ the\ team|lapta\ allowance\ benefit\ program\ for\ our\ team|lapta\ allowance\ benefit\ plan\ for\ our\ team|lapta\ allowance\ benefit\ package\ for\ team|lapta\ allowance\ benefits\ package\ for\ team|lapta\ allowance\ benefit\ programs\ for\ team|lapta\ allowance\ benefit\ plans\ for\ team|lapta\ allowance\ benefit\ for\ new\ hires|lapta\ allowance\ benefits\ for\ new\ hires|lapta\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ lapta\ allowance\ benefit|quarterly\ lapta\ allowance\ benefits|quarterly\ lapta\ allowance\ benefit\ program|quarterly\ lapta\ allowance\ benefit\ plan|lapta\ allowances\ benefit|lapta\ allowances\ benefits|lapta\ allowance\ benefit\ monthly|lapta\ allowance\ benefits\ monthly|wellness\ lapta\ allowance\ benefit|lapta\ allowance\ benefit\.\.\.|lapta\ allowance\ benefit\ program\ for\ all\ employees|lapta\ allowance\ benefit\ plan\ for\ all\ staff|lapta\ allowance\ benefit\ package\ for\ employees|lapta\ allowance\ benefit\ program\ for\ contractors|lapta\ allowance\ benefit\ scheme\ for\ employees|lapta\ allowance\ benefit\ for\ all\ team\ members|lapta\ allowance\ benefit\ available\ for\ employees|lapta\ allowance\ benefit\ included\ for\ staff|lapta\ allowance\ benefit\ stipend|lapta\ allowance\ benefit\ of\ \$100|lapta\ allowance\ benefits\ program\ for\ all\ employees|lapta\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ lapta\ allowance\ benefit|free\ monthly\ lapta\ allowance\ benefits|monthly\ free\ lapta\ allowance\ benefit|free\ weekly\ lapta\ allowance\ benefit|free\ annual\ lapta\ allowance\ benefit|free\ quarterly\ lapta\ allowance\ benefit|weekly\ lapta\ allowance\ benefit|weekly\ lapta\ allowance\ benefits|daily\ lapta\ allowance\ benefit|daily\ lapta\ allowance\ benefits|generous\ lapta\ allowance\ benefit\ program|generous\ lapta\ allowance\ benefits\ program|generous\ lapta\ allowance\ benefit\ plan|generous\ lapta\ allowance\ benefit\ package|monthly\ lapta\ allowance\ benefit\ package|monthly\ lapta\ allowance\ benefits\ package|annual\ lapta\ allowance\ benefit\ package|quarterly\ lapta\ allowance\ benefit\ package|weekly\ lapta\ allowance\ benefit\ package|monthly\ lapta\ allowance\ stipend\ benefit|lapta\ allowance\ benefit\ entitlement|lapta\ allowance\ benefits\ entitlement|lapta\ allowance\ benefit\ offer|lapta\ allowance\ benefits\ offer|lapta\ allowance\ benefit\ perk|lapta\ allowance\ benefits\ perk|lapta\ allowance\ benefit\ available\ for\ staff|lapta\ allowance\ benefit\ \(included\)|lapta\ allowance\ benefits\ \(included\)|free\ lapta\ allowance\ benefit\ for\ staff|free\ lapta\ allowance\ benefits\ for\ staff|free\ lapta\ allowance\ benefit\ for\ employees|free\ lapta\ allowance\ benefits\ for\ employees|free\ lapta\ allowance\ benefit\ for\ team|free\ lapta\ allowance\ benefit\ for\ all\ staff|free\ lapta\ allowance\ benefit\ for\ our\ staff|free\ lapta\ allowance\ benefit\ for\ our\ team|our\ lapta\ allowance\ benefit\ program|our\ lapta\ allowance\ benefits\ program|our\ lapta\ allowance\ benefit\ plan|our\ lapta\ allowance\ benefits\ plan|our\ lapta\ allowance\ benefit\ package|our\ lapta\ allowance\ benefits\ package|your\ lapta\ allowance\ benefit\ program|your\ lapta\ allowance\ benefit\ plan|lapta\ allowance\ benefit\ for\ remote\ staff|lapta\ allowance\ benefits\ for\ remote\ staff|lapta\ allowance\ benefit\ for\ remote\ employees|lapta\ allowance\ benefits\ for\ remote\ employees|lapta\ allowance\ benefit\ for\ remote\ team|lapta\ allowance\ benefit\ for\ remote\ workers|lapta\ allowance\ benefit\ for\ remote\ team\ members|remote\ lapta\ allowance\ benefit|remote\ lapta\ allowance\ benefits|remote\ lapta\ allowance\ benefit\ program|lapta\ allowance\ benefit\ for\ hybrid\ staff|lapta\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ lapta\ allowance\ benefit|lapta\ allowance\ benefit\ for\ on\-site\ staff|staff\ lapta\ allowance\ benefit|staff\ lapta\ allowance\ benefits|lapta\ allowance\ benefit\ schemes|lapta\ allowance\ benefits\ schemes|lapta\ allowance\ benefit\ of\ \$50|lapta\ allowance\ benefits\ of\ \$50|lapta\ allowance\ benefit\ of\ \$25|lapta\ allowance\ benefit\ of\ \$200|monthly\ free\ lapta\ allowance\ benefits|free\ monthly\ lapta\ allowance\ benefit\ program|with\ lapta\ allowance\ benefits|with\ the\ lapta\ allowance\ benefit|with\ the\ lapta\ allowance\ benefits|our\ lapta\ allowance\ benefit\ for\ staff|our\ lapta\ allowance\ benefits\ for\ staff|our\ lapta\ allowance\ benefit\ for\ employees|our\ lapta\ allowance\ benefit\ for\ team|your\ lapta\ allowance\ benefit\ for\ staff|lapta\ allowance\ benefits\ provided|lapta\ allowance\ benefit\ provided\ for\ staff|weekly\ lapta\ allowance\ benefit\ program|weekly\ lapta\ allowance\ benefits\ program|weekly\ lapta\ allowance\ benefit\ plan|daily\ lapta\ allowance\ benefit\ program|lapta\ allowance\ benefit\ for\ part\-timers|lapta\ allowance\ benefits\ for\ part\-timers|lapta\ allowance\ benefit\ for\ part\-time\ staff|lapta\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ lapta\ allowance\ benefit|complimentary\ lapta\ allowance\ benefits|lapta\ allowance\ benefit\ for\ vendors|lapta\ allowance\ benefits\ for\ vendors|lapta\ allowance\ benefit\ onsite|lapta\ allowance\ benefits\ onsite|lapta\ allowance\ benefit\ on\-site|lapta\ allowance\ benefit\ for\ seasonal\ staff|lapta\ allowance\ benefits\ for\ seasonal\ staff|lapta\ allowance\ benefit\ for\ temporary\ staff|lapta\ allowance\ benefits\ for\ temporary\ staff|lapta\ allowance\ benefit\ for\ contract\ staff|lapta\ allowance\ benefits\ for\ contract\ staff|lapta\ allowance\ benefits\ for\ on\-site\ staff|lapta\ allowance\ benefits\ for\ on\-site\ employees|lapta\ allowance\ benefits\ for\ hybrid\ staff|lapta\ allowance\ benefits\ for\ hybrid\ employees|lapta\ allowance\ benefit\ for\ hybrid\ team|lapta\ allowance\ benefits\ for\ hybrid\ team|lapta\ allowance\ benefits\ for\ remote\ workers|lapta\ allowance\ benefit\ for\ on\-site\ team|lapta\ allowance\ benefits\ for\ on\-site\ team|lapta\ allowance\ benefit\ for\ on\-site\ workers|lapta\ allowance\ benefits\ for\ on\-site\ workers|lapta\ allowance\ benefit\ included\ for\ everyone|lapta\ allowance\ benefits\ included\ for\ everyone|lapta\ allowance\ benefit\ \(free\)|lapta\ allowance\ benefits\ \(free\)|lapta\ allowance\ benefit\ for\ seasonal\ employees|lapta\ allowance\ benefit\ for\ temporary\ employees|seasonal\ lapta\ allowance\ benefit|temporary\ lapta\ allowance\ benefit|lapta\ allowance\ benefit\ for\ seasonal\ workers|lapta\ allowance\ benefits\ for\ seasonal\ workers|lapta\ allowance\ benefit\ for\ contract\ workers|lapta\ allowance\ benefits\ for\ contract\ workers|lapta\ allowance\ benefit\ for\ hybrid\ workers|lapta\ allowance\ benefits\ for\ hybrid\ workers|lapta\ allowance\ benefit\ options|lapta\ allowance\ benefits\ options|lapta\ allowance\ benefit\ option|lapta\ allowance\ benefit\ for\ volunteers|lapta\ allowance\ benefits\ for\ volunteers|lapta\ allowance\ benefits\?|lapta\ allowance\ benefits:|lapta\ allowance\ benefits\.|lapta\ allowance\ benefits!|lapta\ allowance\ benefits\)|lapta\ allowance\ benefit\ included\ for\ all|employees\ lapta\ allowance\ benefit|employees\ lapta\ allowance\ benefits|a\ lapta\ allowance\ benefit\ for\ employees|a\ lapta\ allowance\ benefit\ for\ staff|the\ lapta\ allowance\ benefit\ for\ employees|the\ lapta\ allowance\ benefit\ for\ staff|lapta\ allowance\ benefit\ for\ the\ whole\ team|lapta\ allowance\ benefits\ for\ the\ whole\ team|lapta\ allowance\ benefit\ for\ everybody|lapta\ allowance\ benefits\ for\ everybody|paid\ lapta\ allowance\ benefit|paid\ lapta\ allowance\ benefits|lapta\ allowance\ benefit\ reimbursement|lapta\ allowance\ benefits\ reimbursement|lapta\ allowance\ benefit\ for\ new\ staff|lapta\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ lapta\ allowance\ benefit|includes\ generous\ lapta\ allowance\ benefit|lapta\ allowance\ benefit\ for\ new\ employees|lapta\ allowance\ benefits\ for\ new\ employees|lapta\ allowance\ benefit\ for\ all|lapta\ allowance\ benefits\ for\ all|lapta\ allowance\ benefit\ for\ the\ staff|lapta\ allowance\ benefits\ for\ the\ staff|lapta\ allowance\ benefit\ for\ the\ employees|lapta\ allowance\ benefits\ for\ the\ employees|lapta\ allowance\ benefit\ for\ people|lapta\ allowance\ benefits\ for\ people|lapta\ allowance\ benefit\ for\ the\ office|lapta\ allowance\ benefits\ for\ the\ office|offers\ lapta\ allowance\ benefit|offers\ lapta\ allowance\ benefits|lapta\ allowance\ benefit\ at\ no\ cost|lapta\ allowance\ benefits\ at\ no\ cost|lapta\ allowance\ benefit\ annually|lapta\ allowance\ benefits\ annually|lapta\ allowance\ benefit\ yearly|lapta\ allowance\ benefits\ yearly|lapta\ allowance\ benefit\ for\ staff\ members|lapta\ allowance\ benefits\ for\ staff\ members|lapta\ allowance\ benefit\ of\ \$75|lapta\ allowance\ benefit\ of\ \$150|lapta\ allowance\ benefit\ of\ \$1000|yearly\ lapta\ allowance\ benefit|yearly\ lapta\ allowance\ benefits|we\ offer\ a\ lapta\ allowance\ benefit|we\ offer\ lapta\ allowance\ benefit|lapta\ allowance\ benefit\ applies|lapta\ allowance\ benefits\ apply|lapta\ allowance\ benefit\ eligibility|lapta\ allowance\ benefits\ eligibility|lapta\ allowance\ benefit\ for\ freelancers|lapta\ allowance\ benefits\ for\ freelancers|lapta\ allowance\ benefit\ for\ gig\ workers|lapta\ allowance\ benefit\ for\ shift\ workers|lapta\ allowance\ benefit\ for\ night\ staff|lapta\ allowance\ benefit\ for\ weekend\ staff|lapta\ allowance\ benefit\ for\ hourly\ staff|lapta\ allowance\ benefit\ for\ managers|lapta\ allowance\ benefit\ for\ directors|lapta\ allowance\ benefit\ for\ drivers|lapta\ allowance\ benefit\ for\ nurses|lapta\ allowance\ benefit\ for\ trainees|lapta\ allowance\ benefit\ for\ part\-time\ workers|lapta\ allowance\ benefits\ for\ part\-time\ workers|lapta\ allowance\ benefit\ for\ full\-time\ workers|lapta\ allowance\ benefits\ for\ full\-time\ workers|lapta\ allowance\ benefit\ for\ our\ contractors|lapta\ allowance\ benefits\ for\ our\ contractors|lapta\ allowance\ benefit\ of\ \$250|lapta\ allowance\ benefit\ of\ \$300|lapta\ allowance\ benefit\ worth\ \$100|lapta\ allowance\ benefit\ worth\ \$500|lapta\ allowance\ benefit\ up\ to\ \$100|lapta\ allowance\ benefits\ up\ to\ \$100|lapta\ allowance\ benefit\ \(monthly\)|lapta\ allowance\ benefits\ \(monthly\)|lapta\ allowance\ benefit\ \(remote\)|lapta\ allowance\ benefit\ \(for\ employees\)|lapta\ allowance\ benefit\ subsidy|lapta\ allowance\ benefit\ discount|lapta\ allowance\ benefit\ voucher|subsidized\ lapta\ allowance\ benefit|subsidized\ lapta\ allowance\ benefits|company\ lapta\ allowance\ benefit|company\ lapta\ allowance\ benefits|lapta\ allowance\ benefit\ –\ program|lapta\ allowance\ benefit\ –\ included|lapta\ allowance\ benefit!!|lapta\ allowance\ benefits!!|lapta\ allowance\ benefit!\?|lapta\ allowance\ benefit\ for\ students|lapta\ allowance\ benefits\ for\ students|lapta\ allowance\ benefit\ for\ learners|lapta\ allowance\ benefits\ for\ learners|lapta\ allowance\ benefit\ for\ pupils|lapta\ allowance\ benefit\ for\ teachers|lapta\ allowance\ benefit\ for\ parents|lapta\ allowance\ benefit\ for\ graduates|lapta\ allowance\ benefit\ for\ alumni|lapta\ allowance\ benefit\ for\ a\ student|student\ lapta\ allowance\ benefit|student\ lapta\ allowance\ benefits|lapta\ allowance\ benefit\ credit|lapta\ allowance\ benefits\ credit|lapta\ allowance\ benefit\ credits|lapta\ allowance\ benefit\ worth\ \$250|lapta\ allowance\ benefits\ worth\ \$250|lapta\ allowance\ benefit\ worth\ \$50|lapta\ allowance\ benefit\ worth\ \$200|lapta\ allowance\ benefit\ worth\ \$75|lapta\ allowance\ benefit\ worth\ \$150|lapta\ allowance\ benefit\ of\ \$500|lapta\ allowance\ benefits\ of\ \$500|lapta\ allowance\ benefit\ up\ to\ \$250|lapta\ allowance\ benefits\ up\ to\ \$250|lapta\ allowance\ benefit\ allowance|lapta\ allowance\ benefits\ allowance|lapta\ allowance\ benefit\ cashback|lapta\ allowance\ benefit\ rebate|lapta\ allowance\ benefit\ refund|lapta\ allowance\ benefit\-programs|lapta\ allowance\ benefits\-programs|lapta\ allowance\ benefit\-plans|lapta\ allowance\ benefit\-packages|lapta\ allowance\ benefit–program|lapta\ allowance\ benefit–programs|lapta\ allowance\ benefit–plan|lapta\ allowance\ benefit–plans|lapta\ allowance\ benefit–package|lapta\ allowance\ benefit–packages|lapta\ allowance\ benefits–program|lapta\ allowance\ benefits–programs|lapta\ allowance\ benefit—program|lapta\ allowance\ benefit—programs|lapta\ allowance\ benefit—plan|lapta\ allowance\ benefit—package|lapta\ allowance\ benefit\ \(staff\)|lapta\ allowance\ benefits\ \(staff\)|lapta\ allowance\ benefit\ \(employees\)|lapta\ allowance\ benefit\ \(team\)|lapta\ allowance\ benefit\ \(all\ staff\)|lapta\ allowance\ benefit\ \(everyone\)|lapta\ allowance\ benefit\ \(for\ staff\)|no\ lapta\ allowance\ benefit|no\ lapta\ allowance\ benefits|lapta\ allowance\ benefit\ policy|lapta\ allowance\ benefits\ policy|lapta\ allowance\ benefit\ policies|lapta\ allowance\ benefits–plan|lapta\ allowance\ benefits–plans|lapta\ allowance\ benefits–package|lapta\ allowance\ benefits–packages|lapta\ allowance\ benefits—program|lapta\ allowance\ benefits—programs|lapta\ allowance\ benefits—plan|lapta\ allowance\ benefits—plans|lapta\ allowance\ benefits—package|lapta\ allowance\ benefits—packages|lapta\ allowance\ benefit—plans|lapta\ allowance\ benefit—packages|lapta\ allowance\ benefit\-perk|lapta\ allowance\ benefit\-perks|lapta\ allowance\ benefits\-perk|lapta\ allowance\ benefit\-scheme|lapta\ allowance\ benefit\-schemes|lapta\ allowance\ benefit\-option|lapta\ allowance\ benefit\-options|lapta\ allowance\ benefit\-policy|lapta\ allowance\ benefit\-policies|lapta\ allowance\ benefit\-entitlement|lapta\ allowance\ benefit\-reimbursement|lapta\ allowance\ benefit\-stipend|lapta\ allowance\ benefit\-allowance|a\ lapta\ allowance\ benefit\ plan|a\ lapta\ allowance\ benefit\ plans|a\ lapta\ allowance\ benefit\ package|a\ lapta\ allowance\ benefit\ packages|a\ lapta\ allowance\ benefits\ plan|a\ lapta\ allowance\ benefits\ package|a\ lapta\ allowance\ benefit\ perk|a\ lapta\ allowance\ benefit\ scheme|a\ lapta\ allowance\ benefit\ policy|the\ lapta\ allowance\ benefit\ plan|the\ lapta\ allowance\ benefit\ package|the\ lapta\ allowance\ benefits\ plan|the\ lapta\ allowance\ benefits\ package|the\ lapta\ allowance\ benefit\ perk|the\ lapta\ allowance\ benefit\ scheme|lapta\ allowance\ benefit\ today|lapta\ allowance\ benefits\ today|lapta\ allowance\ benefit\ now|lapta\ allowance\ benefits\ now|lapta\ allowance\ benefit\ plan\ today|lapta\ allowance\ benefit\ program\ today|lapta\ allowance\ benefit\ of\ \$400|lapta\ allowance\ benefits\ of\ \$400|lapta\ allowance\ benefit\ worth\ \$400|lapta\ allowance\ benefits\ worth\ \$400|lapta\ allowance\ benefit\ up\ to\ \$400|lapta\ allowance\ benefits\ up\ to\ \$400|lapta\ allowance\ benefit\ of\ \$600|lapta\ allowance\ benefits\ of\ \$600|lapta\ allowance\ benefit\ worth\ \$600|lapta\ allowance\ benefits\ worth\ \$600|lapta\ allowance\ benefit\ up\ to\ \$600|lapta\ allowance\ benefits\ up\ to\ \$600|lapta\ allowance\ benefit\ of\ \$800|lapta\ allowance\ benefits\ of\ \$800|lapta\ allowance\ benefit\ worth\ \$800|lapta\ allowance\ benefits\ worth\ \$800|lapta\ allowance\ benefit\ up\ to\ \$800|lapta\ allowance\ benefits\ up\ to\ \$800|lapta\ allowance\ benefit\ for\ dads|lapta\ allowance\ benefits\ for\ dads|lapta\ allowance\ benefit\ for\ fathers|lapta\ allowance\ benefits\ for\ fathers|lapta\ allowance\ benefits\ for\ parents|lapta\ allowance\ benefit\ for\ crew|lapta\ allowance\ benefits\ for\ crew|lapta\ allowance\ benefit\ for\ aides|lapta\ allowance\ benefits\ for\ aides|lapta\ allowance\ benefit\ for\ temps|lapta\ allowance\ benefits\ for\ temps|lapta\ allowance\ benefit\ for\ helpers|lapta\ allowance\ benefits\ for\ helpers|lapta\ allowance\ benefit\ for\ apprentices|lapta\ allowance\ benefits\ for\ apprentices|lapta\ allowance\ benefit\ for\ applicants|lapta\ allowance\ benefits\ for\ applicants|lapta\ allowance\ benefit\ for\ candidates|lapta\ allowance\ benefits\ for\ candidates|lapta\ allowance\ benefit\ for\ executives|lapta\ allowance\ benefits\ for\ executives|lapta\ allowance\ benefit\ bonus|lapta\ allowance\ benefits\ bonus|lapta\ allowance\ benefit\ grant|lapta\ allowance\ benefits\ grant|lapta\ allowance\ benefit\ points|lapta\ allowance\ benefits\ points|lapta\ allowance\ benefit\ reward|lapta\ allowance\ benefits\ reward|lapta\ allowance\ benefit\ coverage|lapta\ allowance\ benefits\ coverage|lapta\ allowance\ benefit\ fund|lapta\ allowance\ benefits\ fund|lapta\ allowance\ benefit\ support|lapta\ allowance\ benefits\ support|additional\ lapta\ allowance\ benefit|additional\ lapta\ allowance\ benefits|extra\ lapta\ allowance\ benefit|extra\ lapta\ allowance\ benefits|lapta\ allowance\ benefit\ \$400|lapta\ allowance\ benefits\ \$400|lapta\ allowance\ benefit\ \$600|lapta\ allowance\ benefits\ \$600|lapta\ allowance\ benefit\ \$800|lapta\ allowance\ benefits\ \$800|lapta\ allowance\ benefit\ \$900|lapta\ allowance\ benefits\ \$900|lapta\ allowance\ benefit\ of\ \$900|lapta\ allowance\ benefits\ of\ \$900|lapta\ allowance\ benefit\ worth\ \$900|lapta\ allowance\ benefits\ worth\ \$900|lapta\ allowance\ benefit\ up\ to\ \$900|lapta\ allowance\ benefits\ up\ to\ \$900|lapta\ allowance\ benefit\ for\ moms|lapta\ allowance\ benefits\ for\ moms|lapta\ allowance\ benefit\ for\ mothers|lapta\ allowance\ benefits\ for\ mothers|lapta\ allowance\ benefit\ for\ kids|lapta\ allowance\ benefits\ for\ kids|lapta\ allowance\ benefit\ for\ children|lapta\ allowance\ benefits\ for\ children|lapta\ allowance\ benefit\ for\ seniors|lapta\ allowance\ benefits\ for\ seniors|lapta\ allowance\ benefit\ for\ retirees|lapta\ allowance\ benefits\ for\ retirees|lapta\ allowance\ benefit\ for\ veterans|lapta\ allowance\ benefits\ for\ veterans|lapta\ allowance\ benefit\ for\ spouses|lapta\ allowance\ benefits\ for\ spouses|lapta\ allowance\ benefit\ for\ partners|lapta\ allowance\ benefits\ for\ partners|lapta\ allowance\ benefit\ for\ families|lapta\ allowance\ benefits\ for\ families|lapta\ allowance\ benefit\ for\ dependents|lapta\ allowance\ benefits\ for\ dependents|lapta\ allowance\ benefit\ card|lapta\ allowance\ benefits\ card|lapta\ allowance\ benefit\ pass|lapta\ allowance\ benefits\ pass|lapta\ allowance\ benefit\ access|lapta\ allowance\ benefits\ access|lapta\ allowance\ benefit\ entry|lapta\ allowance\ benefits\ entry|lapta\ allowance\ benefit\ \$1000|lapta\ allowance\ benefits\ \$1000|lapta\ allowance\ benefit\ worth\ \$1000|lapta\ allowance\ benefits\ worth\ \$1000|lapta\ allowance\ benefit\ up\ to\ \$1000|lapta\ allowance\ benefits\ up\ to\ \$1000|lapta\ allowance\ benefit\ \$125|lapta\ allowance\ benefits\ \$125|lapta\ allowance\ benefit\ \$175|lapta\ allowance\ benefits\ \$175|lapta\ allowance\ benefit\ for\ grandparents|lapta\ allowance\ benefits\ for\ grandparents|lapta\ allowance\ benefit\ for\ toddlers|lapta\ allowance\ benefits\ for\ toddlers|lapta\ allowance\ benefit\ for\ infants|lapta\ allowance\ benefits\ for\ infants|lapta\ allowance\ benefit\ for\ babies|lapta\ allowance\ benefits\ for\ babies|lapta\ allowance\ benefit\ for\ teens|lapta\ allowance\ benefits\ for\ teens|lapta\ allowance\ benefit\ for\ teenagers|lapta\ allowance\ benefits\ for\ teenagers|lapta\ allowance\ benefit\ for\ adults|lapta\ allowance\ benefits\ for\ adults|lapta\ allowance\ benefit\ for\ women|lapta\ allowance\ benefits\ for\ women|lapta\ allowance\ benefit\ for\ men|lapta\ allowance\ benefits\ for\ men|lapta\ allowance\ benefit\ for\ girls|lapta\ allowance\ benefits\ for\ girls|lapta\ allowance\ benefit\ for\ boys|lapta\ allowance\ benefits\ for\ boys|lapta\ allowance\ benefit\ ticket|lapta\ allowance\ benefits\ ticket|lapta\ allowance\ benefits\ voucher|lapta\ allowance\ benefit\ membership|lapta\ allowance\ benefits\ membership|lapta\ allowance\ benefit\ subscription|lapta\ allowance\ benefits\ subscription|lapta\ allowance\ benefit\ \$1500|lapta\ allowance\ benefits\ \$1500|lapta\ allowance\ benefit\ worth\ \$1500|lapta\ allowance\ benefits\ worth\ \$1500|lapta\ allowance\ benefit\ up\ to\ \$1500|lapta\ allowance\ benefits\ up\ to\ \$1500|lapta\ allowance\ benefit\ \$225|lapta\ allowance\ benefits\ \$225|lapta\ allowance\ benefit\ \$275|lapta\ allowance\ benefits\ \$275|lapta\ allowance\ benefit\ is\ included|lapta\ allowance\ benefits\ are\ included|lapta\ allowance\ benefit\ is\ provided|lapta\ allowance\ benefits\ are\ provided|lapta\ allowance\ benefit\ \-\ included|lapta\ allowance\ benefits\ \-\ included|lapta\ allowance\ benefit\ \-\ provided|lapta\ allowance\ benefits\ \-\ provided|a\ monthly\ lapta\ allowance\ benefit|a\ monthly\ lapta\ allowance\ benefits|the\ monthly\ lapta\ allowance\ benefit|lapta\ allowance\ benefit\ per\ month|lapta\ allowance\ benefits\ per\ month|lapta\ allowance\ benefit\ per\ year|lapta\ allowance\ benefits\ per\ year|lapta\ allowance\ benefit\ \(worth\ \$100\)|lapta\ allowance\ benefits\ \(worth\ \$100\)|lapta\ allowance\ benefit\ \&\ more|lapta\ allowance\ benefits\ \&\ more|lapta\ allowance\ benefit\ from\ day\ one|lapta\ allowance\ benefits\ from\ day\ one|lapta\ allowance\ benefit\ for\ every\ employee|lapta\ allowance\ benefits\ for\ every\ employee|lapta\ allowance\ benefit\ for\ each\ employee|lapta\ allowance\ benefits\ for\ each\ employee|lapta\ allowance\ benefit\ for\ every\ worker|lapta\ allowance\ benefits\ for\ every\ worker|lapta\ allowance\ benefit\ for\ each\ worker|lapta\ allowance\ benefits\ for\ each\ worker|lapta\ allowance\ benefit\ for\ employee|lapta\ allowance\ benefits\ for\ employee|lapta\ allowance\ benefit\ for\ worker|lapta\ allowance\ benefits\ for\ worker|lapta\ allowance\ benefit\ for\ all\ the\ staff|lapta\ allowance\ benefits\ for\ all\ the\ staff|lapta\ allowance\ benefit\ for\ all\ the\ employees|lapta\ allowance\ benefits\ for\ all\ the\ employees|lapta\ allowance\ benefit\ perks|lapta\ allowance\ benefits\ perks|lapta\ allowance\ benefit\ weekly|lapta\ allowance\ benefits\ weekly|lapta\ allowance\ benefit\ \$700|lapta\ allowance\ benefits\ \$700|lapta\ allowance\ benefit\ \$500|lapta\ allowance\ benefits\ \$500|lapta\ allowance\ benefit\ worth\ \$950|lapta\ allowance\ benefits\ worth\ \$950|lapta\ allowance\ benefit\ worth\ \$700|lapta\ allowance\ benefits\ worth\ \$700|lapta\ allowance\ benefit\ up\ to\ \$700|lapta\ allowance\ benefits\ up\ to\ \$700|lapta\ allowance\ benefit\ for\ sons|lapta\ allowance\ benefits\ for\ sons|lapta\ allowance\ benefit\ for\ daughters|lapta\ allowance\ benefits\ for\ daughters|lapta\ allowance\ benefit\ for\ siblings|lapta\ allowance\ benefits\ for\ siblings|lapta\ allowance\ benefit\ for\ brothers|lapta\ allowance\ benefits\ for\ brothers|lapta\ allowance\ benefit\ for\ sisters|lapta\ allowance\ benefits\ for\ sisters|lapta\ allowance\ benefit\ for\ husbands|lapta\ allowance\ benefits\ for\ husbands|lapta\ allowance\ benefit\ for\ wives|lapta\ allowance\ benefits\ for\ wives|lapta\ allowance\ benefit\ for\ grandchildren|lapta\ allowance\ benefits\ for\ grandchildren|lapta\ allowance\ benefit\ for\ nieces|lapta\ allowance\ benefits\ for\ nieces|lapta\ allowance\ benefit\ for\ nephews|lapta\ allowance\ benefits\ for\ nephews|lapta\ allowance\ benefit\ for\ uncles|lapta\ allowance\ benefits\ for\ uncles|lapta\ allowance\ benefit\ for\ aunts|lapta\ allowance\ benefits\ for\ aunts|lapta\ allowance\ benefit\ for\ cousins|lapta\ allowance\ benefits\ for\ cousins|lapta\ allowance\ benefit\ wallet|lapta\ allowance\ benefits\ wallet|lapta\ allowance\ benefit\ gift|lapta\ allowance\ benefits\ gift|lapta\ allowance\ benefit\ coupon|lapta\ allowance\ benefits\ coupon|lapta\ allowance\ benefit\ deal|lapta\ allowance\ benefits\ deal|lapta\ allowance\ benefit\ credit\ card|lapta\ allowance\ benefits\ credit\ card|lapta\ allowance\ benefit\ gift\ card|lapta\ allowance\ benefits\ gift\ card|lapta\ allowance\ benefit\ \$2000|lapta\ allowance\ benefits\ \$2000|lapta\ allowance\ benefit\ worth\ \$2000|lapta\ allowance\ benefits\ worth\ \$2000|lapta\ allowance\ benefit\ up\ to\ \$2000|lapta\ allowance\ benefits\ up\ to\ \$2000|lapta\ allowance\ benefit\ \$325|lapta\ allowance\ benefits\ \$325|lapta\ allowance\ benefit\ \$375|lapta\ allowance\ benefits\ \$375|lapta\ allowance\ benefit…|lapta\ allowance\ benefits…|lapta\ allowance\ benefit\ …|lapta\ allowance\ benefits\ …|lapta\ allowance\ benefit\-|lapta\ allowance\ benefits\-|lapta\ allowance\ benefit\ \-|lapta\ allowance\ benefits\ \-|lapta\ allowance\ benefit–|lapta\ allowance\ benefits–|lapta\ allowance\ benefit—|lapta\ allowance\ benefits—|lapta\ allowance\ benefit\ wallet\ for\ employees|lapta\ allowance\ benefits\ wallet\ for\ employees|lapta\ allowance\ benefit\ wallet\ for\ staff|lapta\ allowance\ benefits\ wallet\ for\ staff|lapta\ allowance\ benefit\ for\ in\-laws|lapta\ allowance\ benefits\ for\ in\-laws|lapta\ allowance\ benefit\ for\ stepchildren|lapta\ allowance\ benefits\ for\ stepchildren|lapta\ allowance\ benefit\ for\ stepkids|lapta\ allowance\ benefits\ for\ stepkids|lapta\ allowance\ benefit\ for\ foster\ children|lapta\ allowance\ benefits\ for\ foster\ children|lapta\ allowance\ benefit\ for\ adopted\ children|lapta\ allowance\ benefits\ for\ adopted\ children|lapta\ allowance\ benefit\ for\ godchildren|lapta\ allowance\ benefits\ for\ godchildren|lapta\ allowance\ benefit\ for\ grandsons|lapta\ allowance\ benefits\ for\ grandsons|lapta\ allowance\ benefit\ for\ granddaughters|lapta\ allowance\ benefits\ for\ granddaughters|lapta\ allowance\ benefit\ for\ great\-grandchildren|lapta\ allowance\ benefits\ for\ great\-grandchildren|lapta\ allowance\ benefit\ for\ parents\-in\-law|lapta\ allowance\ benefits\ for\ parents\-in\-law|lapta\ allowance\ benefit\ for\ mothers\-in\-law|lapta\ allowance\ benefits\ for\ mothers\-in\-law|lapta\ allowance\ benefit\ for\ fathers\-in\-law|lapta\ allowance\ benefits\ for\ fathers\-in\-law|lapta\ allowance\ benefit\ for\ sisters\-in\-law|lapta\ allowance\ benefits\ for\ sisters\-in\-law|lapta\ allowance\ benefit\ for\ brothers\-in\-law|lapta\ allowance\ benefits\ for\ brothers\-in\-law|lapta\ allowance\ benefit\ check|lapta\ allowance\ benefits\ check|lapta\ allowance\ benefit\ payout|lapta\ allowance\ benefits\ payout|lapta\ allowance\ benefit\ app|lapta\ allowance\ benefits\ app|lapta\ allowance\ benefit\ portal|lapta\ allowance\ benefits\ portal|lapta\ allowance\ benefit\ account|lapta\ allowance\ benefits\ account|lapta\ allowance\ benefit\ balance|lapta\ allowance\ benefits\ balance|lapta\ allowance\ benefit\ \$2500|lapta\ allowance\ benefits\ \$2500|lapta\ allowance\ benefit\ worth\ \$2500|lapta\ allowance\ benefits\ worth\ \$2500|lapta\ allowance\ benefit\ up\ to\ \$2500|lapta\ allowance\ benefits\ up\ to\ \$2500|lapta\ allowance\ benefit\ \$100|lapta\ allowance\ benefits\ \$100|lapta\ allowance\ benefit\ \$425|lapta\ allowance\ benefits\ \$425|lapta\ allowance\ benefit\ \$475|lapta\ allowance\ benefits\ \$475|lapta\ allowance\ benefit\ each\ month|lapta\ allowance\ benefits\ each\ month|lapta\ allowance\ benefit\ every\ month|lapta\ allowance\ benefits\ every\ month|lapta\ allowance\ benefit\ each\ year|lapta\ allowance\ benefits\ each\ year|lapta\ allowance\ benefit\ every\ year|lapta\ allowance\ benefits\ every\ year|lapta\ allowance\ benefit\ each\ week|lapta\ allowance\ benefits\ each\ week|lapta\ allowance\ benefit\ every\ week|lapta\ allowance\ benefits\ every\ week|lapta\ allowance\ benefit\ each\ day|lapta\ allowance\ benefits\ each\ day|lapta\ allowance\ benefit\ every\ day|lapta\ allowance\ benefits\ every\ day|lapta\ allowance\ benefit\ per\ week|lapta\ allowance\ benefits\ per\ week|lapta\ allowance\ benefit\ per\ day|lapta\ allowance\ benefits\ per\ day|lapta\ allowance\ benefit;|lapta\ allowance\ benefits;|lapta\ allowance\ benefit,|lapta\ allowance\ benefits,|lapta\ allowance\ benefit\ check\ for\ employees|lapta\ allowance\ benefits\ check\ for\ employees|lapta\ allowance\ benefit\ account\ for\ staff|lapta\ allowance\ benefits\ account\ for\ staff|free\ lapta\ allowance\ benefits\ for\ all\ staff|free\ lapta\ allowance\ benefit\ for\ all\ employees|free\ lapta\ allowance\ benefits\ for\ all\ employees|free\ lapta\ allowance\ benefits\ for\ team|free\ lapta\ allowance\ benefit\ for\ volunteers|free\ lapta\ allowance\ benefits\ for\ volunteers|free\ lapta\ allowance\ benefit\ for\ workers|free\ lapta\ allowance\ benefits\ for\ workers|free\ lapta\ allowance\ benefit\ for\ everyone|free\ lapta\ allowance\ benefits\ for\ everyone|free\ lapta\ allowance\ benefit\ for\ team\ members|free\ lapta\ allowance\ benefits\ for\ team\ members|free\ lapta\ allowance\ benefit\ for\ colleagues|free\ lapta\ allowance\ benefits\ for\ colleagues|includes\ lapta\ allowance\ benefit\ for\ staff|includes\ lapta\ allowance\ benefits\ for\ staff|includes\ lapta\ allowance\ benefit\ for\ employees|includes\ lapta\ allowance\ benefits\ for\ employees|includes\ lapta\ allowance\ benefit\ for\ all\ staff|includes\ lapta\ allowance\ benefits\ for\ all\ staff|includes\ lapta\ allowance\ benefit\ for\ all\ employees|includes\ lapta\ allowance\ benefits\ for\ all\ employees|includes\ lapta\ allowance\ benefit\ for\ team|includes\ lapta\ allowance\ benefits\ for\ team|includes\ lapta\ allowance\ benefit\ for\ volunteers|includes\ lapta\ allowance\ benefits\ for\ volunteers|includes\ lapta\ allowance\ benefit\ for\ workers|includes\ lapta\ allowance\ benefits\ for\ workers|includes\ lapta\ allowance\ benefit\ for\ everyone|includes\ lapta\ allowance\ benefits\ for\ everyone|includes\ lapta\ allowance\ benefit\ for\ team\ members|includes\ lapta\ allowance\ benefits\ for\ team\ members|includes\ lapta\ allowance\ benefit\ for\ colleagues|includes\ lapta\ allowance\ benefits\ for\ colleagues|with\ lapta\ allowance\ benefit\ for\ staff|with\ lapta\ allowance\ benefits\ for\ staff|with\ lapta\ allowance\ benefit\ for\ employees|with\ lapta\ allowance\ benefits\ for\ employees|with\ lapta\ allowance\ benefit\ for\ all\ staff|with\ lapta\ allowance\ benefits\ for\ all\ staff|with\ lapta\ allowance\ benefit\ for\ all\ employees|with\ lapta\ allowance\ benefits\ for\ all\ employees|with\ lapta\ allowance\ benefit\ for\ team|with\ lapta\ allowance\ benefits\ for\ team|with\ lapta\ allowance\ benefit\ for\ volunteers|with\ lapta\ allowance\ benefits\ for\ volunteers|with\ lapta\ allowance\ benefit\ for\ workers|with\ lapta\ allowance\ benefits\ for\ workers|with\ lapta\ allowance\ benefit\ for\ everyone|with\ lapta\ allowance\ benefits\ for\ everyone|with\ lapta\ allowance\ benefit\ for\ team\ members|with\ lapta\ allowance\ benefits\ for\ team\ members|with\ lapta\ allowance\ benefit\ for\ colleagues|with\ lapta\ allowance\ benefits\ for\ colleagues|our\ lapta\ allowance\ benefits\ for\ employees|our\ lapta\ allowance\ benefit\ for\ all\ staff|our\ lapta\ allowance\ benefits\ for\ all\ staff|our\ lapta\ allowance\ benefit\ for\ all\ employees|our\ lapta\ allowance\ benefits\ for\ all\ employees|our\ lapta\ allowance\ benefits\ for\ team|our\ lapta\ allowance\ benefit\ for\ volunteers|our\ lapta\ allowance\ benefits\ for\ volunteers|our\ lapta\ allowance\ benefit\ for\ workers|our\ lapta\ allowance\ benefits\ for\ workers|our\ lapta\ allowance\ benefit\ for\ everyone|our\ lapta\ allowance\ benefits\ for\ everyone|our\ lapta\ allowance\ benefit\ for\ team\ members|our\ lapta\ allowance\ benefits\ for\ team\ members|our\ lapta\ allowance\ benefit\ for\ colleagues|our\ lapta\ allowance\ benefits\ for\ colleagues|your\ lapta\ allowance\ benefits\ for\ staff|your\ lapta\ allowance\ benefit\ for\ employees|your\ lapta\ allowance\ benefits\ for\ employees|your\ lapta\ allowance\ benefit\ for\ all\ staff|your\ lapta\ allowance\ benefits\ for\ all\ staff|your\ lapta\ allowance\ benefit\ for\ all\ employees|your\ lapta\ allowance\ benefits\ for\ all\ employees|your\ lapta\ allowance\ benefit\ for\ team|your\ lapta\ allowance\ benefits\ for\ team|your\ lapta\ allowance\ benefit\ for\ volunteers|your\ lapta\ allowance\ benefits\ for\ volunteers|your\ lapta\ allowance\ benefit\ for\ workers|your\ lapta\ allowance\ benefits\ for\ workers|your\ lapta\ allowance\ benefit\ for\ everyone|your\ lapta\ allowance\ benefits\ for\ everyone|your\ lapta\ allowance\ benefit\ for\ team\ members|your\ lapta\ allowance\ benefits\ for\ team\ members|your\ lapta\ allowance\ benefit\ for\ colleagues|your\ lapta\ allowance\ benefits\ for\ colleagues|lapta\ allowance\ benefit\ for\ widows|lapta\ allowance\ benefits\ for\ widows|lapta\ allowance\ benefit\ for\ widowers|lapta\ allowance\ benefits\ for\ widowers|lapta\ allowance\ benefit\ for\ orphans|lapta\ allowance\ benefits\ for\ orphans|lapta\ allowance\ benefit\ for\ foster\ parents|lapta\ allowance\ benefits\ for\ foster\ parents|lapta\ allowance\ benefit\ for\ single\ parents|lapta\ allowance\ benefits\ for\ single\ parents|lapta\ allowance\ benefit\ for\ new\ parents|lapta\ allowance\ benefits\ for\ new\ parents|lapta\ allowance\ benefit\ for\ expecting\ mothers|lapta\ allowance\ benefits\ for\ expecting\ mothers|lapta\ allowance\ benefit\ for\ pregnant\ women|lapta\ allowance\ benefits\ for\ pregnant\ women|lapta\ allowance\ benefit\ helpline|lapta\ allowance\ benefits\ helpline|lapta\ allowance\ benefit\ hotline|lapta\ allowance\ benefits\ hotline|lapta\ allowance\ benefit\ center|lapta\ allowance\ benefits\ center|lapta\ allowance\ benefit\ centre|lapta\ allowance\ benefits\ centre|lapta\ allowance\ benefit\ office|lapta\ allowance\ benefits\ office|lapta\ allowance\ benefit\ desk|lapta\ allowance\ benefits\ desk|lapta\ allowance\ benefit\ line|lapta\ allowance\ benefits\ line|lapta\ allowance\ benefit\ \$3000|lapta\ allowance\ benefits\ \$3000|lapta\ allowance\ benefit\ worth\ \$3000|lapta\ allowance\ benefits\ worth\ \$3000|lapta\ allowance\ benefit\ up\ to\ \$3000|lapta\ allowance\ benefits\ up\ to\ \$3000|lapta\ allowance\ benefit\ \$525|lapta\ allowance\ benefits\ \$525|lapta\ allowance\ benefit\ \$575|lapta\ allowance\ benefits\ \$575|lapta\ allowance\ benefit\ twice\ a\ month|lapta\ allowance\ benefits\ twice\ a\ month|lapta\ allowance\ benefit\ twice\ a\ year|lapta\ allowance\ benefits\ twice\ a\ year|lapta\ allowance\ benefit\ once\ a\ month|lapta\ allowance\ benefits\ once\ a\ month|lapta\ allowance\ benefit\ once\ a\ year|lapta\ allowance\ benefits\ once\ a\ year|lapta\ allowance\ benefit\.\.|lapta\ allowance\ benefits\.\.|free\ lapta\-allowance\ benefit|free\ lapta\-allowance\ benefits|includes\ lapta\-allowance\ benefit|includes\ lapta\-allowance\ benefits|with\ lapta\-allowance\ benefit|with\ lapta\-allowance\ benefits|our\ lapta\-allowance\ benefit|our\ lapta\-allowance\ benefits|your\ lapta\-allowance\ benefit|your\ lapta\-allowance\ benefits|a\ lapta\-allowance\ benefits|the\ lapta\-allowance\ benefit|monthly\ lapta\-allowance\ benefit|monthly\ lapta\-allowance\ benefits|annual\ lapta\-allowance\ benefit|annual\ lapta\-allowance\ benefits|generous\ lapta\-allowance\ benefit|generous\ lapta\-allowance\ benefits|paid\ lapta\-allowance\ benefit|paid\ lapta\-allowance\ benefits|lapta\-allowance\ benefits\ for\ employees|lapta\-allowance\ benefits\ for\ all\ staff|lapta\-allowance\ benefits\ for\ all\ employees|lapta\-allowance\ benefits\ for\ team|lapta\-allowance\ benefit\ for\ volunteers|lapta\-allowance\ benefits\ for\ volunteers|lapta\-allowance\ benefit\ for\ workers|lapta\-allowance\ benefits\ for\ workers|lapta\-allowance\ benefit\ for\ everyone|lapta\-allowance\ benefits\ for\ everyone|lapta\-allowance\ benefit\ for\ team\ members|lapta\-allowance\ benefits\ for\ team\ members|lapta\-allowance\ benefit\ for\ colleagues|lapta\-allowance\ benefits\ for\ colleagues|lapta\-allowance\ benefit\ for\ contractors|lapta\-allowance\ benefits\ for\ contractors|lapta\-allowance\ benefit\ for\ interns|lapta\-allowance\ benefits\ for\ interns|lapta\-allowance\ benefit\ package|lapta\-allowance\ benefits\ package|lapta\-allowance\ benefit\ scheme|lapta\-allowance\ benefits\ scheme|lapta\-allowance\ benefit\ policy|lapta\-allowance\ benefits\ policy|lapta\-allowance\ benefit\ perk|lapta\-allowance\ benefits\ perk|lapta\-allowance\ benefit\ options|lapta\-allowance\ benefits\ options|lapta\ allowance\ benefit\ \$3500|lapta\ allowance\ benefits\ \$3500|lapta\ allowance\ benefit\ worth\ \$3500|lapta\ allowance\ benefits\ worth\ \$3500|lapta\ allowance\ benefit\ up\ to\ \$3500|lapta\ allowance\ benefits\ up\ to\ \$3500|lapta\ allowance\ benefit\ \$625|lapta\ allowance\ benefits\ \$625|lapta\ allowance\ benefit\ \$675|lapta\ allowance\ benefits\ \$675|lapta\ allowance\ benefit\ for\ stepparents|lapta\ allowance\ benefits\ for\ stepparents|lapta\ allowance\ benefit\ for\ stepmothers|lapta\ allowance\ benefits\ for\ stepmothers|lapta\ allowance\ benefit\ for\ stepfathers|lapta\ allowance\ benefits\ for\ stepfathers|lapta\ allowance\ benefit\ for\ godparents|lapta\ allowance\ benefits\ for\ godparents|lapta\ allowance\ benefit\ for\ godmothers|lapta\ allowance\ benefits\ for\ godmothers|lapta\ allowance\ benefit\ for\ godfathers|lapta\ allowance\ benefits\ for\ godfathers|lapta\ allowance\ benefit\ for\ boyfriends|lapta\ allowance\ benefits\ for\ boyfriends|lapta\ allowance\ benefit\ for\ girlfriends|lapta\ allowance\ benefits\ for\ girlfriends|lapta\ allowance\ benefit\ marketplace|lapta\ allowance\ benefits\ marketplace|lapta\ allowance\ benefit\ store|lapta\ allowance\ benefits\ store|lapta\ allowance\ benefit\ shop|lapta\ allowance\ benefits\ shop|lapta\ allowance\ benefit\ catalog|lapta\ allowance\ benefits\ catalog|lapta\ allowance\ benefit\ catalogue|lapta\ allowance\ benefits\ catalogue|lapta\ allowance\ benefit\ directory|lapta\ allowance\ benefits\ directory|lapta\ allowance\ benefit\ guide|lapta\ allowance\ benefits\ guide|lapta\ allowance\ benefit\ handbook|lapta\ allowance\ benefits\ handbook|lapta\ allowance\ benefit\ every\ other\ month|lapta\ allowance\ benefits\ every\ other\ month|lapta\ allowance\ benefit\ every\ other\ year|lapta\ allowance\ benefits\ every\ other\ year|lapta\ allowance\ benefit\ every\ other\ week|lapta\ allowance\ benefits\ every\ other\ week|lapta\ allowance\ benefit\ twice\ weekly|lapta\ allowance\ benefits\ twice\ weekly|lapta\ allowance\ benefit\ twice\ monthly|lapta\ allowance\ benefits\ twice\ monthly|lapta\ allowance\ benefit\ twice\ yearly|lapta\ allowance\ benefits\ twice\ yearly|lapta\ allowance\ benefit\ once\ weekly|lapta\ allowance\ benefits\ once\ weekly|lapta\ allowance\ benefits\.\.\.|"lapta\ allowance\ benefit"|"lapta\ allowance\ benefits"|'lapta\ allowance\ benefit'|'lapta\ allowance\ benefits'|“lapta\ allowance\ benefit”|“lapta\ allowance\ benefits”|‘lapta\ allowance\ benefit’|‘lapta\ allowance\ benefits’|\[lapta\ allowance\ benefit\]|\[lapta\ allowance\ benefits\]|\{lapta\ allowance\ benefit\}|\{lapta\ allowance\ benefits\}|«lapta\ allowance\ benefit»|«lapta\ allowance\ benefits»|\(lapta\ allowance\ benefit|\(lapta\ allowance\ benefits|\[lapta\ allowance\ benefit|\[lapta\ allowance\ benefits|lapta​\ allowance\ benefit|lapta​\ allowance\ benefits|lapta\ allowance\ bene​fit|lapta\ allowance\ bene​fits|lapta‌\ allowance\ benefit|lapta‌\ allowance\ benefits|lapta\ allowance\ bene‌fit|lapta\ allowance\ bene‌fits|lapta‍\ allowance\ benefit|lapta‍\ allowance\ benefits|lapta\ allowance\ bene‍fit|lapta\ allowance\ bene‍fits|lapta­\ allowance\ benefit|lapta­\ allowance\ benefits|lapta\ allowance\ bene­fit|lapta\ allowance\ bene­fits|lapta⁠\ allowance\ benefit|lapta⁠\ allowance\ benefits|lapta\ allowance\ bene⁠fit|lapta\ allowance\ bene⁠fits|lapta﻿\ allowance\ benefit|lapta﻿\ allowance\ benefits|lapta\ allowance\ bene﻿fit|lapta\ allowance\ bene﻿fits|lapta\ allowance\ benefit\ \&\ perks|lapta\ allowance\ benefits\ \&\ perks|lapta\ allowance\ benefit\ \+\ perks|lapta\ allowance\ benefits\ \+\ perks|lapta\ allowance\ benefit\ \&\ benefits|lapta\ allowance\ benefits\ \&\ benefits|lapta\ allowance\ benefit\ \+\ benefits|lapta\ allowance\ benefits\ \+\ benefits|lapta\ allowance\ benefit\ \&\ extras|lapta\ allowance\ benefits\ \&\ extras|lapta\ allowance\ benefit\ \+\ extras|lapta\ allowance\ benefits\ \+\ extras|plus\ lapta\ allowance\ benefit|plus\ lapta\ allowance\ benefits|plus\ lapta\ allowance\ benefit\ program|plus\ lapta\ allowance\ benefits\ program|also\ lapta\ allowance\ benefit|also\ lapta\ allowance\ benefits|also\ lapta\ allowance\ benefit\ program|also\ lapta\ allowance\ benefits\ program|our\ lapta\ allowance\ benefit\ scheme|our\ lapta\ allowance\ benefits\ scheme|our\ lapta\ allowance\ benefit\ perk|our\ lapta\ allowance\ benefits\ perk|your\ lapta\ allowance\ benefits\ program|your\ lapta\ allowance\ benefits\ plan|your\ lapta\ allowance\ benefit\ package|your\ lapta\ allowance\ benefits\ package|your\ lapta\ allowance\ benefit\ scheme|your\ lapta\ allowance\ benefits\ scheme|your\ lapta\ allowance\ benefit\ perk|your\ lapta\ allowance\ benefits\ perk|the\ lapta\ allowance\ benefits\ program|the\ lapta\ allowance\ benefits\ scheme|the\ lapta\ allowance\ benefits\ perk|a\ lapta\ allowance\ benefits\ scheme|a\ lapta\ allowance\ benefits\ perk|free\ lapta\ allowance\ benefit\ package|free\ lapta\ allowance\ benefits\ package|free\ lapta\ allowance\ benefit\ scheme|free\ lapta\ allowance\ benefits\ scheme|free\ lapta\ allowance\ benefit\ perk|free\ lapta\ allowance\ benefits\ perk|staff\ lapta\ allowance\ benefits\ program|staff\ lapta\ allowance\ benefit\ plan|staff\ lapta\ allowance\ benefits\ plan|staff\ lapta\ allowance\ benefit\ package|staff\ lapta\ allowance\ benefits\ package|staff\ lapta\ allowance\ benefit\ scheme|staff\ lapta\ allowance\ benefits\ scheme|staff\ lapta\ allowance\ benefit\ perk|staff\ lapta\ allowance\ benefits\ perk|employee\ lapta\ allowance\ benefits\ plan|employee\ lapta\ allowance\ benefit\ package|employee\ lapta\ allowance\ benefits\ package|employee\ lapta\ allowance\ benefit\ scheme|employee\ lapta\ allowance\ benefits\ scheme|employee\ lapta\ allowance\ benefit\ perk|employee\ lapta\ allowance\ benefits\ perk|monthly\ lapta\ allowance\ benefit\ scheme|monthly\ lapta\ allowance\ benefits\ scheme|monthly\ lapta\ allowance\ benefit\ perk|monthly\ lapta\ allowance\ benefits\ perk|annual\ lapta\ allowance\ benefits\ program|annual\ lapta\ allowance\ benefits\ plan|annual\ lapta\ allowance\ benefits\ package|annual\ lapta\ allowance\ benefit\ scheme|annual\ lapta\ allowance\ benefits\ scheme|annual\ lapta\ allowance\ benefit\ perk|annual\ lapta\ allowance\ benefits\ perk|generous\ lapta\ allowance\ benefits\ plan|generous\ lapta\ allowance\ benefits\ package|generous\ lapta\ allowance\ benefit\ scheme|generous\ lapta\ allowance\ benefits\ scheme|generous\ lapta\ allowance\ benefit\ perk|generous\ lapta\ allowance\ benefits\ perk|paid\ lapta\ allowance\ benefit\ program|paid\ lapta\ allowance\ benefits\ program|paid\ lapta\ allowance\ benefit\ plan|paid\ lapta\ allowance\ benefits\ plan|paid\ lapta\ allowance\ benefit\ package|paid\ lapta\ allowance\ benefits\ package|paid\ lapta\ allowance\ benefit\ scheme|paid\ lapta\ allowance\ benefits\ scheme|paid\ lapta\ allowance\ benefit\ perk|paid\ lapta\ allowance\ benefits\ perk|includes\ lapta\ allowance\ benefits\ program|includes\ lapta\ allowance\ benefit\ plan|includes\ lapta\ allowance\ benefits\ plan|includes\ lapta\ allowance\ benefit\ package|includes\ lapta\ allowance\ benefits\ package|includes\ lapta\ allowance\ benefit\ scheme|includes\ lapta\ allowance\ benefits\ scheme|includes\ lapta\ allowance\ benefit\ perk|includes\ lapta\ allowance\ benefits\ perk|with\ lapta\ allowance\ benefit\ program|with\ lapta\ allowance\ benefits\ program|with\ lapta\ allowance\ benefit\ plan|with\ lapta\ allowance\ benefits\ plan|with\ lapta\ allowance\ benefit\ package|with\ lapta\ allowance\ benefits\ package|with\ lapta\ allowance\ benefit\ scheme|with\ lapta\ allowance\ benefits\ scheme|with\ lapta\ allowance\ benefit\ perk|with\ lapta\ allowance\ benefits\ perk|lapta\ allowance\ benefit\ for\ fiances|lapta\ allowance\ benefits\ for\ fiances|lapta\ allowance\ benefit\ for\ fiancees|lapta\ allowance\ benefits\ for\ fiancees|lapta\ allowance\ benefit\ for\ roommates|lapta\ allowance\ benefits\ for\ roommates|lapta\ allowance\ benefit\ for\ housemates|lapta\ allowance\ benefits\ for\ housemates|lapta\ allowance\ benefit\ for\ neighbors|lapta\ allowance\ benefits\ for\ neighbors|lapta\ allowance\ benefit\ for\ neighbours|lapta\ allowance\ benefits\ for\ neighbours|lapta\ allowance\ benefit\ for\ guests|lapta\ allowance\ benefits\ for\ guests|lapta\ allowance\ benefit\ for\ visitors|lapta\ allowance\ benefits\ for\ visitors|lapta\ allowance\ benefit\ lounge|lapta\ allowance\ benefits\ lounge|lapta\ allowance\ benefit\ room|lapta\ allowance\ benefits\ room|lapta\ allowance\ benefit\ space|lapta\ allowance\ benefits\ space|lapta\ allowance\ benefit\ area|lapta\ allowance\ benefits\ area|lapta\ allowance\ benefit\ zone|lapta\ allowance\ benefits\ zone|lapta\ allowance\ benefit\ corner|lapta\ allowance\ benefits\ corner|lapta\ allowance\ benefit\ hub|lapta\ allowance\ benefits\ hub|lapta\ allowance\ benefit\ club|lapta\ allowance\ benefits\ club|lapta\ allowance\ benefit\ \$4000|lapta\ allowance\ benefits\ \$4000|lapta\ allowance\ benefit\ worth\ \$4000|lapta\ allowance\ benefits\ worth\ \$4000|lapta\ allowance\ benefit\ up\ to\ \$4000|lapta\ allowance\ benefits\ up\ to\ \$4000|lapta\ allowance\ benefit\ \$725|lapta\ allowance\ benefits\ \$725|lapta\ allowance\ benefit\ \$775|lapta\ allowance\ benefits\ \$775|lapta\ allowance\ benefit\ every\ fortnight|lapta\ allowance\ benefits\ every\ fortnight|lapta\ allowance\ benefit\ fortnightly|lapta\ allowance\ benefits\ fortnightly|lapta\ allowance\ benefit\ biweekly|lapta\ allowance\ benefits\ biweekly|lapta\ allowance\ benefit\ every\ two\ weeks|lapta\ allowance\ benefits\ every\ two\ weeks|lapta\ allowance\ benefit\ every\ two\ months|lapta\ allowance\ benefits\ every\ two\ months|lapta\ allowance\ benefit\~|lapta\ allowance\ benefits\~|lapta\ allowance\ benefit\*|lapta\ allowance\ benefits\*|lapta\ allowance\ benefit\ for\ landlords|lapta\ allowance\ benefits\ for\ landlords|lapta\ allowance\ benefit\ for\ landladies|lapta\ allowance\ benefits\ for\ landladies|lapta\ allowance\ benefit\ for\ tenants|lapta\ allowance\ benefits\ for\ tenants|lapta\ allowance\ benefit\ for\ renters|lapta\ allowance\ benefits\ for\ renters|lapta\ allowance\ benefit\ for\ homeowners|lapta\ allowance\ benefits\ for\ homeowners|lapta\ allowance\ benefit\ for\ residents|lapta\ allowance\ benefits\ for\ residents|lapta\ allowance\ benefit\ for\ occupants|lapta\ allowance\ benefits\ for\ occupants|lapta\ allowance\ benefit\ for\ dwellers|lapta\ allowance\ benefits\ for\ dwellers|lapta\ allowance\ benefit\ for\ lodgers|lapta\ allowance\ benefits\ for\ lodgers|lapta\ allowance\ benefit\ for\ boarders|lapta\ allowance\ benefits\ for\ boarders|lapta\ allowance\ benefit\ arena|lapta\ allowance\ benefits\ arena|lapta\ allowance\ benefit\ stadium|lapta\ allowance\ benefits\ stadium|lapta\ allowance\ benefit\ venue|lapta\ allowance\ benefits\ venue|lapta\ allowance\ benefit\ campus|lapta\ allowance\ benefits\ campus|lapta\ allowance\ benefit\ facility|lapta\ allowance\ benefits\ facility|lapta\ allowance\ benefit\ complex|lapta\ allowance\ benefits\ complex|lapta\ allowance\ benefit\ pavilion|lapta\ allowance\ benefits\ pavilion|lapta\ allowance\ benefit\ terrace|lapta\ allowance\ benefits\ terrace|lapta\ allowance\ benefit\ balcony|lapta\ allowance\ benefits\ balcony|lapta\ allowance\ benefit\ deck|lapta\ allowance\ benefits\ deck|lapta\ allowance\ benefit\ patio|lapta\ allowance\ benefits\ patio|lapta\ allowance\ benefit\ \$4500|lapta\ allowance\ benefits\ \$4500|lapta\ allowance\ benefit\ worth\ \$4500|lapta\ allowance\ benefits\ worth\ \$4500|lapta\ allowance\ benefit\ up\ to\ \$4500|lapta\ allowance\ benefits\ up\ to\ \$4500|lapta\ allowance\ benefit\ \$825|lapta\ allowance\ benefits\ \$825|lapta\ allowance\ benefit\ \$875|lapta\ allowance\ benefits\ \$875|lapta\ allowance\ benefit\ each\ quarter|lapta\ allowance\ benefits\ each\ quarter|lapta\ allowance\ benefit\ per\ quarter|lapta\ allowance\ benefits\ per\ quarter|lapta\ allowance\ benefit\ every\ semester|lapta\ allowance\ benefits\ every\ semester|lapta\ allowance\ benefit\ each\ semester|lapta\ allowance\ benefits\ each\ semester|lapta\ allowance\ benefit\ per\ semester|lapta\ allowance\ benefits\ per\ semester|lapta\ allowance\ benefit\ every\ trimester|lapta\ allowance\ benefits\ every\ trimester|lapta\ allowance\ benefit\^|lapta\ allowance\ benefits\^|lapta\ allowance\ benefit\#|lapta\ allowance\ benefits\#|lapta\ allowance\ benefit@|lapta\ allowance\ benefits@|•lapta\ allowance\ benefit|•lapta\ allowance\ benefits|\*\ lapta\ allowance\ benefit|\*\ lapta\ allowance\ benefits|>\ lapta\ allowance\ benefit|>\ lapta\ allowance\ benefits|—\ lapta\ allowance\ benefit|—\ lapta\ allowance\ benefits|–\ lapta\ allowance\ benefit|–\ lapta\ allowance\ benefits|enjoy\ lapta\ allowance\ benefit|enjoy\ lapta\ allowance\ benefits|enjoy\ lapta\ allowance\ benefit\ program|enjoy\ lapta\ allowance\ benefits\ program|get\ lapta\ allowance\ benefit|get\ lapta\ allowance\ benefits|get\ lapta\ allowance\ benefit\ program|get\ lapta\ allowance\ benefits\ program|receive\ lapta\ allowance\ benefit|receive\ lapta\ allowance\ benefits|receive\ lapta\ allowance\ benefit\ program|receive\ lapta\ allowance\ benefits\ program|offering\ lapta\ allowance\ benefit|offering\ lapta\ allowance\ benefits|offering\ lapta\ allowance\ benefit\ program|offering\ lapta\ allowance\ benefits\ program|providing\ lapta\ allowance\ benefit|providing\ lapta\ allowance\ benefits|providing\ lapta\ allowance\ benefit\ program|providing\ lapta\ allowance\ benefits\ program|featuring\ lapta\ allowance\ benefit|featuring\ lapta\ allowance\ benefits|featuring\ lapta\ allowance\ benefit\ program|featuring\ lapta\ allowance\ benefits\ program|lapta\ allowance\ benefit\ \&\ rewards|lapta\ allowance\ benefits\ \&\ rewards|lapta\ allowance\ benefit\ \+\ rewards|lapta\ allowance\ benefits\ \+\ rewards|lapta\ allowance\ benefit\ \&\ savings|lapta\ allowance\ benefits\ \&\ savings|lapta\ allowance\ benefit\ \+\ savings|lapta\ allowance\ benefits\ \+\ savings|lapta\ allowance\ benefit\ \&\ discounts|lapta\ allowance\ benefits\ \&\ discounts|lapta\ allowance\ benefit\ \+\ discounts|lapta\ allowance\ benefits\ \+\ discounts|‹lapta\ allowance\ benefit›|‹lapta\ allowance\ benefits›|„lapta\ allowance\ benefit“|„lapta\ allowance\ benefits“|〈lapta\ allowance\ benefit〉|〈lapta\ allowance\ benefits〉|​lapta\ allowance\ benefit|​lapta\ allowance\ benefits|lapta\ allowance\ benefit​|lapta\ allowance\ benefits​|⁠lapta\ allowance\ benefit|⁠lapta\ allowance\ benefits|lapta\ allowance\ benefit⁠|lapta\ allowance\ benefits⁠|﻿lapta\ allowance\ benefit|﻿lapta\ allowance\ benefits|lapta\ allowance\ benefit﻿|lapta\ allowance\ benefits﻿|great\ lapta\ allowance\ benefit|great\ lapta\ allowance\ benefits|great\ lapta\ allowance\ benefit\ program|discounted\ lapta\ allowance\ benefit|discounted\ lapta\ allowance\ benefits|discounted\ lapta\ allowance\ benefit\ program|employer\-paid\ lapta\ allowance\ benefit|employer\-paid\ lapta\ allowance\ benefits|employer\-paid\ lapta\ allowance\ benefit\ program|company\-paid\ lapta\ allowance\ benefit|company\-paid\ lapta\ allowance\ benefits|company\-paid\ lapta\ allowance\ benefit\ program|exclusive\ lapta\ allowance\ benefit|exclusive\ lapta\ allowance\ benefits|exclusive\ lapta\ allowance\ benefit\ program|premium\ lapta\ allowance\ benefit|premium\ lapta\ allowance\ benefits|premium\ lapta\ allowance\ benefit\ program|lapta\ allowance\ benefit\ after\ probation|lapta\ allowance\ benefits\ after\ probation|lapta\ allowance\ benefit\ for\ part\-time\ employees|lapta\ allowance\ benefits\ for\ part\-time\ employees|lapta\ allowance\ benefit\ for\ full\-time\ employees|lapta\ allowance\ benefits\ for\ full\-time\ employees|lapta\ allowance\ benefit\?\?|lapta\ allowance\ benefits\?\?|lapta\ allowance\ benefits!\?|lapta\ allowance\ benefit\ for\ customers|lapta\ allowance\ benefits\ for\ customers|lapta\ allowance\ benefit\ for\ clients|lapta\ allowance\ benefits\ for\ clients|lapta\ allowance\ benefits\ for\ members|lapta\ allowance\ benefit\ for\ subscribers|lapta\ allowance\ benefits\ for\ subscribers|lapta\ allowance\ benefit\ for\ patrons|lapta\ allowance\ benefits\ for\ patrons|lapta\ allowance\ benefit\ for\ shoppers|lapta\ allowance\ benefits\ for\ shoppers|lapta\ allowance\ benefit\ for\ buyers|lapta\ allowance\ benefits\ for\ buyers|lapta\ allowance\ benefit\ for\ users|lapta\ allowance\ benefits\ for\ users|lapta\ allowance\ benefit\ studio|lapta\ allowance\ benefits\ studio|lapta\ allowance\ benefit\ gymnasium|lapta\ allowance\ benefits\ gymnasium|lapta\ allowance\ benefit\ courtyard|lapta\ allowance\ benefits\ courtyard|lapta\ allowance\ benefit\ garden|lapta\ allowance\ benefits\ garden|lapta\ allowance\ benefit\ rooftop|lapta\ allowance\ benefits\ rooftop|lapta\ allowance\ benefit\ clubhouse|lapta\ allowance\ benefits\ clubhouse|lapta\ allowance\ benefit\ lodge|lapta\ allowance\ benefits\ lodge|lapta\ allowance\ benefit\ resort|lapta\ allowance\ benefits\ resort|lapta\ allowance\ benefit\ \$5000|lapta\ allowance\ benefits\ \$5000|lapta\ allowance\ benefit\ worth\ \$5000|lapta\ allowance\ benefits\ worth\ \$5000|lapta\ allowance\ benefit\ up\ to\ \$5000|lapta\ allowance\ benefits\ up\ to\ \$5000|lapta\ allowance\ benefit\ \$925|lapta\ allowance\ benefits\ \$925|lapta\ allowance\ benefit\ \$975|lapta\ allowance\ benefits\ \$975|lapta\ allowance\ benefit\ per\ annum|lapta\ allowance\ benefits\ per\ annum|lapta\ allowance\ benefit\ each\ trimester|lapta\ allowance\ benefits\ each\ trimester|lapta\ allowance\ benefit\ per\ trimester|lapta\ allowance\ benefits\ per\ trimester|lapta\ allowance\ benefit\ every\ academic\ year|lapta\ allowance\ benefits\ every\ academic\ year|lapta\ allowance\ benefit\ each\ academic\ year|lapta\ allowance\ benefits\ each\ academic\ year|claim\ lapta\ allowance\ benefit|claim\ lapta\ allowance\ benefits|redeem\ lapta\ allowance\ benefit|redeem\ lapta\ allowance\ benefits|unlock\ lapta\ allowance\ benefit|unlock\ lapta\ allowance\ benefits|access\ lapta\ allowance\ benefit|access\ lapta\ allowance\ benefits|explore\ lapta\ allowance\ benefit|explore\ lapta\ allowance\ benefits|discover\ lapta\ allowance\ benefit|discover\ lapta\ allowance\ benefits|lapta\ allowance\ benefit\ \&\ bonuses|lapta\ allowance\ benefits\ \&\ bonuses|lapta\ allowance\ benefit\ \+\ bonuses|lapta\ allowance\ benefits\ \+\ bonuses|lapta\ allowance\ benefit\ \&\ offers|lapta\ allowance\ benefits\ \&\ offers|lapta\ allowance\ benefit\ \+\ offers|lapta\ allowance\ benefits\ \+\ offers|lapta\ allowance\ benefit\ \&\ deals|lapta\ allowance\ benefits\ \&\ deals|lapta\ allowance\ benefit\ \+\ deals|lapta\ allowance\ benefits\ \+\ deals|《lapta\ allowance\ benefit》|《lapta\ allowance\ benefits》|「lapta\ allowance\ benefit」|「lapta\ allowance\ benefits」|【lapta\ allowance\ benefit】|【lapta\ allowance\ benefits】|lapta\ allowance\ benefit%|lapta\ allowance\ benefits%|amazing\ lapta\ allowance\ benefit|amazing\ lapta\ allowance\ benefits|amazing\ lapta\ allowance\ benefit\ program|wonderful\ lapta\ allowance\ benefit|wonderful\ lapta\ allowance\ benefits|wonderful\ lapta\ allowance\ benefit\ program|outstanding\ lapta\ allowance\ benefit|outstanding\ lapta\ allowance\ benefits|outstanding\ lapta\ allowance\ benefit\ program|exceptional\ lapta\ allowance\ benefit|exceptional\ lapta\ allowance\ benefits|exceptional\ lapta\ allowance\ benefit\ program|special\ lapta\ allowance\ benefit|special\ lapta\ allowance\ benefits|special\ lapta\ allowance\ benefit\ program|unique\ lapta\ allowance\ benefit|unique\ lapta\ allowance\ benefits|unique\ lapta\ allowance\ benefit\ program|\$200\ lapta\ allowance\ benefit|\$200\ lapta\ allowance\ benefits|\$500\ lapta\ allowance\ benefit|\$500\ lapta\ allowance\ benefits|lapta\ allowance\ benefit\ up\ to\ \$500|lapta\ allowance\ benefits\ up\ to\ \$500|lapta\ allowance\ benefit\ on\ fridays|lapta\ allowance\ benefits\ on\ fridays|lapta\ allowance\ benefit\ on\ weekends|lapta\ allowance\ benefits\ on\ weekends|lapta\ allowance\ benefit\ every\ friday|lapta\ allowance\ benefit\ each\ friday|lapta\ allowance\ benefit\ for\ athletes|lapta\ allowance\ benefits\ for\ athletes|lapta\ allowance\ benefit\ for\ players|lapta\ allowance\ benefits\ for\ players|lapta\ allowance\ benefit\ for\ coaches|lapta\ allowance\ benefits\ for\ coaches|lapta\ allowance\ benefit\ for\ referees|lapta\ allowance\ benefits\ for\ referees|lapta\ allowance\ benefit\ for\ spectators|lapta\ allowance\ benefits\ for\ spectators|lapta\ allowance\ benefit\ for\ fans|lapta\ allowance\ benefits\ for\ fans|lapta\ allowance\ benefit\ for\ supporters|lapta\ allowance\ benefits\ for\ supporters|lapta\ allowance\ benefit\ field|lapta\ allowance\ benefits\ field|lapta\ allowance\ benefit\ court|lapta\ allowance\ benefits\ court|lapta\ allowance\ benefit\ pitch|lapta\ allowance\ benefits\ pitch|lapta\ allowance\ benefit\ rink|lapta\ allowance\ benefits\ rink|lapta\ allowance\ benefit\ pool|lapta\ allowance\ benefits\ pool|lapta\ allowance\ benefit\ track|lapta\ allowance\ benefits\ track|lapta\ allowance\ benefit\ trail|lapta\ allowance\ benefits\ trail|lapta\ allowance\ benefit\ beach|lapta\ allowance\ benefits\ beach|lapta\ allowance\ benefit\ \$5500|lapta\ allowance\ benefits\ \$5500|lapta\ allowance\ benefit\ worth\ \$5500|lapta\ allowance\ benefits\ worth\ \$5500|lapta\ allowance\ benefit\ up\ to\ \$5500|lapta\ allowance\ benefits\ up\ to\ \$5500|lapta\ allowance\ benefit\ \$1025|lapta\ allowance\ benefits\ \$1025|lapta\ allowance\ benefit\ \$1075|lapta\ allowance\ benefits\ \$1075|lapta\ allowance\ benefit\ each\ season|lapta\ allowance\ benefits\ each\ season|lapta\ allowance\ benefit\ per\ season|lapta\ allowance\ benefits\ per\ season|lapta\ allowance\ benefit\ every\ term|lapta\ allowance\ benefits\ every\ term|lapta\ allowance\ benefit\ each\ term|lapta\ allowance\ benefits\ each\ term|lapta\ allowance\ benefit\ per\ term|lapta\ allowance\ benefits\ per\ term|join\ lapta\ allowance\ benefit|join\ lapta\ allowance\ benefits|try\ lapta\ allowance\ benefit|try\ lapta\ allowance\ benefits|book\ lapta\ allowance\ benefit|book\ lapta\ allowance\ benefits|reserve\ lapta\ allowance\ benefit|reserve\ lapta\ allowance\ benefits|schedule\ lapta\ allowance\ benefit|schedule\ lapta\ allowance\ benefits|attend\ lapta\ allowance\ benefit|attend\ lapta\ allowance\ benefits|lapta\ allowance\ benefit\ \&\ prizes|lapta\ allowance\ benefits\ \&\ prizes|lapta\ allowance\ benefit\ \+\ prizes|lapta\ allowance\ benefits\ \+\ prizes|lapta\ allowance\ benefit\ \&\ gifts|lapta\ allowance\ benefits\ \&\ gifts|lapta\ allowance\ benefit\ \+\ gifts|lapta\ allowance\ benefits\ \+\ gifts|lapta\ allowance\ benefit\ \&\ treats|lapta\ allowance\ benefits\ \&\ treats|lapta\ allowance\ benefit\ \+\ treats|lapta\ allowance\ benefits\ \+\ treats|〔lapta\ allowance\ benefit〕|〔lapta\ allowance\ benefits〕|『lapta\ allowance\ benefit』|『lapta\ allowance\ benefits』|lapta\ allowance\ benefit_|lapta\ allowance\ benefits_|lapta\ allowance\ benefit>|lapta\ allowance\ benefits>|our\ weekly\ lapta\ allowance\ benefit|our\ weekly\ lapta\ allowance\ benefits|our\ monthly\ lapta\ allowance\ benefit|our\ monthly\ lapta\ allowance\ benefits|lapta\ allowance\ benefits\ of\ \$75|weekly\ lapta\ allowance\ benefits\ package|lapta\ allowance\ benefit\ for\ casual\ staff|lapta\ allowance\ benefits\ for\ casual\ staff|lapta\ allowance\ benefit\ for\ agency\ staff|lapta\ allowance\ benefits\ for\ agency\ staff|lapta\ allowance\ benefit\ for\ associates|lapta\ allowance\ benefits\ for\ associates|lapta\ allowance\ benefit\ for\ consultants|lapta\ allowance\ benefits\ for\ consultants|lapta\ allowance\ benefit\ for\ bar\ staff|lapta\ allowance\ benefits\ for\ bar\ staff|lapta\ allowance\ benefit\ for\ leadership|lapta\ allowance\ benefits\ for\ leadership|lapta\ allowance\ benefit\ for\ supervisors|lapta\ allowance\ benefits\ for\ supervisors|lapta\ allowance\ benefit\ of\ 200\ dollars|lapta\ allowance\ benefits\ of\ 200\ dollars|lapta\ allowance\ benefit\ for\ employees\ only|lapta\ allowance\ benefits\ for\ employees\ only|lapta\ allowance\ benefit\ up\ to\ \$50|lapta\ allowance\ benefits\ up\ to\ \$50|lapta\ allowance\ benefit\ \$50|lapta\ allowance\ benefits\ \$50|lapta\ allowance\ benefit\ \-\ free|lapta\ allowance\ benefits\ \-\ free|lapta\ allowance\ benefit\ starting\ now|lapta\ allowance\ benefits\ starting\ now|unlimited\ lapta\ allowance\ benefit|unlimited\ lapta\ allowance\ benefits|unlimited\ lapta\ allowance\ benefit\ program|full\ lapta\ allowance\ benefit|full\ lapta\ allowance\ benefits|full\ lapta\ allowance\ benefit\ program|comprehensive\ lapta\ allowance\ benefit|comprehensive\ lapta\ allowance\ benefits|comprehensive\ lapta\ allowance\ benefit\ program|onsite\ lapta\ allowance\ benefit|onsite\ lapta\ allowance\ benefits|onsite\ lapta\ allowance\ benefit\ program|on\-site\ lapta\ allowance\ benefit|on\-site\ lapta\ allowance\ benefits|on\-site\ lapta\ allowance\ benefit\ program|lapta\ allowance\ benefit\ programme|lapta\ allowance\ benefits\ programme|lapta\ allowance\ benefit\ programmes|lapta\ allowance\ benefit\ \(annual\)|lapta\ allowance\ benefits\ \(annual\)|lapta\ allowance\ benefit\ covered|lapta\ allowance\ benefits\ covered|lapta\ allowance\ benefit\ upon\ joining|lapta\ allowance\ benefits\ upon\ joining|lapta\ allowance\ benefit\ on\ joining|lapta\ allowance\ benefit\ when\ you\ join|lapta\ allowance\ benefit\ program:|lapta\ allowance\ benefit\ program\?|lapta\ allowance\ benefits\ program:|\*\*lapta\ allowance\ benefit\ program\*\*|\*lapta\ allowance\ benefit\ program\*|lapta\ allowance\ benefit\ deals|lapta\ allowance\ benefit\ offers|lapta\ allowance\ benefits\ deals|lapta\ allowance\ benefits\ offers|lapta\ allowance\ benefit\ included\?|lapta\ allowance\ benefits\ included\?|lapta\ allowance\ benefit\ guaranteed|lapta\ allowance\ benefits\ guaranteed|lapta\ allowance\ benefit\ on\ us|lapta\ allowance\ benefits\ on\ us|lapta\ allowance\ benefit\ too|lapta\ allowance\ benefits\ too|lapta\ allowance\ benefit\ in\ pay|lapta\ allowance\ benefits\ in\ pay|lapta\ allowance\ benefit\ \(level\ 2\)|lapta\ allowance\ benefits\ \(level\ 2\)|lapta\ allowance\ benefit\ level\ 2|lapta\ allowance\ benefits\ level\ 2|lapta\ allowance\ benefit\ \(level\ 3\)|lapta\ allowance\ benefit\ level\ 3|lapta\ allowance\ benefit\ \(optional\)|lapta\ allowance\ benefits\ \(optional\)|lapta\ allowance\ benefit\ \(voluntary\)|lapta\ allowance\ benefits\ \(voluntary\)|lapta\ allowance\ benefit\ \(elective\)|lapta\ allowance\ benefits\ \(elective\)|lapta\ allowance\ benefit\ \(extra\)|lapta\ allowance\ benefits\ \(extra\)|lapta\ allowance\ benefit\ \(bonus\)|lapta\ allowance\ benefits\ \(bonus\)|lapta\ allowance\ benefit\ \(additional\)|lapta\ allowance\ benefits\ \(additional\)|lapta\ allowance\ benefit\ \(available\)|lapta\ allowance\ benefits\ \(available\)|lapta\ allowance\ benefit\ \(offered\)|lapta\ allowance\ benefits\ \(offered\)|lapta\ allowance\ benefit\ \(provided\)|lapta\ allowance\ benefits\ \(provided\)|lapta\ allowance\ benefit\ \(complimentary\)|lapta\ allowance\ benefits\ \(complimentary\)|lapta\ allowance\ benefit\ \(free\ of\ charge\)|lapta\ allowance\ benefits\ \(free\ of\ charge\)|lapta\ allowance\ benefit\ \(at\ no\ cost\)|lapta\ allowance\ benefits\ \(at\ no\ cost\)|lapta\ allowance\ benefit\ \(where\ applicable\)|lapta\ allowance\ benefits\ \(where\ applicable\)|lapta\ allowance\ benefit\ \(subject\ to\ availability\)|lapta\ allowance\ benefits\ \(subject\ to\ availability\)|lapta\ allowance\ benefit\ \(terms\ apply\)|lapta\ allowance\ benefits\ \(terms\ apply\)|lapta\ allowance\ benefit\ optional|lapta\ allowance\ benefits\ optional|optional\ lapta\ allowance\ benefit|optional\ lapta\ allowance\ benefits|lapta\ allowance\ optional\ benefit|lapta\ allowance\ optional\ benefits|lapta\ allowance\ benefit\ as\ an\ extra|lapta\ allowance\ benefits\ as\ an\ extra|lapta\ allowance\ benefit\ as\ a\ bonus|lapta\ allowance\ benefits\ as\ a\ bonus|lapta\ allowance\ benefit\ where\ applicable|lapta\ allowance\ benefits\ where\ applicable|lapta\ allowance\ benefit\ subject\ to\ availability|lapta\ allowance\ benefits\ subject\ to\ availability|lapta\ allowance\ benefit\ terms\ apply|lapta\ allowance\ benefits\ terms\ apply|lapta\ allowance\ benefit\ at\ no\ extra\ cost|lapta\ allowance\ benefits\ at\ no\ extra\ cost|lapta\ allowance\ benefit\ free\ of\ charge|lapta\ allowance\ benefits\ free\ of\ charge|lapta\ allowance\ benefit\ at\ no\ charge|lapta\ allowance\ benefits\ at\ no\ charge|lapta\ allowance\ benefit\ as\ part\ of\ compensation|lapta\ allowance\ benefits\ as\ part\ of\ compensation|lapta\ allowance\ benefit\ available\ now|lapta\ allowance\ benefits\ available\ now|lapta\ allowance\ benefit\ to\ employees|lapta\ allowance\ benefits\ to\ employees|lapta\ allowance\ benefit\ offering|lapta\ allowance\ benefits\ offering|lapta\ allowance\ benefit\ as\ well|lapta\ allowance\ benefits\ as\ well|lapta\ allowance\ benefit\ daily|lapta\ allowance\ benefits\ daily|lapta\ allowance\ benefit\ at\ work|lapta\ allowance\ benefits\ at\ work|lapta\ allowance\ benefit\ on\ site|lapta\ allowance\ benefits\ on\ site|lapta\ allowance\ benefit\ program\ at\ work|lapta\ allowance\ benefit\ program\ on\ site|lapta\ allowance\ benefit—included|lapta\ allowance\ benefits—included|lapta\ allowance\ benefit\ \&\ program|lapta\ allowance\ benefits\ \&\ program|lapta\ allowance\ benefit\ \(no\ cost\)|lapta\ allowance\ benefits\ \(no\ cost\)|lapta\ allowance\ benefit\ for\ the\ season|lapta\ allowance\ benefits\ for\ the\ season|lapta\ allowance\ benefit\ annual|lapta\ allowance\ benefits\ annual|eligible\ for\ lapta\ allowance\ benefit|eligible\ for\ lapta\ allowance\ benefits|lapta\ allowance\ benefit\ eligible|lapta\ allowance\ benefits\ eligible|free\ lapta\ allowance\ benefit\ \(optional\)|free\ lapta\ allowance\ benefits\ \(optional\)|lapta\ allowance\ benefit\ \(perk\)|lapta\ allowance\ benefits\ \(perk\)|lapta\ allowance\ benefit\ \(yearly\)|lapta\ allowance\ benefits\ \(yearly\)|lapta\ allowance\ benefit\ \(seasonal\)|lapta\ allowance\ benefits\ \(seasonal\)|lapta\ allowance\ benefit\ \(unlimited\)|lapta\ allowance\ benefits\ \(unlimited\)|lapta\ allowance\ benefit\ \(for\ all\)|lapta\ allowance\ benefits\ \(for\ all\)|lapta\ allowance\ benefit\ \(season\)|lapta\ allowance\ benefits\ \(season\)|lapta\ allowance\ benefit\ for\ cousin|lapta\ allowance\ benefits\ for\ cousin|lapta\ allowance\ benefit\ for\ son|lapta\ allowance\ benefits\ for\ son|lapta\ allowance\ benefit\ for\ daughter|lapta\ allowance\ benefits\ for\ daughter|lapta\ allowance\ benefit\ for\ brother|lapta\ allowance\ benefits\ for\ brother|lapta\ allowance\ benefit\ for\ sister|lapta\ allowance\ benefits\ for\ sister|lapta\ allowance\ benefit\ for\ husband|lapta\ allowance\ benefits\ for\ husband|lapta\ allowance\ benefit\ for\ wife|lapta\ allowance\ benefits\ for\ wife|lapta\ allowance\ benefit\ for\ niece|lapta\ allowance\ benefits\ for\ niece|lapta\ allowance\ benefit\ for\ nephew|lapta\ allowance\ benefits\ for\ nephew|lapta\ allowance\ benefit\ for\ uncle|lapta\ allowance\ benefits\ for\ uncle|lapta\ allowance\ benefit\ for\ aunt|lapta\ allowance\ benefits\ for\ aunt|lapta\ allowance\ benefit\ for\ grandchild|lapta\ allowance\ benefits\ for\ grandchild|lapta\ allowance\ benefit\ for\ sibling|lapta\ allowance\ benefits\ for\ sibling|lapta\ allowance\ benefit\ for\ parent|lapta\ allowance\ benefits\ for\ parent|lapta\ allowance\ benefit\ for\ mother|lapta\ allowance\ benefits\ for\ mother|lapta\ allowance\ benefit\ for\ father|lapta\ allowance\ benefits\ for\ father|lapta\ allowance\ benefit\ for\ child|lapta\ allowance\ benefits\ for\ child|lapta\ allowance\ benefit\ for\ spouse|lapta\ allowance\ benefits\ for\ spouse|lapta\ allowance\ benefit\ for\ partner|lapta\ allowance\ benefits\ for\ partner|lapta\ allowance\ benefit\ for\ dependent|lapta\ allowance\ benefits\ for\ dependent|lapta\ allowance\ benefit\ for\ retiree|lapta\ allowance\ benefits\ for\ retiree|lapta\ allowance\ benefit\ for\ veteran|lapta\ allowance\ benefits\ for\ veteran|lapta\ allowance\ benefit\ for\ senior|lapta\ allowance\ benefits\ for\ senior|lapta\ allowance\ benefit\ for\ grandparent|lapta\ allowance\ benefits\ for\ grandparent|lapta\ allowance\ benefit\ for\ toddler|lapta\ allowance\ benefits\ for\ toddler|lapta\ allowance\ benefit\ for\ infant|lapta\ allowance\ benefits\ for\ infant|lapta\ allowance\ benefit\ for\ baby|lapta\ allowance\ benefits\ for\ baby|lapta\ allowance\ benefit\ for\ teen|lapta\ allowance\ benefits\ for\ teen|lapta\ allowance\ benefit\ for\ teenager|lapta\ allowance\ benefits\ for\ teenager|lapta\ allowance\ benefit\ for\ adult|lapta\ allowance\ benefits\ for\ adult|lapta\ allowance\ benefit\ for\ woman|lapta\ allowance\ benefits\ for\ woman|lapta\ allowance\ benefit\ for\ man|lapta\ allowance\ benefits\ for\ man|lapta\ allowance\ benefit\ for\ girl|lapta\ allowance\ benefits\ for\ girl|lapta\ allowance\ benefit\ for\ boy|lapta\ allowance\ benefits\ for\ boy|lapta\ allowance\ benefit\ for\ your\ family|lapta\ allowance\ benefits\ for\ your\ family|lapta\ allowance\ benefit\ for\ family|lapta\ allowance\ benefits\ for\ family|lapta\ allowance\ benefit\ for\ your\ friends|lapta\ allowance\ benefits\ for\ your\ friends|lapta\ allowance\ benefit\ program\ included|lapta\ allowance\ benefits\ program\ included|lapta\ allowance\ benefit\ package\ included|lapta\ allowance\ benefits\ package\ included|lapta\ allowance\ benefit\ plan\ included|lapta\ allowance\ benefits\ plan\ included|lapta\ allowance\ benefit\ for\ coworkers|lapta\ allowance\ benefits\ for\ coworkers|lapta\ allowance\ benefit\ for\ co\-workers|lapta\ allowance\ benefits\ for\ co\-workers|lapta\ allowance\ benefit\ for\ coworker|lapta\ allowance\ benefits\ for\ coworker|lapta\ allowance\ benefit\ tomorrow|lapta\ allowance\ benefits\ tomorrow|lapta\ allowance\ benefit\ forever|lapta\ allowance\ benefits\ forever|lapta\ allowance\ benefit\ plus|lapta\ allowance\ benefits\ plus|lapta\ allowance\ benefit\ tonight|lapta\ allowance\ benefits\ tonight|lapta\ allowance\ benefit\ always|lapta\ allowance\ benefits\ always|lapta\ allowance\ benefit\ gym|lapta\ allowance\ benefits\ gym|lapta\ allowance\ benefit\ \(gym\)|lapta\ allowance\ benefits\ \(gym\)|lapta\ allowance\ benefit\ for\ friend|lapta\ allowance\ benefits\ for\ friend|lapta\ allowance\ benefit\ for\ friends|lapta\ allowance\ benefits\ for\ friends|lapta\ allowance\ benefit\ for\ grandma|lapta\ allowance\ benefits\ for\ grandma|lapta\ allowance\ benefit\ for\ grandpa|lapta\ allowance\ benefits\ for\ grandpa|lapta\ allowance\ benefit\ for\ roommate|lapta\ allowance\ benefits\ for\ roommate|lapta\ allowance\ benefit\ for\ boyfriend|lapta\ allowance\ benefits\ for\ boyfriend|lapta\ allowance\ benefit\ for\ girlfriend|lapta\ allowance\ benefits\ for\ girlfriend|lapta\ allowance\ benefit\ of\ \$650|lapta\ allowance\ benefits\ of\ \$650|lapta\ allowance\ benefit\ worth\ \$650|lapta\ allowance\ benefits\ worth\ \$650|lapta\ allowance\ benefit\ up\ to\ \$650|lapta\ allowance\ benefits\ up\ to\ \$650|lapta\ allowance\ benefit\ \$650|lapta\ allowance\ benefits\ \$650|lapta\ allowance\ benefit\ of\ \$750|lapta\ allowance\ benefits\ of\ \$750|lapta\ allowance\ benefit\ worth\ \$750|lapta\ allowance\ benefits\ worth\ \$750|lapta\ allowance\ benefit\ up\ to\ \$750|lapta\ allowance\ benefits\ up\ to\ \$750|lapta\ allowance\ benefit\ \$750|lapta\ allowance\ benefits\ \$750|lapta\ allowance\ benefit\ of\ \$850|lapta\ allowance\ benefits\ of\ \$850|lapta\ allowance\ benefit\ worth\ \$850|lapta\ allowance\ benefits\ worth\ \$850|lapta\ allowance\ benefit\ up\ to\ \$850|lapta\ allowance\ benefits\ up\ to\ \$850|lapta\ allowance\ benefit\ \$850|lapta\ allowance\ benefits\ \$850|lapta\ allowance\ benefit\ \(pool\)|lapta\ allowance\ benefits\ \(pool\)|lapta\ allowance\ benefit\ \(court\)|lapta\ allowance\ benefits\ \(court\)|lapta\ allowance\ benefit\ \(field\)|lapta\ allowance\ benefits\ \(field\)|lapta\ allowance\ benefit\ \(track\)|lapta\ allowance\ benefits\ \(track\)|lapta\ allowance\ benefit\ \(rink\)|lapta\ allowance\ benefits\ \(rink\)|lapta\ allowance\ benefit\ \(studio\)|lapta\ allowance\ benefits\ \(studio\)|lapta\ allowance\ benefit"|lapta\ allowance\ benefits"|lapta\ allowance\ benefit'|lapta\ allowance\ benefits'|lapta\ allowance\ benefit\]|lapta\ allowance\ benefits\]|lapta\ allowance\ benefit\}|lapta\ allowance\ benefits\}|lapta\ allowance\ benefit”|lapta\ allowance\ benefits”|lapta\ allowance\ benefit’|lapta\ allowance\ benefits’|lapta\ allowance\ benefit»|lapta\ allowance\ benefits»)[.!)]?$/.test(x));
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
