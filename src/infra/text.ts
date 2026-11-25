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

const headLabel = /^(?:(?:当前|仓库|工作区|的)\s*)*(?:(?:current|repository|git)\s+)*HEAD\s*(?:核对|核验|对比|比较|检查|comparison|check)?\s*:\s*/iu
const historyResult = /^(?:(?:与|跟|和|较|比|自|相比于?)?(?:上次|上轮|上一[轮次])(?:的)?(?:答复|报告|核验|检查|结果|记录|相比|以来|后)*\s*)?(?:仍然?|已经?|保持|完全|没有|并未|未发生|没有发生|无任何)*(?:一致|相同|不同|不一致|一样|无变化|没有变化|未变|不变|变化|变更|更新|前进)(?:了)?$|^(?:unchanged|no changes?|(?:the )?same|identical|different|changed)(?: (?:as|since|from|compared (?:to|with)) (?:the )?(?:last|previous|prior) (?:time|run|check|round|report|answer))?$/iu
const headValue = /^(?:(?:当前|目前|为|是|current(?:ly)?|at)\s*)*(?:[a-f\d]{7,64}|unavailable|unknown|不可用|未知)$/iu
const syncResult = /^(?:fetch 后|拉取后)\s*与\s*origin\/[\w./-]+\s*(?:亦为|为)?\s*\d+\/\d+\s*同步$/iu
const fileQuoteLead = /(?:第一行|原文|标题|first line|heading)\s*(?:为|是|is|reads)?\s*[:：]\s*$/iu
// Quoted commit subjects can contain commas, so remove their clearly labelled short-SHA annotation first.
function headLineParts(line: string): { labelled: boolean; parts: string[] } {
  const plain = line.normalize('NFKC').trim().replace(/^[-*+]\s+/u, '').replace(/[\x60*]/gu, '')
  const label = plain.match(headLabel)
  const body = plain.slice(label?.[0].length ?? 0).replace(/([a-f\d]{7,64})\s*\((?:短号|短哈希|short\b)\s*[a-f\d]{7,64}(?:\s*,\s*"[^"\n]*")?\)/giu, '$1')
  return { labelled: !!label, parts: body.split(/[,;。!?\n]|\.\s+|\.$/u).map(part => part.trim()).filter(Boolean) }
}
/** Structured Git evidence renders its own HEAD fields. Omit only metadata whose entire line we recognize. */
export function withoutWorkerHeadMetadata(text: string): string {
  let inHead = false, quotedNext = false
  return text.split(/\r?\n/u).filter(line => {
    if (!line.trim()) return true
    const quoted = quotedNext
    quotedNext = fileQuoteLead.test(line)
    if (quoted) { inHead = false; return true }
    const { labelled, parts } = headLineParts(line)
    // An ordinary finding such as "No changes" carries no Git meaning outside a HEAD or prior-check context.
    const headContext = labelled || inHead || parts.some(part => part.search(previousCheck) >= 0)
    const metadata = headContext && parts.length > 0 && parts.every(part => historyResult.test(part) || (labelled && (headValue.test(part) || syncResult.test(part))))
    if (inHead && !labelled && !metadata && parts.some(part => historyResult.test(part))) {
      throw new Error('Separate the HEAD comparison from the task findings. The host supplies the verified comparison.')
    }
    inHead = labelled || (inHead && metadata)
    return !metadata
  }).join('\n')
}
/** Identifies checkout history presented as a worker finding. File quotations, HTTP verbs and Git command arguments remain valid. */
export function hasHeadHistoryClaim(text: string): boolean {
  const prose = text.normalize('NFKC')
    .split(/\r?\n/u).map((line, i, lines) =>
      i > 0 && fileQuoteLead.test(lines[i - 1]!) && /^\s*(?:>\s+|#{1,6}\s+)/u.test(line) ? '' : line).join('\n')
    .replace(/(?:第一行|原文|标题|first line|heading)(?:\s*(?:是|为|is|reads|[:：]))*\s*[\x60"「“][^\x60"」”\n]*[\x60"」”]/giu, ' ')
    .replace(/\x60(?:git\s+\w+|#)[^\x60\n]*\x60/giu, ' ')
    .replace(/\b(?:HTTP[\s/]+HEAD|HEAD[\s-]+(?:request|method|handler|endpoint)s?)\b|HEAD\s*(?:请求|方法|接口)/giu, 'HTTP')
    .replace(/\b(?:git head|branch tip|(?:repository|worktree|checkout) (?:head|commit|revision))\b|(?:仓库|工作区|工作树|分支)(?:的)?(?:当前)?提交(?:号|哈希)?|检出(?:的)?(?:修订|提交)(?:号)?/giu, ' HEAD ')
  let previousHeadLabel = false
  for (const line of prose.split('\n')) {
    if (!line.trim()) continue
    const { labelled, parts } = headLineParts(line)
    if ((labelled || previousHeadLabel) && parts.some(part => historyResult.test(part))) return true
    previousHeadLabel = labelled
  }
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
