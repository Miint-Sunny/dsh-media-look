/** 列出 JavaScript 源码里的字符串字面量和模板字符串的文字部分（跳过注释和正则字面量），供用词检查使用。 */

const REGEX_ALLOWED_AFTER = /[(,=:[!&|?{};+\-*%<>~^]$|^(return|typeof|case|in|of|new|delete|void|throw|else|do)$/

/**
 * @param {string} src JavaScript 源码。
 * @returns {{text:string,line:number}[]} 每个字面量的文字（模板里的 `${…}` 换成占位）和起始行号。
 */
export function stringLiterals(src) {
  const out = []
  let i = 0, line = 1, last = ''
  while (i < src.length) {
    const c = src[i], n = src[i + 1]
    if (c === '\n') { line++; i++; continue }
    if (c === '/' && n === '/') { while (i < src.length && src[i] !== '\n') i++; continue }
    if (c === '/' && n === '*') {
      i += 2
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) { if (src[i] === '\n') line++; i++ }
      i += 2; continue
    }
    if (c === '\'' || c === '"') {
      const at = line; let text = ''; i++
      while (i < src.length && src[i] !== c) {
        if (src[i] === '\\') { text += src[i + 1]; i += 2; continue }
        if (src[i] === '\n') line++
        text += src[i++]
      }
      i++; out.push({ text, line: at }); last = 'string'; continue
    }
    if (c === '`') {
      const at = line; let text = '', depth = 0; i++
      while (i < src.length && !(depth === 0 && src[i] === '`')) {
        if (src[i] === '\\') { text += src[i + 1]; i += 2; continue }
        if (depth === 0 && src[i] === '$' && src[i + 1] === '{') { depth = 1; text += '${…}'; i += 2; continue }
        if (depth > 0) { if (src[i] === '{') depth++; else if (src[i] === '}') depth--; i++; continue }
        if (src[i] === '\n') line++
        text += src[i++]
      }
      i++; out.push({ text, line: at }); last = 'string'; continue
    }
    if (c === '/' && REGEX_ALLOWED_AFTER.test(last)) {
      let cls = false; i++
      while (i < src.length && src[i] !== '\n') {
        if (src[i] === '\\') { i += 2; continue }
        if (src[i] === '[') cls = true
        else if (src[i] === ']') cls = false
        else if (src[i] === '/' && !cls) break
        i++
      }
      i++
      while (/[a-z]/i.test(src[i] ?? '')) i++
      last = 'regex'; continue
    }
    if (/\s/.test(c)) { i++; continue }
    if (/[\w$]/.test(c)) { let word = ''; while (/[\w$]/.test(src[i] ?? '')) word += src[i++]; last = word; continue }
    last = c; i++
  }
  return out
}
