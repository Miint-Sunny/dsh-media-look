/** 解析测试合成数据生成的下一步调用，按工具和参数验证，不依赖引号风格。 */
import {runInNewContext} from 'node:vm'

export function nextCall(text) {
  const match=/\blook(?:_zoom|_find|_fetch)?\(/.exec(text)
  if (!match) return undefined
  let name
  const context=Object.fromEntries(['look','look_zoom','look_find','look_fetch'].map(tool=>[tool,()=>{name=tool}]))
  runInNewContext(text.slice(match.index,text.lastIndexOf(')')+1),context,{timeout:20000})
  return {name,...Object.fromEntries(Object.entries(context).filter(([,value])=>typeof value!=='function'))}
}
