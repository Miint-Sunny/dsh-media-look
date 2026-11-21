/* 仅操作调用方提供的私有副本。独立的 cleanup 在转换超时或取消后仍可执行。 */
ObjC.import('Foundation')
function ownDocument(app,input) {
  const actual=path=>ObjC.unwrap($(String(path)).stringByResolvingSymlinksInPath)
  const own=actual(input)
  for(const doc of app.documents()) {
    let file
    try {file=doc.file()} catch {continue} // 未保存的文档没有路径。
    if(file && actual(file)===own) return doc
  }
}
// Cocoa Standard Suite 的 aevt/odoc；Apple event 发送模式决定接收方能否弹出文档密码框。
function openPrivate(app,name,input,seconds) {
  if(!app.running()) app.launch()
  const tag=value=>Array.from(value).reduce((n,c)=>n*256+c.charCodeAt(0),0)
  const desc=$.NSAppleEventDescriptor
  const event=desc.appleEventWithEventClassEventIDTargetDescriptorReturnIDTransactionID(tag('aevt'),tag('odoc'),desc.descriptorWithBundleIdentifier(name),-1,0)
  const files=desc.listDescriptor
  files.insertDescriptorAtIndex(desc.descriptorWithFileURL($.NSURL.fileURLWithPath(input)),1)
  event.setParamDescriptorForKeyword(files,tag('----'))
  const error=Ref()
  const reply=event.sendEventWithOptionsTimeoutError($.NSAppleEventSendWaitForReply|$.NSAppleEventSendNeverInteract,seconds,error)
  if(!reply || reply.isNil()) throw Error('iWork Apple event '+(error[0]?Number(error[0].code):'无法发送'))
  const problem=reply.paramDescriptorForKeyword(tag('errn'))
  if(problem && !problem.isNil() && problem.int32Value) throw Error('iWork Apple event '+problem.int32Value)
  const doc=ownDocument(app,input)
  if(!doc) throw Error('找不到本次打开的 iWork 私有副本')
  return doc
}
function run([mode,name,input,output,option,wantNotes,openSeconds]) {
  const app=Application(name)
  if(mode==='status') return JSON.stringify({running:app.running()})
  if(mode==='export') {
    const document=openPrivate(app,name,input,Number(openSeconds))
    if(document.passwordProtected()) return JSON.stringify({encrypted:true})
    const settings={to:Path(output),as:option}
    let notes=[]
    if(name==='com.apple.Keynote') {
      settings.withProperties={exportStyle:'IndividualSlides',skippedSlides:false,allStages:false}
      if(wantNotes==='notes') {
        notes=document.slides().filter(slide=>!slide.skipped())
          .map(slide=>({number:Number(slide.slideNumber()),text:String(slide.presenterNotes())}))
          .sort((a,b)=>a.number-b.number)
          .map((slide,index)=>({...slide,page:index+1}))
      }
    }
    app.export(document,settings)
    return JSON.stringify({notes})
  }
  if(mode==='cleanup' && app.running()) {
    const own=ownDocument(app,input)
    if(own) own.close({saving:'no'})
    if(option==='quit' && app.documents().length===0 && app.windows().length===0) app.quit()
  }
  return '{}'
}
