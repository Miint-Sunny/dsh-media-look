/* 屏幕状态的命令行入口，stdout 只写一个 JSON：显示器清单、屏幕上可见的窗口、系统的屏幕录制授权（screenCapture）和本进程号（self）。
 * screenCapture 来自 CGPreflightScreenCaptureAccess，只查询、不弹授权框；绑定或调用失败时为 null。有没有权限由 screen.js 判断。 */
ObjC.import('CoreGraphics')
ObjC.import('AppKit')

// kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements
const ON_SCREEN = 1 | 16

function screenCapture() {
  try {
    // JXA 的 CoreGraphics 桥接没有收录这个函数，要显式绑定。
    ObjC.bindFunction('CGPreflightScreenCaptureAccess', ['bool', []])
    return Boolean($.CGPreflightScreenCaptureAccess())
  } catch {
    // 系统没有这个函数时不下结论，交给 screen.js 按窗口标题判断。
    return null
  }
}

function run(args) {
  if (args[0] !== 'state') throw Error('未知屏幕命令')
  const own = Number($.NSProcessInfo.processInfo.processIdentifier)
  const main = Number($.CGMainDisplayID())
  const displays = []
  const screens = $.NSScreen.screens
  const count = Number(screens.count)
  // 主屏排在第一位，和 screencapture -D 的编号一致（1 为主屏）。
  for (let pass = 0; pass < 2; pass++) {
    for (let i = 0; i < count; i++) {
      const info = ObjC.deepUnwrap(screens.objectAtIndex(i).deviceDescription)
      const id = Number(info['NSScreenNumber'])
      if ((pass === 0) !== (id === main)) continue
      displays.push({ id, main: id === main })
    }
  }
  const windows = []
  const list = ObjC.castRefToObject($.CGWindowListCopyWindowInfo(ON_SCREEN, 0))
  for (let i = 0; i < Number(list.count); i++) {
    const item = ObjC.deepUnwrap(list.objectAtIndex(i))
    const layer = Number(item.kCGWindowLayer)
    // 只报正常层级的窗口；Dock、菜单栏这类系统层级不列。
    if (layer !== 0) continue
    const pid = Number(item.kCGWindowOwnerPID)
    const name = typeof item.kCGWindowName === 'string' ? item.kCGWindowName : undefined
    const bounds = item.kCGWindowBounds ?? {}
    windows.push({
      id: Number(item.kCGWindowNumber), pid,
      app: item.kCGWindowOwnerName ?? '', name,
      width: Math.round(Number(bounds.Width)), height: Math.round(Number(bounds.Height)),
    })
  }
  return JSON.stringify({ screenCapture: screenCapture(), self: own, displays, windows })
}
