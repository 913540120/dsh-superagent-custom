/** Word counting and string formatting utilities for IM message limits and templates. */
const words = new Intl.Segmenter('zh', { granularity: 'word' })
export const IM_WORDS = 100
export const NOTE_WORDS = 30
/** Counts word-like segments across Chinese, English, and mixed text, ignoring punctuation. */
export function wordCount(text: string): number {
  let count = 0
  for (const segment of words.segment(text)) if (segment.isWordLike) count++
  return count
}
/** Validates that an outgoing IM Markdown message does not exceed `IM_WORDS` (link labels and URLs both count toward the limit). */
export function checkedImText(text: string): string {
  const count = wordCount(text)
  if (count > IM_WORDS) throw new Error(`IM message has ${count} words; maximum is ${IM_WORDS}. Rewrite as a short high-level update. Do not split it into multiple messages.`)
  return text
}
export const fill = (template: string, values: Record<string, string>): string => template.replace(/\{(\w+)\}/g, (_, name: string) => values[name] ?? '')
/** Case-insensitive comparison for GitHub logins and repository names. */
export const sameName = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase()
export const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

// Keep model-authored revision comparisons out of both explicit and implicit worker reports. The host
// appends its comparison after checking the report. A mention of HEAD alone is a valid technical detail.
const previousCheck = /(?:自从?|与|和|比|较|相比|相较|从)?(?:上次|上轮|上一[次轮]|先前|此前)(?:的|答复|报告|检查|记录|实际|核验|验证|结果|时|之后|以来|相比|后)*|\b(?:since|compared (?:to|with)|relative to|from) (?:the )?(?:last|previous|prior|earlier) (?:verified )?(?:check|run|report|answer|observation)\b/giu
const predicatePrefix = /^(?:[\s:：*'"’()-]|(?:(?:的)?(?:指针|提交号|哈希值?)|的确|目前|现在|已经?|仍然?|没有|并未|未曾|尚未|并没有)|(?:has|had|did|is|are|was|were|not|no longer|already|now|still|also|the|been)\b)*/iu
const movement = /^(?:前进|推进|倒退|后退|回退|快进|领先|落后|向前|向后|更新|变[动化更为成了]|改变|发生了?变化|没变|未变|不变|一致|相同|不同|一样|不一样|保持|停留|仍为|从\s*[\da-f]{7,64}\s*(?:变为|变成|(?:更新|切换|回退)?到)|(?:advanced?|moved?|moves|moving|changed?|changes|changing|shifted|updated|unchanged|different|differs?|same|identical|equal|remain(?:ed|s)?|stay(?:ed|s)?|ahead|behind|newer|older|points? to (?:a |the )?(?:newer|later|different|same|previous) commit|rewound|rolled back|fast.forward(?:ed)?|went from)\b)/iu
/** Identifies checkout history presented as a worker finding. File quotations, HTTP verbs and Git command arguments remain valid. */
export function hasHeadHistoryClaim(text: string): boolean {
  const prose = text.normalize('NFKC')
    .replace(/(?:第一行|原文|标题|first line|heading)(?:\s*(?:是|为|is|reads|[:：]))*\s*[\x60"「“][^\x60"」”\n]*[\x60"」”]/giu, ' ')
    .replace(/\x60(?:git\s+\w+|#)[^\x60\n]*\x60/giu, ' ')
    .replace(/\b(?:HTTP[\s/]+HEAD|HEAD[\s-]+(?:request|method|handler|endpoint)s?)\b|HEAD\s*(?:请求|方法|接口)/giu, 'HTTP')
    .replace(/\b(?:git head|branch tip|(?:repository|worktree|checkout) (?:head|commit|revision))\b|(?:仓库|工作区|工作树|分支)(?:的)?(?:当前)?提交(?:号|哈希)?|检出(?:的)?(?:修订|提交)(?:号)?/giu, ' HEAD ')
  for (const clause of prose.split(/[。！？!?；;,，\n]|\.\s+/u)) {
    if (/\bHEAD\s+comparison\s*:/iu.test(clause)) return true
    for (const subject of clause.matchAll(/(?<![\w./])HEAD\b(?![~^/])/gu)) {
      const before = clause.slice(0, subject.index), after = clause.slice(subject.index! + subject[0].length).replace(/\x60/g, '')
      const predicate = after.replace(previousCheck, ' ').replace(/n['’]t\b/giu, ' not').replace(predicatePrefix, '')
      if (movement.test(predicate)) return true
      if (/(?:\b(?:previous|prior|old|earlier)|(?:上次|上轮|上一次|上一轮)(?:的|核验的|记录的)?)\s*$/iu.test(before)
        && /^\s*(?:(?:was|is|at)\b|是|为|:)?\s*[a-f0-9]{7,64}\b/iu.test(after)) return true
      if (/\b[a-f0-9]{7,64}\s*(?:->|→|=>|\.\.)\s*[a-f0-9]{7,64}\b/iu.test(after)) return true
    }
  }
  return false
}
