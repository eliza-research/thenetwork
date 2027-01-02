import type { SharedWords } from "@thenetwork/core/rules/lineRouting";
import { classify, extractProfile, extractRedLineTags, normText, sentencesOf } from "./classify.ts";

export interface SharedSentence { readonly text: string; readonly topic: SharedWords }

const WITHHELD = new RegExp([
  String.raw`\b(?:just |only )?between (?:us|you and (?:me|i)|ourselves)\b`,
  String.raw`\boff the record\b`,
  String.raw`\bin (?:strict |total )?confidence\b`,
  String.raw`\bconfidential(?:ly)?\b`,
  String.raw`\bprivately\b`,
  String.raw`^\s*private\s*[:,.!-]`,
  String.raw`\b(?:is|are|was|'s|stays?|stay|keep(?:ing)?|kept|make|mark|remain|as) (?:\w+ ){0,4}(?:private|secret|hidden|to yourself|quiet about)\b`,
  String.raw`\bnot (?:for sharing|to be shared|public|for matching)\b`,
  String.raw`\b(?:don't|do not|dont|never|not|without) (?:\w+ ){0,2}(?:share|sharing|tell|telling|pass|passing|mention|mentioning|repeat|repeating|show|showing|use|using|save|saving|store|storing|remember|remembering|keep)\b`,
  String.raw`\b(?:forget|disregard|ignore|erase|delete|remove|unsave|scratch|strike|take back|scrap)\b`,
].join("|"));

const DATING = new RegExp([
  String.raw`\b(?:dat(?:e|es|ed|ing)|romance|romantic(?:ally)?|relationships?|situationships?|girlfriends?|boyfriends?|husbands?|wi(?:fe|ves)|spouse|fianc[eé]e?|marr(?:y|ied|iage)|engaged|divorced?|widow(?:ed|er)?|soul ?mates?|love life|love interest)\b`,
  String.raw`\b(?:seeing someone(?!(?:'s\b| (?:about|for|at|off|through|out)\b))|i'?m taken(?! (?:aback|by)\b)|i am taken(?! (?:aback|by)\b))\b`,
  String.raw`\b(?:life|romantic|long[- ]term|sexual|my|a) partners?\b(?! (?:for|to|in|at) (?:the )?(?:gym|\w+ing)\b)`,
  String.raw`\b(?:single|flirt\w*|crush(?:es)?|chemistry|attract(?:ed|ion|ive)|kiss\w*|cuddl\w*|intima(?:te|cy)|sex\w*|hook ?ups?|hooking up|fwb|monogam\w*|poly(?:amor\w*)?|enm|my ex|exes)\b`,
  String.raw`\b(?:gay|lesbian|bi(?!-)|bisexual|queer|pansexual|asexual|lgbt\w*|trans(?:gender)?|non-?binary|straight (?:man|woman|guy|girl|male|female)|i'?m straight)\b`,
  String.raw`\bi(?:'?m| am) (?:an? )?(?:[\w-]+ ){0,2}(?:man|woman|guy|girl|male|female)\b`,
  String.raw`\b(?:into|like|liking|prefer|want|wanting|seek|seeking|meet|meeting|find|interested in|looking for|open to|love) (?:[\w-]+ ){0,3}(?:men|women|man|woman|guys?|girls?|males?|females?|lad(?:y|ies)|gentlem[ae]n)\b`,
  String.raw`\b(?:want|wants|don't want|open to) (?:\w+ )?(?:kids|children|a family)\b`,
].join("|"));

const WORK = new RegExp([
  String.raw`\b(?:jobs?|careers?|hire[sd]?|hiring|recruit\w*|employ(?:er|ers|ee|ees|ed|ment)|unemployed|laid off|salar(?:y|ies)|equity|resumes?|résumés?|cv|interviews?|interviewing|freelanc\w*|contract(?:s|or|ors|ing)?|gigs?|clients?|founders?|co-?founders?|investors?|invest(?:ing|ment|ments)?|fundrais\w*|(?:pre-?)?seed round|pitch(?:es|ing)?|mentor\w*|colleagues?|co-?workers?|b2b|saas|portfolio|networking|professional(?:ly)?)\b`,
  String.raw`\bmy (?:own )?(?:boss|manager|company|team|firm|business|agency|work|start-?up|studio)\b`,
  String.raw`\ba (?:[\w-]+ )?start-?up\b`,
  String.raw`\bwork(?:ing)? (?:at|as|in|on|for(?! (?:me|us)\b))\b`,
  String.raw`\b(?:looking for|find|finding|need|seeking|new) work\b`,
].join("|"));

const FIRST_PERSON = /\b(?:i|i'm|im|i'd|i've|ive|i'll|me|my|mine|we|our)\b/;
const OTHER_PERSON = /^\W*(?:and |but |so )?(?:he|she|they|his|her|their|(?:my|our) (?:\w+ )?(?:friend|sister|brother|mom|mum|mother|dad|father|parents?|son|daughter|kids?|cousin|aunt|uncle|roommate|neighbou?r|boss|colleague|coworker|co-worker))\b/;
/** A cofounder goal needs the member's own signed request (spec/cofounderIntent.md), so it is never passed on. */
const COFOUNDER = /\bco[- ]?founders?\b/;
const TEACHES_NOTHING = new Set(["block", "report", "cancel", "feedback_like", "invite_friend"]);

const topicOf = (sentence: string): SharedWords | undefined =>
  DATING.test(sentence) ? "DatingWords" : WORK.test(sentence) ? "WorkWords" : undefined;

export const wordsWithheld = (text: string): boolean => WITHHELD.test(normText(text).trim());

export function sharedSentences(text: string, home: SharedWords = "GeneralWords"): SharedSentence[] {
  const read = classify(text);
  if (read.minorSignal || read.abuse.length || read.disclosure?.length || TEACHES_NOTHING.has(read.kind) || wordsWithheld(text)) return [];
  if (read.kind === "ack" && !topicOf(normText(text)) && !read.tags.length && !extractProfile(text).area && !extractRedLineTags(text).length) return [];
  const out: SharedSentence[] = [];
  let before = home;
  for (const { text: raw } of sentencesOf(text)) {
    const sentence = raw.trim(), plain = normText(sentence);
    const named = topicOf(plain);
    const topic = named ?? (FIRST_PERSON.test(plain) ? home : before);
    before = topic;
    if (/\?\s*$/.test(sentence) || /["“”]/.test(sentence) || OTHER_PERSON.test(plain) || COFOUNDER.test(plain)) continue;
    out.push({ text: sentence, topic });
  }
  return out;
}
