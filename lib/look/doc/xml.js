/** linkedom 保留 XML 名称前缀，OOXML 和 EPUB 通过本地名称取元素。 */
export const localName=node=>{const name=node?.localName||node?.nodeName||'';return name.slice(name.lastIndexOf(':')+1)}
export const children=(node,name)=>Array.from(node?.children??[]).filter(child=>!name||localName(child)===name)
/** 按文档顺序逐个给出后代元素。大部件有几十万个元素，找到需要的就停。 */
function* descendants(node) {
  const stack=[node?.firstElementChild]
  while(stack.length) {
    const item=stack.pop()
    if(!item) continue
    yield item
    stack.push(item.nextElementSibling,item.firstElementChild)
  }
}
/** 全部同名后代元素。只要第一个时用 element。 */
export function elements(node,name) {
  const found=[]
  for(const item of descendants(node)) if(localName(item)===name) found.push(item)
  return found
}
export function element(node,name) {
  for(const item of descendants(node)) if(localName(item)===name) return item
}
export const attr=(node,name)=>Array.from(node?.attributes??[]).find(a=>a.name===name||localName(a)===name)?.value
export function relationships(xml) {
  return new Map(elements(xml,'Relationship').map(el=>[attr(el,'Id'),{target:attr(el,'Target'),type:attr(el,'Type'),external:attr(el,'TargetMode')==='External'}]))
}
