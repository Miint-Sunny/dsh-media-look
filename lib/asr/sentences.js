/** 按句末标点断句，供返回逐词时间的引擎使用。拿不准时不断开：两句连在一起只是长一些，断错会把一句话拆成两句。 */

/** 句末标点，后面可以跟引号和括号。标点前面连续的非空白字符用来识别省略号和缩写。 */
const ENDING = /(\S*)(\p{Sentence_Terminal})["'“”‘’«»‹›」』）》】〉〕｝)\]}]*\s*$/u
/** 只看结尾这么多个字符：足够识别缩写，长句也不会越处理越慢。 */
const TAIL_CHARS = 32
/** 只可能是后半边的引号和括号。’ 也可能是缩写里的撇号，后面接着字母或数字时不算。 */
const CLOSING = /^(?:[”」』）》】〉〕｝)\]}]|’(?![\p{L}\p{N}]))+/u

/** 单个字母，或用句点隔开的单个字母：J.、U.S.、e.g.、a.m.。 */
const INITIALS = /^[\p{Lu}\p{Ll}](?:\.[\p{Lu}\p{Ll}])*$/u
/** 一两位数字后面的句点多是序号：3. Oktober、2. Open the door。 */
const ORDINAL = /^\d{1,2}$/
/** 后面常接大写开头的词、本身不结束句子的缩写。区分大小写。 */
const ABBREVIATIONS = new Set(('Mr Mrs Ms Mx Dr Prof Rev Fr Sr Jr St Gen Col Maj Capt Cmdr Lt Sgt Cpl Adm Gov Sen Rep Pres Hon Messrs Ph.D B.Sc M.Sc ' +
  'Inc Ltd Co Corp Bros Dept Univ Assn Mt Ft Ave Blvd Rd vs cf al ca approx est Sra Srta Dra Ud Uds Mme Mlle Sig Dott Hr bzw vgl inkl evtl Str').split(' '))
/** 后面接数字时才是缩写：No. 5、Fig. 2、Dec. 25。 */
const NUMBERED = new Set('No Nos Nr Vol Fig Figs Eq Sec Ch Art pp Jan Feb Mar Apr Jun Jul Aug Sep Sept Oct Nov Dec'.split(' '))

/** 下一个词开头属于上一句的后引号和后括号。
 * @param {string} word 下一个词。
 * @returns {string} 这些符号，没有时为空字符串。
 */
export function closingMarks(word) { return CLOSING.exec(word)?.[0] ?? '' }

/** 已经合并的文字是否说完了一句，下一个词应当另起一句。
 * 省略号不算句末。英文的句点、问号和叹号后面接小写字母时，句子还没有结束；句点还要排除缩写、序号和拆开的小数。
 * @param {string} text 已经合并的文字。
 * @param {string} next 下一个词。
 * @returns {boolean} true 表示另起一句。
 */
export function endsSentence(text, next) {
  const match = ENDING.exec(text.slice(-TAIL_CHARS))
  if (!match) return false
  const [, before, mark] = match
  if (/[.。．]/.test(mark) && /[.。．…]$/.test(before)) return false
  if (!/[.!?]/.test(mark)) return true
  if (/^[^\p{L}\p{N}]*\p{Ll}/u.test(next)) return false
  if (mark !== '.') return true
  const word = /[\p{Lu}\p{Ll}\p{N}.]*$/u.exec(before)[0]
  if (/^\d/.test(next) && (/\d$/.test(word) || NUMBERED.has(word))) return false
  return !INITIALS.test(word) && !ORDINAL.test(word) && !ABBREVIATIONS.has(word)
}
