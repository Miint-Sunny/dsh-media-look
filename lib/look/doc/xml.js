/** linkedom 保留 XML 名称前缀，OOXML 和 EPUB 通过本地名称取元素。 */
export const localName=node=>(node?.localName||node?.nodeName||'').split(':').at(-1)
export const children=(node,name)=>Array.from(node?.children??[]).filter(child=>!name||localName(child)===name)
export const elements=(node,name)=>Array.from(node?.querySelectorAll('*')??[]).filter(child=>localName(child)===name)
export const attr=(node,name)=>Array.from(node?.attributes??[]).find(a=>a.name===name||localName(a)===name)?.value
export function relationships(xml) {
  return new Map(elements(xml,'Relationship').map(el=>[attr(el,'Id'),{target:attr(el,'Target'),type:attr(el,'Type'),external:attr(el,'TargetMode')==='External'}]))
}
