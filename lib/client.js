/** dsh-media-look 的浏览器端：look、look_zoom、look_find、look_fetch 的工具卡片，以及插件页里的配置页。
 * 这是一段普通脚本，由 DSH 的模块加载器拼进页面，不能有 import/export。卡片只读工具结果里的 meta.look 和正文，
 * 不解析给模型看的文字；配置页经宿主的 /api/media-look.* 接口读写 ~/.media-look/config.json 和密钥文件。
 */
window.__ModuleLoader__.load({
  id: 'dsh-media-look',
  factory: require => {
    const React = require('react')
    const ui = require('@deepseek-ai/dsh-client-ui-primitives')
    const { createElement: h, Fragment, useCallback, useEffect, useState } = React

    const NS = 'dshMediaLook'
    const PACKAGE = 'dsh-media-look'
    const TAB_KEY = 'dsh-media-look:tab'
    const TOOLS = ['look', 'look_zoom', 'look_find', 'look_fetch']
    const STOPPED = new Set(['interrupted', 'ABORTED', 'ABORTED_BEFORE_DISPATCH'])

    const zh = {
      'locale.tag': 'zh-CN', 'look.title': '查看媒体', 'look_zoom.title': '查看细节', 'look_find.title': '查找', 'look_fetch.title': '保存',
      'row.preparing': '正在准备调用', 'row.running': '运行中', 'row.stopped': '已停止', 'row.failed': '失败',
      'row.background': '后台运行中', 'row.openFile': '在右侧栏打开 {name}', 'row.openLink': '在浏览器中打开 {name}',
      'summary.hits': '找到 {count} 处：{anchors}', 'summary.hitCount': '找到 {count} 处', 'summary.noHits': '无匹配结果', 'summary.images': '{count} 张图',
      'summary.saved': '已保存 {what}', 'summary.fetchFailed': '读取失败：所有可用的读取方式都失败',
      'role.markdown': 'Markdown', 'role.screenshot': '截图', 'role.download': '文件', 'role.video': '视频', 'role.audio': '音频',
      'type.图片': '图片', 'type.视频': '视频', 'type.音频': '音频', 'type.网页': '网页', 'type.幻灯片': '幻灯片', 'type.表格': '表格', 'type.电子书': '电子书', 'type.文本': '文本', 'type.字幕': '字幕',
      'fact.sound': '有声音', 'fact.silent': '没有声音', 'fact.scanned': '扫描版，没有文字层', 'fact.pages': '{n} 页', 'fact.sheets': '{n} 张表', 'fact.chapters': '{n} 章', 'fact.items': '{n} 项', 'fact.entries': '{n} 个条目', 'fact.chars': '约 {n} 字',
      'type.网络图片': '图片', 'type.网页已保存': '网页', 'type.在线视频': '视频', 'type.读取计划': '读取计划', 'type.屏幕': '屏幕', 'type.窗口': '窗口', 'type.窗口列表': '窗口列表', 'type.文件夹': '文件夹', 'type.压缩包': '压缩包',
      'section.images': '图片', 'section.read': '读取方式', 'section.readOrder': '读取方式（依次尝试，前一种失败才使用下一种）',
      'section.toc': '目录', 'section.figures': '文中图片', 'section.hits': '匹配结果', 'section.files': '已保存的文件',
      'section.text': '正文', 'section.unread': '未读取的内容', 'section.next': '下一步（可直接复制调用）',
      'section.reason': '原因', 'section.actions': '建议操作', 'section.raw': '模型收到的原始结果', 'section.notes': '说明',
      'head.fetchedAt': '读取于 {time}', 'head.archive': 'Internet Archive 快照（{time}），不是现在的页面；历史图片未读取',
      'step.ok': '已获取正文', 'step.skipped': '已跳过：{reason}', 'step.notQueried': '未查询：{reason}',
      'rung.direct': '直接请求', 'rung.cookie': '使用 Cookie 副本', 'rung.chrome': '无头 Chrome', 'rung.chrome-cookie': '无头 Chrome 加 Cookie 副本',
      'rung.ego': 'Ego 浏览器', 'rung.archive': '网页存档', 'rung.weibo': '微博移动页加 Cookie 副本', 'rung.xiaohongshu': '小红书笔记页加 Cookie 副本',
      'reason.social_disabled': '未开启微博、小红书读取', 'reason.social_site_disabled': '未选择该网站', 'reason.social_no_cookie': '未配置该网站的 Cookie 副本',
      'reason.social_cookie_reserved': '该网站的 Cookie 副本只用于读取单条内容', 'reason.social_cookie_expired': 'Cookie 副本已过期，未发送请求',
      'reason.social_login': '需要登录，Cookie 副本的登录状态无效', 'reason.social_challenge': '出现验证页或风控页，已停止，不绕过', 'reason.social_deleted': '内容已删除或无权查看',
      'reason.social_extract_failed': '未找到请求的这条内容', 'reason.social_short_link': '短链接未指向小红书笔记', 'reason.social_record_unreadable': '无法读取此前记录的停止原因，未发送请求', 'reason.social_redirect': '跳转到网站以外的地址，已停止',
      'reason.no_cookie': '未配置该网站的 Cookie 副本', 'reason.ego_disabled': '该网站未获准使用 Ego', 'reason.ego_unavailable': '不可用：无法对网页做地址校验',
      'reason.login': '需要登录', 'reason.challenge': '返回验证页，未获取正文', 'reason.too_short': '正文过短，可能只有网页框架',
      'reason.request_failed': '请求未完成', 'reason.too_many_redirects': '网页跳转次数超过 web.maxRedirects', 'reason.unsupported_compression': '网页使用了不支持的压缩格式', 'reason.cookie_header_invalid': 'Cookie 副本含有不安全字符', 'reason.cookie_unreadable': 'Cookie 副本无法读取', 'reason.paywall': '存在付费墙，不绕过',
      'reason.browser_missing': '未找到浏览器', 'reason.browser_failed': '浏览器未能启动', 'reason.browser_error': '浏览器未能完成读取',
      'reason.paywall_skip': '已识别付费墙，不再尝试', 'reason.timeout': '请求超时', 'reason.network_error': '网络请求失败',
      'reason.extract_failed': '正文提取失败', 'reason.http': 'HTTP {status}', 'reason.unknown': '读取失败',
      'reason.archive_disabled': '网页存档未开启', 'reason.archive_offline': '已开启“仅本地处理”', 'reason.archive_ineligible_url': '只查询公开的 HTTPS 网址',
      'reason.archive_sensitive_url': '网址含敏感参数，不发送', 'reason.archive_cookie_site': '已配置 Cookie 的网站不发送', 'reason.archive_ego_site': '指定使用 Ego 的网站不发送',
      'reason.archive_access_restricted': '网站拒绝访问时不使用存档', 'reason.archive_unsupported_failure': '此类失败不查询存档',
      'reason.archive_already_read': '已获取正文', 'reason.archive_no_failure': '前面的读取方式均未执行', 'reason.archive_no_snapshot': '没有可读取的快照',
      'reason.archive_daily_limit': '已达到每日查询上限', 'reason.archive_rate_limited': 'Internet Archive 正在限流', 'reason.archive_quota_invalid': '存档计数无效',
      'reason.archive_quota_unavailable': '存档计数无法读写', 'reason.archive_invalid_response': '存档响应未通过校验', 'reason.archive_timeout': '存档查询超时',
      'reason.archive_network_error': '存档网络请求失败', 'reason.archive_redirect_blocked': '网页存档跳转到了允许范围以外的地址', 'reason.archive_http': 'Internet Archive 返回 HTTP {status}',
      'stage.transcribe': '转写 {done}/{total} 段', 'stage.frames': '抽取关键帧', 'stage.grids': '拼接宫格 {done}/{total}', 'stage.download': '下载中',
      'stage.ocr': '文字识别 {done}/{total} 页', 'stage.ocrPage': '文字识别第 {page} 页',
      'pending.note': '超过等待时间仍未完成，任务在后台继续。再次调用以获取结果。',
      'stopped.note': '调用已停止',
      'unread.chars': '还有 {chars} 字未读取', 'unread.from': '还有 {chars} 字未读取，从 {anchor} 开始', 'unread.partial': '本次只返回了部分内容，可以按“下一步”继续查看。',
      'unread.noText': '{n} 页没有文字层，尚未识别', 'unread.pages': '第 {from} 页及之后未读取，共 {total} 页', 'unread.time': '还有 {rest} 未转写，共 {total}',
      'read.transcript': '转写', 'read.frames': '抽帧', 'read.source': '读取', 'read.ocr': '文字识别', 'read.layout': '版面解析',
      'read.local': '{name}（本机）', 'read.cloud': '{name}（云端）', 'read.join': '、', 'read.sep': ' · ',
      'read.segments': '{n} 段', 'read.uploaded': '上传 {minutes} 分钟', 'read.failed': '{n} 段转写失败', 'read.paused': '未转写，原因见“说明”', 'read.noTranscript': '没有转写结果',
      'read.frameCount': '{n} 帧', 'read.gridCount': '{n} 张宫格', 'read.textOnly': '本次只返回文字，未提供画面',
      'read.pages': '{n} 页', 'read.reused': '复用 {n} 页', 'read.auto': '本次不提供图片，已自动解析',
      'via.pdfkit': 'PDF 文字层', 'via.pdfjs': 'PDF 文字层（PDF.js）', 'via.keynote': 'Keynote 导出 PDF 和讲者备注', 'via.numbers': 'Numbers 导出工作表', 'via.libreoffice': 'LibreOffice 转换后读取 XML',
      'via.slides': '演示文稿 XML 和备注', 'via.delimited': '分隔文本（{encoding}）', 'via.workbook': '工作簿 XML 和公式缓存', 'via.epub': 'EPUB 阅读顺序',
      'via.decode': '按 {encoding} 解码', 'via.subtitle': '字幕时间轴（{encoding}）', 'via.word': 'Word XML', 'via.textutil': 'textutil 转换', 'via.image': '图片', 'via.screen': '屏幕截图', 'via.window': '窗口截图', 'via.windows': '系统窗口列表', 'via.folder': '文件夹目录', 'via.archive': 'ZIP 条目',
      'engine.onnxruntime': 'PaddleOCR', 'engine.paddle': 'PaddleOCR', 'engine.PaddleOCR-VL': 'PaddleOCR-VL-1.8', 'engine.LightOnOCR': 'LightOnOCR-3', 'engine.moss': 'MOSS', 'engine.parakeet': 'Parakeet',
      'engine.mimo': 'MiMo', 'engine.openai': 'OpenAI', 'engine.gemini': 'Gemini', 'engine.moss-pro': 'MOSS Pro',
      'file.cached': '保存在缓存中，到期自动清理', 'file.kept': '已保存到指定位置，不会自动清理', 'file.open': '打开',
      'next.copy': '复制', 'next.copied': '已复制',
      'next.subagent': '识别结果仍不准确时，模型可以启动一个支持图片输入的子智能体，用上面最后一个调用重新查看，并按页面难度选择模型：高难度使用能力高于会话模型的模型，中等难度使用能力相当的模型，低难度使用能力较低、成本更低的模型。为子智能体指定模型前，先在“插件 → 子智能体”中开启“允许 Agent 为子智能体选择模型”，并按这三档授权支持图片输入的模型。',
      'footer.elapsed': '耗时 {time}', 'footer.cost': '费用约 ¥{yuan}', 'footer.cacheMinutes': '网页缓存 {minutes} 分钟', 'footer.cacheHit': '来自网页缓存（保留 {minutes} 分钟）',
      'footer.raw': '查看原始结果', 'footer.rawHide': '收起原始结果',
      'time.ms': '{n} 毫秒', 'time.seconds': '{n} 秒', 'time.minutes': '{m} 分 {s} 秒', 'time.wholeMinutes': '{n} 分钟',
      'image.open': '查看大图：{label}', 'image.dialog': '图片', 'image.close': '关闭',
      'code.no_power_no_network': '已暂停：电池供电且离线',
      'action.fetch_failed': '在浏览器中将此页另存为 PDF 或截图，再拖入对话\n需要登录的网站：在 config.json 的 web.cookies 中登记该网站的 Cookie 副本',
      'action.fetch_failed_browser_missing': '安装 Chrome 或 Edge，或在 config.json 的 web.chrome.path 中填写浏览器可执行文件的绝对路径\n在浏览器中将此页另存为 PDF 或截图，再拖入对话',
      'action.fetch_failed_browser_failed': '确认此浏览器可正常打开，或在 config.json 的 web.chrome.path 中改填其他 Chrome 或 Edge 的绝对路径\n在浏览器中将此页另存为 PDF 或截图，再拖入对话',
      'action.blocked_url': '这是安全限制，不是网络问题，重试结果相同。',
      'action.needs_permission': '在“系统设置 → 隐私与安全性 → 自动化”中，允许 DeepSeek Harness 控制对应的应用\n或在原应用中导出为 PDF 后重新查看',
      'action.needs_permission_screen': '在“系统设置 → 隐私与安全性 → 屏幕与系统录音”中，为运行 media look 的应用开启权限\nDSH 入口为 DeepSeek Harness；MCP 入口为启动 MCP 客户端的应用，例如终端\n开启后重新打开该应用并重试',
      'action.no_power_no_network': '接通电源或连接网络后重试',
      'explain.no_power_no_network': '电池供电且离线时不进行转写和文字识别：云端不可用，本机处理耗电较多。已有的页面图和文字仍可查看。',
      'action.offline': '连接网络后重试',
      'action.outside_roots': '将文件放入会话的工作区，或在 config.json 的 allowedRoots 中加入文件所在的文件夹',
      'action.too_large': '改用较小的文件，或在 config.json 中调大对应的上限',
      'action.encrypted': '先解除文件的密码保护，再重新查看',
      'action.cookie_unreadable': '检查 config.json 中 web.cookies 登记的文件路径',
      'plugin.summary': '为模型读取图片、视频、音频、网页、文档、文件夹和 ZIP 压缩包；macOS 上还能截取屏幕和窗口',
      'tab.route': '本地和云端', 'tab.budget': '额度', 'tab.web': '网页', 'tab.label': '配置分类',
      'form.unavailable': '该插件当前未加载，暂时无法配置。', 'form.readOnly': '修复配置文件或恢复上一版后才能修改本页。', 'form.save': '保存', 'form.saving': '正在保存…',
      'form.saveFailed': '无法保存：{message}', 'form.fieldErrors': '{count} 处需要修改',
      'page.loading': '正在读取配置…', 'page.loadFailed': '无法读取配置：{message}', 'page.retry': '重试',
      'page.status': '当前状态：{power} · {network}', 'page.power.ac': '电源供电', 'page.power.battery': '电池供电', 'page.online': '在线', 'page.offline': '离线', 'page.localOnly': '仅本地处理',
      'page.file': '配置文件：{file}（DSH 和 MCP 两个入口共用）',
      'page.invalid': '配置文件无效。请修复文件或恢复上一版。启动时未能读取配置的工具会在下次调用时重试，已加载配置的工具仍使用原设置。', 'page.openFile': '使用默认应用打开', 'page.restore': '恢复上一版',
      'page.dotted': '请将这些配置项写成嵌套对象（{fields}）。示例为 {example}。',
      'page.json': '配置文件不是有效的 JSON。', 'page.object': '配置文件的顶层必须是 JSON 对象。', 'page.spelling': '请检查配置项的拼写（{fields}）。',
      'page.reloadConfig': '刷新', 'page.fieldSeparator': '、',
      'page.ignored': '已忽略当前版本无法识别的配置项（{fields}）。请检查拼写，并确认 DSH 插件和 MCP 入口都已更新。',
      'page.manualConfig': '上一版包含旧版不支持的配置项。请先更新 DSH 插件和 MCP 入口，再手动恢复配置文件。',
      'page.restoreConflict': '配置文件或上一版已更改，未恢复。请刷新本页。',
      'page.conflict': '配置文件已在其他位置修改，本页的修改尚未保存。保存时只写入本页改过的字段，其他字段保留文件里的新值。', 'page.reload': '重新载入（放弃本页修改）', 'page.overwrite': '保存本页的修改',
      'page.snapshotWarning': '配置未能刷新，请重新打开配置页。', 'page.statusWarning': '运行状态未能刷新。请重新打开配置页。', 'page.saved': '已保存', 'page.restored': '已恢复上一版', 'page.applied.now': 'DSH 正在按新配置重新加载 media look。', 'page.applied.after_jobs': '正在运行的调用结束后，DSH 按新配置重新加载 media look。',
      'page.applied.mcp': 'MCP 入口在下次启动时读取新配置。若启动时配置无效，下次调用时会重试。', 'page.applied.keys': '新密钥在下次调用时生效。',
      'page.offlineOn': '已开启“仅本地处理”：云端设置保留原值，但暂不生效。',
      'route.asr': '语音转写', 'route.ocr': '文字识别（OCR）', 'route.ocrIntro': '模型可直接查看页面图和已有文字。查找扫描件中的文字、解析公式、表格或插图时可使用识别功能。模型不支持图片输入时，查看图片、无可用文字层的单页或可能含公式的单页会自动进行版面解析。', 'route.ocrAutoOnly': '文字识别或版面解析选“自动”时使用以下两项。',
      'route.asrPlugged': '电源供电且在线时：本机过慢或不可用时改用云端', 'route.asrPluggedHint': '关闭后，运行位置选“自动”时不再自动改用云端；调用明确指定云端引擎时仍可上传。',
      'route.asrBattery': '电池供电且在线时：云端优先，本机备用', 'route.asrBatteryHint': '关闭后，运行位置选“自动”的语音转写只用本机，耗电较多。调用明确指定云端引擎时仍可上传。',
      'route.ocrPlugged': '电源供电且在线时：本机过慢或不可用时改用云端', 'route.ocrPluggedHint': '关闭后，运行位置选“自动”时不再自动改用云端；明确请求云端版面解析时仍可上传。',
      'route.ocrBattery': '电池供电且在线时：云端优先，本机备用', 'route.ocrBatteryHint': '关闭后，运行位置选“自动”的文字识别只用本机，版面解析优先使用本机，耗电较多。明确请求云端版面解析时仍可上传。',
      'route.asrProvider': '云端提供方', 'route.ocrProvider': '云端提供方', 'route.keySet': '已配置', 'route.keyUnset': '未配置',
      'cloud.model': '云端模型', 'cloud.keyLabel': 'MOSS Pro 的 API 密钥', 'cloud.recommended': '推荐', 'cloud.modelPageModels': 'DSH“模型”页中支持图片输入的模型', 'cloud.pricedModels': 'media look 记有单价的模型', 'cloud.baseURL': 'API 地址',
      'cloud.provider.mimo': 'Xiaomi（MiMo）', 'cloud.provider.openai': 'OpenAI', 'cloud.provider.gemini': 'Google（Gemini）', 'cloud.provider.moss-pro': 'MOSS Pro',
      'cloud.state.configured': '已配置', 'cloud.state.unset': '未配置', 'cloud.state.not_added': '模型页未添加', 'cloud.state.unavailable': '无法读取',
      'cloud.uses': '使用 DSH“模型”页中 {provider} 的 API 密钥和 API 地址：已配置。', 'cloud.unset': 'DSH“模型”页中 {provider} 未填写 API 密钥。',
      'cloud.notAdded': 'DSH“模型”页未添加 {provider}。', 'cloud.unavailable': '无法读取 DSH“模型”页中 {provider} 的配置。', 'cloud.keyUnavailable': '无法读取 {provider} 的 API 密钥。',
      'cloud.error': '无法读取 DSH“模型”页的提供方（{message}）。', 'cloud.mossUnset': '未填写 API 密钥。',
      'cloud.endpointMismatch': 'DSH“模型”页中 MiMo 使用的是 Token Plan 密钥，但 API 地址不是 Token Plan 的地址。请将 API 地址改为密钥所属集群的地址，例如 https://token-plan-cn.xiaomimimo.com/v1。',
      'cloud.effect.asr': '云端转写不可用，其他引擎仍可使用。', 'cloud.effect.asrCloudOnly': '云端转写不可用。', 'cloud.effect.ocr': '云端文字识别不可用，其他引擎仍可使用。', 'cloud.effect.ocrCloudOnly': '云端文字识别不可用。',
      'cloud.perHour': '每小时约 ¥{price}。', 'cloud.perPage': '每页约 ¥{price}；版面解析也使用此模型。', 'cloud.perPageShort': '每页约 ¥{price}', 'cloud.noPrice': '无单价', 'cloud.retires': '预计 {date} 停用',
      'cloud.mossHint': 'MOSS Pro 不在 DSH“模型”页的目录里，API 密钥保存在 DSH 的凭据库（凭据名 {name}）。本页不显示密钥内容，留空表示保持当前密钥。',
      'cloud.fallback': 'DSH“模型”页中可用于文字识别的模型列表未包含 {model}，已改用推荐的 {recommended}。',
      'cloud.fileUses': '使用密钥文件中的 {name}：已配置。', 'cloud.fileUnset': '密钥文件中没有 {name}：', 'cloud.fileFix': '在下方“密钥文件”一组填写。',
      'cloud.fileUnreadable': '密钥文件 {file} 无法读取（{code}）：',
      'cloud.fileEndpointMismatch': '密钥文件中的 {name} 是 Token Plan 密钥，但 API 地址不是 Token Plan 的地址。请在 config.json 中将 asr.mimo.baseURL 改为密钥所属集群的地址，例如 https://token-plan-cn.xiaomimimo.com/v1。',
      'route.keys': 'API 密钥', 'route.keySource': '密钥来源', 'route.keySource.models': 'DSH“模型”页', 'route.keySource.file': '密钥文件',
      'upload.title': '上传许可', 'upload.recipient': '接收方', 'upload.ask': '首次上传时询问', 'upload.allow': '允许', 'upload.local': '只用本机',
      'upload.hint': '选择“允许”后，音频和页面图可发往 {origin} 并计费，费用受每日上限限制。',
      'upload.error': '无法读取上传许可，请检查数据目录后重新载入。',
      'route.keySourceHint.models': '使用 DSH“模型”页中各提供方的 API 密钥和 API 地址。Claude Code、Codex 中的 media look 使用下方的密钥文件。',
      'route.keySourceHint.file': '使用下方密钥文件中的 API 密钥和 media look 配置中的 API 地址，与 Claude Code、Codex 中的 media look 共用。',
      'route.layout': '版面解析', 'route.layoutSub': '公式、表格和插图',
      'route.where': '运行位置', 'route.where.auto': '自动', 'route.where.local': '只用本机', 'route.where.cloud': '云端优先',
      'route.whereHint.auto': '：按电源和网络选择，规则在下方各项中设置。', 'route.whereHint.local': '：不发送到云端，会话要求使用云端时也不发送。',
      'route.whereHint.cloud': '：先用云端；未配置 API 密钥、超出“额度”中的每日上限，或电源供电且离线时，改用本机。',
      'route.whereOffline': '离线时：电源供电只用本机；电池供电时暂停处理，并在结果中说明原因。选“只用本机”时不检查网络，照常在本机处理。',
      'route.whereNoKey': '{provider} 不可用。运行位置为“自动”或“云端优先”时，改用其他可用的引擎；原因见下方“云端提供方”。需要禁止上传时，请选择“只用本机”。',
      'route.asrAutoOnly': '运行位置选“自动”时使用以下两项。',
      'route.engines': '本机引擎', 'route.installed': '已安装', 'route.notInstalled': '未安装',
      'route.moss': 'MOSS（中文、英文，默认）', 'route.parakeet': 'Parakeet（欧洲语言）', 'route.asrEnginesHint': '按语言自动选择：德语、法语、西班牙语、意大利语等使用 Parakeet，其余使用 MOSS。未安装时，安装步骤见插件说明。',
      'route.paddle': 'PaddleOCR（文字行识别）', 'route.paddleVl': 'PaddleOCR-VL-1.8（版面解析）', 'route.lightOn': 'LightOnOCR-3（版面解析）',
      'route.paddleVlPrevious': '配置中的 ocr.layout.paddle-vl.modelDir 指向 PaddleOCR-VL-1.6 的目录，版面解析仍在使用 1.6。要改用 1.8，请按插件说明中的“本机 OCR 和版面解析”安装，再删除这一项配置。',
      'route.layoutEngine': '版面解析的首选引擎', 'route.layoutEngineHint': '首选引擎未安装或解析失败时，改用另一个。',
      'route.ocrEnginesHint': 'PaddleOCR-VL-1.8 每页通常需要 5–10 秒，第一页另需约 5 秒启动；运行时约占 5 GB 内存，空闲后自动释放，等待时间为 {idle}。LightOnOCR-3 每页通常需要 20–40 秒。未安装时，安装步骤和下载清单见插件说明。本页只显示状态，不会自动下载。',
      'route.layoutIntel': '随附的安装脚本只支持 Apple 芯片的 Mac；Intel Mac 无法安装本机文字识别和版面解析的组件，请使用云端引擎。',
      'route.slow': '本机慢任务阈值（秒）', 'route.slowHint': '运行位置选“自动”并开启对应开关时，预计本机耗时超过此值会优先尝试云端。转写和文字识别共用此阈值。默认按各模型最近 5 次的单位耗时估算。上传仍受许可和每日上限限制。',
      'keyFile.title': '密钥文件', 'keyFile.hint': 'Claude Code、Codex 中的 media look 使用此文件；“密钥来源”选“密钥文件”时，DSH 中的 media look 也使用此文件。文件位于 {file}（权限 600）；本页不显示密钥内容，留空表示保持当前密钥。', 'keyFile.hintWindows': 'Claude Code、Codex 中的 media look 使用此文件；“密钥来源”选“密钥文件”时，DSH 中的 media look 也使用此文件。文件位于 {file}；本页不显示密钥内容，留空表示保持当前密钥。', 'keyFile.unreadableEffect': '本页不能修改其中的密钥。',
      'route.keyUses': '用途：{uses}', 'route.sentenceEnd': '。', 'route.sentenceJoin': '', 'route.use.asr': '转写', 'route.use.ocr': '文字识别', 'route.useJoin': '、',
      'route.keyGemini': 'Gemini 需使用已开通结算的付费层密钥：免费层上传的内容会被用于改进模型。', 'route.keyMimo': 'MiMo 支持按量计费密钥和 Token Plan 密钥；Token Plan 密钥（以 tp- 或 ttp- 开头）需使用 Token Plan 的 API 地址。',
      'route.keyRemove': '移除', 'route.keyKeep': '保留', 'route.keyRemoving': '保存后移除此密钥。',
      'route.offline': '仅本地处理：停用云端服务、网页请求和视频下载', 'route.cloudOnly': 'Windows 版的转写和文字识别只用云端。仅 macOS 支持本机引擎和屏幕截取。', 'tab.routeCloud': '云端', 'route.offlineHintCloudOnly': '开启后，转写和文字识别不可用，Office 转换和 PDF 页面图停用。已缓存的网页正文仍可查看，直至缓存过期。支持图片输入的会话模型仍会收到图片和画面。DOCX、XLSX、PPTX 和 PDF 的文字仍可读取。', 'budget.todayHintCloudOnly': 'DSH 和 MCP 两个入口共用同一份用量记录。达到上限后不再调用云端。', 'page.statusNetwork': '当前状态：{network}', 'invalid.pathWindows': '请输入以盘符开头的绝对路径，例如 C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe。', 'web.fakeIp': '允许访问解析到 Fake IP 网段的网站', 'web.fakeIpHint': '使用 Clash、sing-box 等代理的 Fake IP 模式时开启。开启后允许连接代理返回的 Fake IP：198.18.0.0/15，或只返回 IPv6 地址时的 2001:2::/48。私有地址和回环地址仍拒绝。', 'route.offlineHint': '开启后，上方的运行位置和云端设置变灰且不生效，全部只用本机。已缓存的网页正文仍可查看，直至缓存过期。支持图片输入的会话模型仍会收到页面图和画面。电池供电时也在本机处理，耗电较多。',
      'route.screen': '屏幕和窗口', 'route.screenToggle': '允许查看屏幕和窗口',
      'route.screenToggleHint': '模型可以截取屏幕或单个窗口，截图作为图片返回给当前会话的模型。截图保存在本机缓存中，到期自动清理。需要 macOS 的屏幕录制权限，缺少权限时结果中会说明开启位置。',
      'budget.today': '今日用量（{zone}，每日 0 点重置）', 'budget.cost': '云端费用', 'budget.minutes': '已上传音视频', 'budget.archive': '网页存档查询',
      'budget.costValue': '¥{used} / ¥{max}', 'budget.minutesValue': '{used} / {max} 分钟', 'budget.archiveValue': '{used} / {max} 次', 'budget.broken': '用量记录已损坏',
      'budget.todayHint': 'DSH 和 MCP 两个入口共用同一份用量记录。达到上限后不再调用云端，改用本机。',
      'budget.limits': '每日上限', 'budget.maxCost': '云端费用上限（元/天）', 'budget.maxCostHint': '转写和文字识别合计。',
      'budget.maxMinutes': '音视频上传上限（分钟/天）', 'budget.maxMinutesHint': '仅统计云端转写。', 'budget.maxArchive': '网页存档查询上限（次/天）',
      'budget.zone': '时区', 'budget.zoneHint': 'IANA 时区名，默认跟随系统。',
      'budget.week': '最近 7 天', 'budget.date': '日期', 'budget.weekMinutes': '已上传音视频', 'budget.weekCost': '费用', 'budget.minutesCell': '{n} 分钟',
      'budget.weekHint': '上传前按估算费用预扣额度；音频尚未开始上传就失败时退还，开始上传后失败仍计入用量。费用按配置的单价估算，以提供方的账单为准。用量记录保存在 {dir}。',
      'web.archive': '网页存档：其他读取方式都失败时，查询 Internet Archive 的已有快照',
      'web.archiveHint': '默认关闭。仅在服务器返回 5xx 或读取超时时查询公开的 HTTPS 网址。域名无法解析、需要登录、含敏感或未知参数、已配置 Cookie 的网址不会发送给 Internet Archive。每日次数上限在“额度”中修改。',
      'web.cookies': 'Cookie 副本', 'web.cookiesHint': '网页读取只使用 config.json 中登记的副本文件，不读取浏览器的 Cookie 数据库；文件内容不写入日志和结果，本页也不显示。',
      'web.cookiesEmpty': '尚未为网页登记 Cookie 副本。需要登录的网站：在浏览器中导出该网站的 Cookie（Netscape 格式），放入 {dir}，再在 config.json 的 web.cookies 中登记。',
      'web.cookieExists': '文件存在', 'web.cookieMissing': '文件不存在',
      'web.download': '视频下载的 Cookie', 'web.downloadUsed': '{state} · 下载时使用', 'web.downloadFile': '副本文件', 'web.downloadYtDlp': '由 yt-dlp 读取',
      'web.downloadState.login_cookie': '有登录 Cookie', 'web.downloadState.no_login_cookie': '没有登录 Cookie', 'web.downloadState.not_installed': '未安装',
      'web.downloadState.no_profile': '未找到该个人资料', 'web.downloadState.denied': '没有读取权限', 'web.downloadState.unreadable': '无法读取',
      'web.downloadOrder': '下载时按上方顺序检查，使用第一个带登录 Cookie 的浏览器；均无登录 Cookie 时不带 Cookie 下载。仅导出允许下载的网站的 Cookie，写入临时文件供 yt-dlp 使用，下载结束后删除。此处仅检查本机 Cookie 的名称和到期时间，无法判断网站上的登录是否已失效。',
      'web.downloadAccess': '第一次读取 ego lite、Chrome 或 Edge 的 Cookie 时，钥匙串会请求访问，请选择“始终允许”；读取 Safari 的 Cookie 需要在“系统设置 → 隐私与安全性 → 完全磁盘访问权限”中允许运行 media look 的应用。顺序在 config.json 的 download.cookiesFromBrowser 中修改。',
      'web.downloadNone': '未设置，下载时不带 Cookie，需要登录才能查看的内容可能无法获取。在 config.json 的 download.cookiesFromBrowser 中按顺序填写浏览器，例如 ["ego lite", "chrome", "safari", "edge"]。',
      'web.social': '微博、小红书', 'web.socialToggle': '使用 Cookie 副本读取单条微博和小红书笔记', 'web.socialToggleHint': '默认关闭。关闭时，这两个网站的 Cookie 副本不用于任何读取。',
      'web.socialRisk': '读取微博、小红书时使用用户本人账号的 Cookie，属于两个平台条款禁止的程序访问。账号被限制、封禁或产生其他后果，由用户自行承担。media look 不绕过平台的验证和风控。',
      'web.socialSites': '读取的网站', 'web.site.weibo': '微博', 'web.site.xiaohongshu': '小红书',
      'web.socialConfigured': '{host} · 已配置', 'web.socialUnconfigured': '{host} · 未配置', 'web.socialMissing': '{host} · 文件不存在',
      'web.socialRegister': '微博、小红书读取只用于已配置 Cookie 副本的网站；未配置时改用其他读取方式，不带 Cookie。配置方法：在浏览器中导出该网站的 Cookie（Netscape 格式），放入 {dir}，再在 config.json 的 web.cookies 中登记：微博登记 weibo.cn，小红书登记 xiaohongshu.com。',
      'web.socialXhs': '小红书可能被平台风控拦截而无法读取。', 'web.socialRate': '每分钟读取上限', 'web.socialRateHint': '每个网站分别计算。超过后等待；同一网站一次只读取一条，Claude Code、Codex 中的 media look 也计入。',
      'web.sources': '视频来源清单', 'web.sourcesCount': '{count} 条', 'web.sourcesEmpty': '尚未下载过视频。', 'web.sourcesOpen': '使用默认应用打开',
      'web.sourcesHint': '每下载一个视频网站的视频，记录一行：链接（不含 token、key 等参数）、标题、时长和文件哈希。同一视频只记录一次；清单不随缓存过期，也不提供给模型。',
      'web.ego': 'Ego 浏览器', 'web.egoSites': '允许使用 Ego 的网站：{sites}', 'web.egoNone': '未指定网站', 'web.egoUnavailable': '不可用：当前 Ego 接口无法让单个网页经过地址校验，因此即使指定了网站也不会使用 Ego。',
      'web.chrome': '无头 Chrome 与网络请求', 'web.chromePath': 'Chrome 路径', 'web.chromePathHint': '每次使用临时的空白浏览器个人资料，用后删除。',
      'web.browsers': '最大并发数', 'web.browsersHint': '每个入口分别计算。', 'web.timeout': '页面加载超时（秒）',
      'web.cacheMinutes': '网页缓存时长（分钟）', 'web.ports': '允许的端口', 'web.portsHint': '用逗号分隔。始终禁止访问本机和内网地址。',
      'invalid.number': '请输入数字。', 'invalid.min0': '请输入不小于 0 的数字。', 'invalid.min1': '请输入不小于 1 的数字。', 'invalid.integer1': '请输入不小于 1 的整数。',
      'invalid.positive': '请输入大于 0 的数字。', 'invalid.ports': '请输入 1–65535 之间的端口号，用逗号分隔。', 'invalid.timeZone': '请输入有效的 IANA 时区名，例如 Asia/Singapore。',
      'invalid.path': '请输入以 / 开头的绝对路径。', 'invalid.keyAscii': '密钥只能包含可见的 ASCII 字符，请删除空格和中文。',
      'invalid.overridden': '由 DSH 的 Cordis 配置覆盖，请在 Cordis 配置中修改。', 'invalid.server': '{message}', 'invalid.integer1to30': '请输入 1 到 30 的整数。',
      'invalid.mcpOutdated': '先更新 MCP 安装包：已安装的版本不支持这项设置，保存后 Claude Code、Codex 中的 media look 将无法启动。',
    }
    const en = {
      'locale.tag': 'en', 'look.title': 'Look', 'look_zoom.title': 'Zoom', 'look_find.title': 'Find', 'look_fetch.title': 'Save',
      'row.preparing': 'Preparing call', 'row.running': 'Running', 'row.stopped': 'Stopped', 'row.failed': 'Failed',
      'row.background': 'Running in background', 'row.openFile': 'Open {name} in the sidebar', 'row.openLink': 'Open {name} in the browser',
      'summary.hits': '{count} found: {anchors}', 'summary.hitCount': '{count} found', 'summary.noHits': 'No matches', 'summary.images': '{count} images',
      'summary.saved': 'Saved {what}', 'summary.fetchFailed': 'Read failed: every available method failed',
      'role.markdown': 'Markdown', 'role.screenshot': 'screenshot', 'role.download': 'file', 'role.video': 'video', 'role.audio': 'audio',
      'type.图片': 'Image', 'type.视频': 'Video', 'type.音频': 'Audio', 'type.网页': 'Web page', 'type.幻灯片': 'Slides', 'type.表格': 'Spreadsheet', 'type.电子书': 'E-book', 'type.文本': 'Text', 'type.字幕': 'Subtitles',
      'fact.sound': 'with sound', 'fact.silent': 'no sound', 'fact.scanned': 'scanned, no text layer', 'fact.pages': 'pages: {n}', 'fact.sheets': 'sheets: {n}', 'fact.chapters': 'chapters: {n}', 'fact.items': 'items: {n}', 'fact.entries': 'entries: {n}', 'fact.chars': 'about {n} characters',
      'type.网络图片': 'Image', 'type.网页已保存': 'Web page', 'type.在线视频': 'Video', 'type.读取计划': 'Reading plan', 'type.屏幕': 'Screen', 'type.窗口': 'Window', 'type.窗口列表': 'Window list', 'type.文件夹': 'Folder', 'type.压缩包': 'ZIP archive',
      'section.images': 'Images', 'section.read': 'How it was read', 'section.readOrder': 'How it was read (each method runs only if the previous one failed)',
      'section.toc': 'Contents', 'section.figures': 'Images in the page', 'section.hits': 'Matches', 'section.files': 'Saved files',
      'section.text': 'Text', 'section.unread': 'Not read', 'section.next': 'Next steps (copy to call)',
      'section.reason': 'Reason', 'section.actions': 'What you can do', 'section.raw': 'Raw result the model received', 'section.notes': 'Notes',
      'head.fetchedAt': 'Read {time}', 'head.archive': 'Internet Archive snapshot ({time}), not the live page; historical images not read',
      'step.ok': 'Got the text', 'step.skipped': 'Skipped: {reason}', 'step.notQueried': 'Not queried: {reason}',
      'rung.direct': 'Direct request', 'rung.cookie': 'Cookie copy', 'rung.chrome': 'Headless Chrome', 'rung.chrome-cookie': 'Headless Chrome with cookie copy',
      'rung.ego': 'Ego browser', 'rung.archive': 'Web archive', 'rung.weibo': 'Weibo mobile page with cookie copy', 'rung.xiaohongshu': 'Xiaohongshu note page with cookie copy',
      'reason.social_disabled': 'Weibo and Xiaohongshu reading is off', 'reason.social_site_disabled': 'Site not selected', 'reason.social_no_cookie': 'No cookie copy for this site',
      'reason.social_cookie_reserved': 'Cookie copy reserved for single posts', 'reason.social_cookie_expired': 'Cookie copy expired, no request sent',
      'reason.social_login': 'Sign-in required, cookie copy no longer signed in', 'reason.social_challenge': 'Verification or risk-control page, stopped, not bypassed', 'reason.social_deleted': 'Deleted or not visible',
      'reason.social_extract_failed': 'Requested item not found on the page', 'reason.social_short_link': 'Short link does not lead to a Xiaohongshu note', 'reason.social_record_unreadable': 'Could not read the saved stop reasons, no request sent', 'reason.social_redirect': 'Redirected outside the site, stopped',
      'reason.no_cookie': 'No cookie copy for this site', 'reason.ego_disabled': 'Ego not allowed for this site', 'reason.ego_unavailable': 'Unavailable: cannot validate the page address',
      'reason.login': 'Sign-in required', 'reason.challenge': 'Verification page, no text', 'reason.too_short': 'Too little text, possibly an empty shell',
      'reason.request_failed': 'Request did not complete', 'reason.too_many_redirects': 'Redirects exceeded web.maxRedirects', 'reason.unsupported_compression': 'Page uses an unsupported compression format', 'reason.cookie_header_invalid': 'Cookie copy contains unsafe characters', 'reason.cookie_unreadable': 'Cookie copy unreadable', 'reason.paywall': 'Paywall, not bypassed',
      'reason.browser_missing': 'Browser not found', 'reason.browser_failed': 'Browser failed to start', 'reason.browser_error': 'Browser could not finish reading',
      'reason.paywall_skip': 'Paywall detected, not retried', 'reason.timeout': 'Request timed out', 'reason.network_error': 'Network request failed',
      'reason.extract_failed': 'Text extraction failed', 'reason.http': 'HTTP {status}', 'reason.unknown': 'Read failed',
      'reason.archive_disabled': 'Web archive is off', 'reason.archive_offline': 'Local-only processing is on', 'reason.archive_ineligible_url': 'Only public HTTPS addresses are queried',
      'reason.archive_sensitive_url': 'Address has sensitive parameters, not sent', 'reason.archive_cookie_site': 'Sites with cookie copies are not sent', 'reason.archive_ego_site': 'Ego-listed sites are not sent',
      'reason.archive_access_restricted': 'Not used when the site denies access', 'reason.archive_unsupported_failure': 'Not queried for this kind of failure',
      'reason.archive_already_read': 'Text already read', 'reason.archive_no_failure': 'No earlier read method was attempted', 'reason.archive_no_snapshot': 'No readable snapshot',
      'reason.archive_daily_limit': 'Daily query limit reached', 'reason.archive_rate_limited': 'Internet Archive is rate limiting', 'reason.archive_quota_invalid': 'Archive counter invalid',
      'reason.archive_quota_unavailable': 'Archive counter unavailable', 'reason.archive_invalid_response': 'Archive response failed validation', 'reason.archive_timeout': 'Archive query timed out',
      'reason.archive_network_error': 'Archive request failed', 'reason.archive_redirect_blocked': 'The web archive redirect went to an address outside the allowed scope', 'reason.archive_http': 'Internet Archive returned HTTP {status}',
      'stage.transcribe': 'Transcribing {done}/{total}', 'stage.frames': 'Extracting key frames', 'stage.grids': 'Building grids {done}/{total}', 'stage.download': 'Downloading',
      'stage.ocr': 'Recognizing text {done}/{total} pages', 'stage.ocrPage': 'Recognizing text on page {page}',
      'pending.note': 'Not finished within the wait time; the task continues in the background. Call again to get the result.',
      'stopped.note': 'The call was stopped.',
      'unread.chars': '{chars} characters not read', 'unread.from': '{chars} characters not read, starting at {anchor}', 'unread.partial': 'Only part of the content was returned; use the next steps to continue.',
      'unread.noText': 'Pages without a text layer, not recognized yet: {n}', 'unread.pages': 'Not read from page {from} on; {total} pages in all', 'unread.time': 'Not transcribed: {rest} of {total}',
      'read.transcript': 'Transcript', 'read.frames': 'Frames', 'read.source': 'Read', 'read.ocr': 'Text recognition', 'read.layout': 'Layout analysis',
      'read.local': '{name} (local)', 'read.cloud': '{name} (cloud)', 'read.join': ', ', 'read.sep': ' · ',
      'read.segments': 'Segments: {n}', 'read.uploaded': 'Uploaded: {minutes} min', 'read.failed': 'Failed segments: {n}', 'read.paused': 'Not transcribed; see Notes for the reason', 'read.noTranscript': 'No transcript',
      'read.frameCount': 'Frames: {n}', 'read.gridCount': 'Grids: {n}', 'read.textOnly': 'Only text was returned; no frames were sent',
      'read.pages': 'Pages: {n}', 'read.reused': 'Reused: {n}', 'read.auto': 'automatic, no images were sent',
      'via.pdfkit': 'PDF text layer', 'via.pdfjs': 'PDF text layer (PDF.js)', 'via.keynote': 'Keynote export to PDF with presenter notes', 'via.numbers': 'Numbers sheet export', 'via.libreoffice': 'LibreOffice conversion, then XML',
      'via.slides': 'Presentation XML and notes', 'via.delimited': 'Delimited text ({encoding})', 'via.workbook': 'Workbook XML and cached formula values', 'via.epub': 'EPUB reading order',
      'via.decode': 'Decoded as {encoding}', 'via.subtitle': 'Subtitle timeline ({encoding})', 'via.word': 'Word XML', 'via.textutil': 'textutil conversion', 'via.image': 'Image', 'via.screen': 'Screen capture', 'via.window': 'Window capture', 'via.windows': 'System window list', 'via.folder': 'Folder listing', 'via.archive': 'ZIP entries',
      'engine.onnxruntime': 'PaddleOCR', 'engine.paddle': 'PaddleOCR', 'engine.PaddleOCR-VL': 'PaddleOCR-VL-1.8', 'engine.LightOnOCR': 'LightOnOCR-3', 'engine.moss': 'MOSS', 'engine.parakeet': 'Parakeet',
      'engine.mimo': 'MiMo', 'engine.openai': 'OpenAI', 'engine.gemini': 'Gemini', 'engine.moss-pro': 'MOSS Pro',
      'file.cached': 'Kept in the cache, removed when it expires', 'file.kept': 'Saved to the specified location; not removed automatically', 'file.open': 'Open',
      'next.copy': 'Copy', 'next.copied': 'Copied',
      'next.subagent': 'If the result is still inaccurate, the model can start a subagent that supports image input and reread the page with the last call above, choosing the model by page difficulty: a model more capable than the session model for hard pages, a comparable one for moderate pages, and a less capable, lower-cost one for easy pages. Before choosing subagent models, turn on "Allow agents to choose models for Subagents" under Plugins → Subagent and authorize image-input models in these three tiers.',
      'footer.elapsed': 'Took {time}', 'footer.cost': 'Cost about ¥{yuan}', 'footer.cacheMinutes': 'Page cache {minutes} min', 'footer.cacheHit': 'From the page cache (kept {minutes} min)',
      'footer.raw': 'Show raw result', 'footer.rawHide': 'Hide raw result',
      'time.ms': '{n} ms', 'time.seconds': '{n} s', 'time.minutes': '{m} min {s} s', 'time.wholeMinutes': '{n} min',
      'image.open': 'View full size: {label}', 'image.dialog': 'Image', 'image.close': 'Close',
      'code.no_power_no_network': 'Paused: on battery and offline',
      'action.fetch_failed': 'Save the page as PDF or a screenshot in your browser and drop it into the conversation\nFor sites that need login: register a cookie copy in web.cookies in config.json',
      'action.fetch_failed_browser_missing': 'Install Chrome or Edge, or enter the absolute path of the browser executable in web.chrome.path in config.json\nSave the page as PDF or a screenshot in your browser and drop it into the conversation',
      'action.fetch_failed_browser_failed': 'Check that this browser opens normally, or enter the absolute path of another Chrome or Edge in web.chrome.path in config.json\nSave the page as PDF or a screenshot in your browser and drop it into the conversation',
      'action.blocked_url': 'This is a security restriction, not a network problem; retrying gives the same result.',
      'action.needs_permission': 'In System Settings → Privacy & Security → Automation, allow DeepSeek Harness to control the app\nOr export to PDF in the original app and look again',
      'action.needs_permission_screen': 'In System Settings → Privacy & Security → Screen & System Audio Recording, turn on the permission for the app running media look\nFor the DSH entry, that is DeepSeek Harness; for the MCP entry, the app that starts the MCP client, such as Terminal\nReopen that app and try again',
      'action.no_power_no_network': 'Connect power or a network and try again',
      'explain.no_power_no_network': 'Transcription and text recognition pause on battery while offline: the cloud is unreachable and local processing drains the battery. Existing page images and text are still available.',
      'action.offline': 'Connect to a network and try again',
      'action.outside_roots': 'Move the file into the session workspace, or add its folder to allowedRoots in config.json',
      'action.too_large': 'Use a smaller file, or raise the limit in config.json',
      'action.encrypted': 'Remove the file password, then look again',
      'action.cookie_unreadable': 'Check the file paths registered in web.cookies in config.json',
      'plugin.summary': 'Reads images, video, audio, web pages, documents, folders and ZIP archives for the model. On macOS it also captures the screen and windows',
      'tab.route': 'Local and cloud', 'tab.budget': 'Budget', 'tab.web': 'Web', 'tab.label': 'Settings sections',
      'form.unavailable': 'This plugin is not loaded, so it cannot be configured right now.', 'form.readOnly': 'Fix the config file or restore the previous version to edit this page.', 'form.save': 'Save', 'form.saving': 'Saving…',
      'form.saveFailed': 'Cannot save: {message}', 'form.fieldErrors': 'Fields to correct: {count}',
      'page.loading': 'Reading settings…', 'page.loadFailed': 'Unable to read settings: {message}', 'page.retry': 'Retry',
      'page.status': 'Now: {power} · {network}', 'page.power.ac': 'On power', 'page.power.battery': 'On battery', 'page.online': 'Online', 'page.offline': 'Offline', 'page.localOnly': 'Local only',
      'page.file': 'Config file: {file} (shared by the DSH and MCP entries)',
      'page.invalid': 'Fix the invalid config file or restore the previous version. Tools that could not load settings at startup will try again on the next call. Others keep their last loaded settings.', 'page.openFile': 'Open in default application', 'page.restore': 'Restore previous version',
      'page.dotted': 'Use nested objects for these settings ({fields}). For example, {example}.',
      'page.json': 'The config file contains invalid JSON.', 'page.object': 'The top level of the config file must be a JSON object.', 'page.spelling': 'Check the spelling of these settings ({fields}).',
      'page.reloadConfig': 'Reload', 'page.fieldSeparator': ', ',
      'page.ignored': 'This version ignored unrecognized settings ({fields}). Check the spelling and update both the DSH plugin and the MCP server.',
      'page.manualConfig': 'The backup contains settings that older versions cannot read. Update both the DSH plugin and the MCP server, then restore the file manually.',
      'page.restoreConflict': 'The config file or its backup changed. Reload this page before restoring.',
      'page.conflict': 'The config file changed elsewhere; the changes on this page are not saved. Saving writes only the fields changed on this page and keeps the new values in the file.', 'page.reload': 'Reload (discard changes on this page)', 'page.overwrite': 'Save my changes',
      'page.snapshotWarning': 'Could not read the updated settings. Reopen the settings page.', 'page.statusWarning': 'Could not refresh the status. Reopen the settings page.', 'page.saved': 'Saved', 'page.restored': 'Previous version restored', 'page.applied.now': 'DSH is reloading media look with the new settings.', 'page.applied.after_jobs': 'DSH reloads media look with the new settings after the running calls finish.',
      'page.applied.mcp': 'MCP reads the settings at startup. If they were invalid at startup, it retries on the next call.', 'page.applied.keys': 'New keys take effect on the next call.',
      'page.offlineOn': 'Local-only processing is on: cloud settings keep their values but have no effect.',
      'route.asr': 'Transcription', 'route.ocr': 'Text recognition (OCR)', 'route.ocrIntro': 'The model can read page images and existing text directly. Recognition is available for text searches, formulas, tables and figures. If the model does not accept images, layout analysis runs automatically for images and for individual pages without usable text or with possible formulas.', 'route.ocrAutoOnly': 'These two settings apply when text recognition or layout analysis is Automatic.',
      'route.asrPlugged': 'On power and online: use the cloud when the local engine is too slow or unavailable', 'route.asrPluggedHint': 'When off, Automatic mode no longer switches to the cloud on its own. Explicit requests for a cloud engine can still upload audio.',
      'route.asrBattery': 'On battery and online: cloud first, local as fallback', 'route.asrBatteryHint': 'When off, automatic transcription uses only the local engine, which uses more battery. Explicit requests for a cloud engine can still upload audio.',
      'route.ocrPlugged': 'On power and online: use the cloud when the local engine is too slow or unavailable', 'route.ocrPluggedHint': 'When off, Automatic mode no longer switches to the cloud on its own. Explicit requests for cloud layout analysis can still upload page images.',
      'route.ocrBattery': 'On battery and online: cloud first, local as fallback', 'route.ocrBatteryHint': 'When off, automatic text recognition uses only the local engine, and automatic layout analysis tries the local engine first. Both use more battery. Explicit requests for cloud layout analysis can still upload page images.',
      'route.asrProvider': 'Cloud provider', 'route.ocrProvider': 'Cloud provider', 'route.keySet': 'Configured', 'route.keyUnset': 'Not configured',
      'cloud.model': 'Cloud model', 'cloud.keyLabel': 'MOSS Pro API key', 'cloud.recommended': 'Recommended', 'cloud.modelPageModels': 'Models on the DSH Models page that accept images', 'cloud.pricedModels': 'Models with a price in media look', 'cloud.baseURL': 'Base URL',
      'cloud.provider.mimo': 'Xiaomi (MiMo)', 'cloud.provider.openai': 'OpenAI', 'cloud.provider.gemini': 'Google (Gemini)', 'cloud.provider.moss-pro': 'MOSS Pro',
      'cloud.state.configured': 'Configured', 'cloud.state.unset': 'Not configured', 'cloud.state.not_added': 'Not on the Models page', 'cloud.state.unavailable': 'Cannot be read',
      'cloud.uses': 'Uses the {provider} API key and base URL from the DSH Models page: configured.', 'cloud.unset': '{provider} on the DSH Models page has no API key.',
      'cloud.notAdded': '{provider} is not on the DSH Models page.', 'cloud.unavailable': 'Cannot read the {provider} settings on the DSH Models page.', 'cloud.keyUnavailable': 'Cannot read the {provider} API key.',
      'cloud.error': 'Cannot read the providers on the DSH Models page ({message}).', 'cloud.mossUnset': 'No API key is set.',
      'cloud.endpointMismatch': 'MiMo on the DSH Models page has a Token Plan key, but the base URL is not a Token Plan base URL. Set it to the one for your key’s cluster, for example https://token-plan-cn.xiaomimimo.com/v1.',
      'cloud.effect.asr': 'Cloud transcription is unavailable; other engines can still be used.', 'cloud.effect.asrCloudOnly': 'Cloud transcription is unavailable.', 'cloud.effect.ocr': 'Cloud text recognition is unavailable; other engines can still be used.', 'cloud.effect.ocrCloudOnly': 'Cloud text recognition is unavailable.',
      'cloud.perHour': 'About ¥{price} per hour.', 'cloud.perPage': 'About ¥{price} per page; layout analysis uses this model too.', 'cloud.perPageShort': 'About ¥{price}/page', 'cloud.noPrice': 'No price', 'cloud.retires': 'Expected to retire on {date}',
      'cloud.mossHint': 'MOSS Pro is not in the DSH Models page catalog, so its API key is stored in the DSH credential store (credential name {name}). Key values are never shown, and leaving the field blank keeps the current key.',
      'cloud.fallback': 'The Models page does not list {model} for image input. Text recognition uses the recommended {recommended}.',
      'cloud.fileUses': 'Uses {name} from the key file: configured.', 'cloud.fileUnset': 'The key file has no {name}:', 'cloud.fileFix': 'Add it in the Key file group below.',
      'cloud.fileUnreadable': 'Cannot read the key file {file} ({code}):',
      'cloud.fileEndpointMismatch': '{name} in the key file is a Token Plan key, but the base URL is not a Token Plan base URL. In config.json, set asr.mimo.baseURL to the one for your key’s cluster, for example https://token-plan-cn.xiaomimimo.com/v1.',
      'route.keys': 'API keys', 'route.keySource': 'Key source', 'route.keySource.models': 'DSH Models page', 'route.keySource.file': 'Key file',
      'upload.title': 'Upload permission', 'upload.recipient': 'Recipient', 'upload.ask': 'Ask before first upload', 'upload.allow': 'Allow', 'upload.local': 'Local only',
      'upload.hint': 'Choose Allow to send audio and page images to {origin} for paid processing within your daily limits.',
      'upload.error': 'Cannot read upload permissions. Check the data directory and reload.',
      'route.keySourceHint.models': 'Uses each provider\'s API key and base URL from the DSH Models page. media look in Claude Code and Codex uses the key file below.',
      'route.keySourceHint.file': 'Uses the API keys in the key file below and the base URLs in the media look settings, shared with media look in Claude Code and Codex.',
      'route.layout': 'Layout analysis', 'route.layoutSub': 'Formulas, tables and figures',
      'route.where': 'Where it runs', 'route.where.auto': 'Automatic', 'route.where.local': 'Local only', 'route.where.cloud': 'Cloud first',
      'route.whereHint.auto': ': chosen by power and network, with the rules set in each section below.', 'route.whereHint.local': ': nothing is sent to the cloud, even when the session asks for it.',
      'route.whereHint.cloud': ': the cloud runs first; the local engine is used when no API key is configured, when the daily limit under Budget is reached, or when offline on power.',
      'route.whereOffline': 'When offline: on power, only the local engine runs; on battery, processing pauses and the result says why. Local only does not check the network and keeps running locally.',
      'route.whereNoKey': '{provider} is unavailable. In Automatic or Cloud first mode, other available engines are used instead; see Cloud provider below for why. Select Local only to prevent uploads.',
      'route.asrAutoOnly': 'These two settings apply when Where it runs is Automatic.',
      'route.engines': 'Local engines', 'route.installed': 'Installed', 'route.notInstalled': 'Not installed',
      'route.moss': 'MOSS (Chinese, English, default)', 'route.parakeet': 'Parakeet (European languages)', 'route.asrEnginesHint': 'Chosen by language: German, French, Spanish, Italian and similar use Parakeet; others use MOSS. If an engine is not installed, see the plugin documentation for setup steps.',
      'route.paddle': 'PaddleOCR (text lines)', 'route.paddleVl': 'PaddleOCR-VL-1.8 (layout)', 'route.lightOn': 'LightOnOCR-3 (layout)',
      'route.paddleVlPrevious': 'ocr.layout.paddle-vl.modelDir in the configuration points to a PaddleOCR-VL-1.6 folder, so layout analysis still uses 1.6. To use 1.8, install it as described under Local OCR and layout analysis in the README, then remove this setting.',
      'route.layoutEngine': 'Preferred layout engine', 'route.layoutEngineHint': 'If the preferred engine is not installed or fails, the other one is used.',
      'route.ocrEnginesHint': 'PaddleOCR-VL-1.8 usually takes 5–10 seconds per page, plus about 5 seconds to start on the first page; while running it uses about 5 GB of memory and releases it after {idle} idle. LightOnOCR-3 usually takes 20–40 seconds per page. To install an engine, see the steps and download list in the plugin description. This page shows status only and never downloads.',
      'route.layoutIntel': 'The bundled installer supports Apple silicon Macs only; Intel Macs cannot install the local text recognition or layout analysis components, so use cloud engines.',
      'route.slow': 'Local slow-task threshold (seconds)', 'route.slowHint': 'In Automatic mode, with the corresponding switch on, the cloud is tried first when the estimated local processing time exceeds this threshold. Transcription and text recognition share the threshold. Estimates use the last 5 samples per model by default. Upload permissions and daily limits still apply.',
      'keyFile.title': 'Key file', 'keyFile.hint': 'media look in Claude Code and Codex uses this file; with Key source set to Key file, media look in DSH uses it too. The file is {file} (mode 600); key values are never shown, and leaving a field blank keeps the current key.', 'keyFile.hintWindows': 'media look in Claude Code and Codex uses this file; with Key source set to Key file, media look in DSH uses it too. The file is {file}; key values are never shown, and leaving a field blank keeps the current key.', 'keyFile.unreadableEffect': 'Keys in it cannot be changed here.',
      'route.keyUses': 'Used for {uses}', 'route.sentenceEnd': '.', 'route.sentenceJoin': ' ', 'route.use.asr': 'transcription', 'route.use.ocr': 'text recognition', 'route.useJoin': ', ',
      'route.keyGemini': 'Gemini needs a paid-tier key with billing enabled: free-tier uploads are used to improve models.', 'route.keyMimo': 'MiMo accepts pay-as-you-go and Token Plan keys; a Token Plan key (starting with tp- or ttp-) needs the Token Plan base URL.',
      'route.keyRemove': 'Remove', 'route.keyKeep': 'Keep', 'route.keyRemoving': 'This key is removed when you save.',
      'route.offline': 'Local-only processing: block cloud services, web requests and video downloads', 'route.cloudOnly': 'On Windows, transcription and text recognition use the cloud only. Local engines and screen capture are macOS only.', 'tab.routeCloud': 'Cloud', 'route.offlineHintCloudOnly': 'When on, transcription and text recognition are unavailable, and Office conversion and PDF page images stop. You can still read cached page text until it expires. Session models that support images still receive images and frames. Text in DOCX, XLSX, PPTX and PDF files can still be read.', 'budget.todayHintCloudOnly': 'The DSH and MCP entries share one usage record. At a limit, cloud calls stop.', 'page.statusNetwork': 'Status: {network}', 'invalid.pathWindows': 'Enter an absolute path that begins with a drive letter, for example C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe.', 'web.fakeIp': 'Allow sites that resolve to Fake IP ranges', 'web.fakeIpHint': 'Turn this on when a proxy such as Clash or sing-box runs in Fake IP mode. media look can then connect to the Fake IP addresses the proxy returns: 198.18.0.0/15, or 2001:2::/48 when only IPv6 addresses are returned. Private and loopback addresses stay blocked.', 'route.offlineHint': 'When on, Where it runs and the cloud settings above are greyed out and have no effect, and everything runs locally. You can still read cached page text until it expires. Session models that support images still receive page images and frames. On battery, processing also stays local and uses more power.',
      'route.screen': 'Screen and windows', 'route.screenToggle': 'Allow viewing the screen and windows',
      'route.screenToggleHint': 'The model can capture the screen or a single window; the screenshot is returned as an image to the model of the current session. Screenshots are kept in the local cache and removed when they expire. Requires the macOS screen recording permission; without it, the result says where to turn it on.',
      'budget.today': 'Today ({zone}, resets at midnight)', 'budget.cost': 'Cloud cost', 'budget.minutes': 'Audio and video uploaded', 'budget.archive': 'Web archive queries',
      'budget.costValue': '¥{used} / ¥{max}', 'budget.minutesValue': '{used} / {max} min', 'budget.archiveValue': '{used} / {max}', 'budget.broken': 'Usage record damaged',
      'budget.todayHint': 'The DSH and MCP entries share one usage record. At a limit, cloud calls stop and local engines take over.',
      'budget.limits': 'Daily limits', 'budget.maxCost': 'Cloud cost limit (yuan/day)', 'budget.maxCostHint': 'Transcription and recognition combined.',
      'budget.maxMinutes': 'Upload limit (minutes/day)', 'budget.maxMinutesHint': 'Counts cloud transcription only.', 'budget.maxArchive': 'Web archive query limit (per day)',
      'budget.zone': 'Time zone', 'budget.zoneHint': 'IANA time zone name. Defaults to the system time zone.',
      'budget.week': 'Last 7 days', 'budget.date': 'Date', 'budget.weekMinutes': 'Audio and video uploaded', 'budget.weekCost': 'Cost', 'budget.minutesCell': '{n} min',
      'budget.weekHint': 'Estimated usage is reserved before upload. If a request fails before audio upload begins, the reservation is released. Failures after upload begins still count toward usage. Costs are estimated using the configured rates. Refer to the provider\'s bill for actual charges. Records are stored in {dir}.',
      'web.archive': 'Web archive: query Internet Archive snapshots when every other method fails',
      'web.archiveHint': 'Off by default. Only public HTTPS URLs qualify after a 5xx response or timeout. Unresolved hosts, login pages, sensitive or unknown parameters and sites with cookie copies are not sent to Internet Archive. Set the daily limit under Budget → Daily limits.',
      'web.cookies': 'Cookie copies', 'web.cookiesHint': 'Web reading uses only the copy files registered in config.json, never the browser cookie database; their contents stay out of logs, results and this page.',
      'web.cookiesEmpty': 'No cookie copies registered for web pages. For a site that needs login: export its cookies from the browser (Netscape format) into {dir}, then register the file in web.cookies in config.json.',
      'web.cookieExists': 'File exists', 'web.cookieMissing': 'File missing',
      'web.download': 'Cookies for video downloads', 'web.downloadUsed': '{state} · Used for downloads', 'web.downloadFile': 'Copy file', 'web.downloadYtDlp': 'Read by yt-dlp',
      'web.downloadState.login_cookie': 'Has a sign-in cookie', 'web.downloadState.no_login_cookie': 'No sign-in cookie', 'web.downloadState.not_installed': 'Not installed',
      'web.downloadState.no_profile': 'Profile not found', 'web.downloadState.denied': 'No read permission', 'web.downloadState.unreadable': 'Unreadable',
      'web.downloadOrder': 'Downloads check the browsers in this order and use the first one that has a sign-in cookie; when none has, downloads go without cookies. Only cookies for the allowed sites are exported to a temporary file for yt-dlp and deleted after the download. Only the names and expiry times of local cookies are checked, so a sign-in the site has already ended still counts.',
      'web.downloadAccess': 'The first read from ego lite, Chrome or Edge makes Keychain ask for access; choose “Always Allow”. Reading Safari cookies needs the app running media look to be allowed under System Settings → Privacy & Security → Full Disk Access. Change the order in download.cookiesFromBrowser in config.json.',
      'web.downloadNone': 'Not set: downloads go without cookies, so content that needs login may be unavailable. List browsers in order in download.cookiesFromBrowser in config.json, for example ["ego lite", "chrome", "safari", "edge"].',
      'web.social': 'Weibo and Xiaohongshu', 'web.socialToggle': 'Read single Weibo posts and Xiaohongshu notes with cookie copies', 'web.socialToggleHint': 'Off by default. When off, the cookie copies for these two sites are not used for any reading.',
      'web.socialRisk': 'Reading Weibo and Xiaohongshu uses the cookies of your own accounts, a form of programmatic access the terms of both platforms prohibit. Any account restriction, ban or other consequence is borne by the user. media look does not bypass platform verification or risk control.',
      'web.socialSites': 'Sites to read', 'web.site.weibo': 'Weibo', 'web.site.xiaohongshu': 'Xiaohongshu',
      'web.socialConfigured': '{host} · Configured', 'web.socialUnconfigured': '{host} · Not configured', 'web.socialMissing': '{host} · File missing',
      'web.socialRegister': 'Weibo and Xiaohongshu reading is only used for sites with a configured cookie copy; without one, other read methods are tried without cookies. To configure: export the site cookies from the browser (Netscape format) into {dir}, then register the file in web.cookies in config.json: weibo.cn for Weibo, xiaohongshu.com for Xiaohongshu.',
      'web.socialXhs': 'Xiaohongshu may block reading through its risk control.', 'web.socialRate': 'Reads per minute', 'web.socialRateHint': 'Counted per site. Further reads wait; each site reads one item at a time, and media look in Claude Code and Codex counts toward the same limit.',
      'web.sources': 'Video source list', 'web.sourcesCount': 'Entries: {count}', 'web.sourcesEmpty': 'No videos downloaded yet.', 'web.sourcesOpen': 'Open in default application',
      'web.sourcesHint': 'Each video downloaded from a video site gets one line: the link (without token, key and similar parameters), title, duration and file hash. Each video is listed once; the list does not expire with the cache, and the model never sees it.',
      'web.ego': 'Ego browser', 'web.egoSites': 'Allowed sites: {sites}', 'web.egoNone': 'No sites listed.', 'web.egoUnavailable': 'Unavailable: the current Ego interface cannot route a single page through the address check, so listed sites still do not use Ego.',
      'web.chrome': 'Headless Chrome and network requests', 'web.chromePath': 'Chrome path', 'web.chromePathHint': 'Each run uses a temporary blank browser profile that is deleted afterwards.',
      'web.browsers': 'Maximum concurrent browsers', 'web.browsersHint': 'Counted per entry.', 'web.timeout': 'Page load timeout (seconds)',
      'web.cacheMinutes': 'Page cache (minutes)', 'web.ports': 'Allowed ports', 'web.portsHint': 'Separate with commas. Local and private network addresses are always blocked.',
      'invalid.number': 'Enter a number.', 'invalid.min0': 'Enter a number of 0 or more.', 'invalid.min1': 'Enter a number of 1 or more.', 'invalid.integer1': 'Enter a whole number of 1 or more.',
      'invalid.positive': 'Enter a number greater than 0.', 'invalid.ports': 'Enter ports between 1 and 65535, separated by commas.', 'invalid.timeZone': 'Enter a valid IANA time zone, such as Asia/Singapore.',
      'invalid.path': 'Enter an absolute path that begins with a slash (/).', 'invalid.keyAscii': 'Keys can contain visible ASCII characters only; remove spaces and other characters.',
      'invalid.overridden': 'Overridden by the DSH Cordis configuration; change it in the Cordis configuration.', 'invalid.server': '{message}', 'invalid.integer1to30': 'Enter a whole number from 1 to 30.',
      'invalid.mcpOutdated': 'Update the MCP package first: the installed version does not support this setting, and media look in Claude Code and Codex would fail to start after saving.',
    }

    const CSS = `
.dml-sep{flex:none;width:2px;height:2px;margin:0 8px;border-radius:50%;background:var(--dsw-alias-label-caption)}
.dml-summary,.dml-target,.dml-suffix{font-size:var(--dsh-content-font-size-secondary,13px);line-height:calc(24px + var(--dsh-content-font-delta,0px));white-space:nowrap}
.dml-summary{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis}
.dml-summary[data-state=error]{color:var(--dsw-alias-state-error-primary)}
.dml-summary[data-state=stopped],.dml-summary[data-state=paused]{color:var(--dsw-alias-state-warn-label)}
.dml-target{flex:0 0 auto;min-width:0;max-width:45%;overflow:hidden;text-overflow:ellipsis;margin:0;padding:0;border:0;background:none;font-family:inherit;color:inherit;text-align:left;text-decoration:underline dotted;text-decoration-thickness:1px;text-underline-offset:3px;cursor:pointer}
.dml-target:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:-2px;border-radius:var(--dsw-radius-xs)}
span.dml-target{text-decoration:none;cursor:inherit}
.dml-suffix{flex:none}
.dml-body{display:flex;flex-direction:column;gap:12px;margin:4px 0 4px 4px;padding:12px 16px;border:.5px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-lg);background:var(--dsw-alias-markdown-code-block);font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary);min-width:0}
.dml-head{display:flex;flex-direction:column;gap:2px;min-width:0}
.dml-headline{display:flex;align-items:center;gap:8px;min-width:0;color:var(--dsw-alias-label-primary);font-weight:500}
.dml-headline>span:last-child{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dml-facts{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary);overflow-wrap:anywhere}
.dml-section{display:flex;flex-direction:column;gap:6px;min-width:0}
.dml-label{font-size:12px;line-height:18px;color:var(--dsw-alias-label-caption)}
.dml-list{display:flex;flex-direction:column;gap:4px;margin:0;padding:0;list-style:none;min-width:0}
.dml-list>li{display:flex;gap:8px;align-items:baseline;min-width:0;overflow-wrap:anywhere}
.dml-steps{display:grid;grid-template-columns:max-content minmax(0,1fr) max-content;gap:4px 12px;margin:0;padding:0;list-style:none;align-items:baseline}
.dml-step{display:contents}
.dml-ms{text-align:right}
.dml-step-name{color:var(--dsw-alias-label-primary);white-space:nowrap}
.dml-step[data-state=failed] .dml-step-text{color:var(--dsw-alias-state-error-primary)}
.dml-step[data-state=skipped] .dml-step-text{color:var(--dsw-alias-label-tertiary)}
.dml-ms{font-size:12px;color:var(--dsw-alias-label-tertiary);white-space:nowrap}
.dml-anchor{flex:none;font-family:var(--ds-font-family-code);font-size:12px;color:var(--dsw-alias-label-primary)}
.dml-hit mark{background:var(--dsw-alias-state-business-tertiary);color:var(--dsw-alias-label-primary);border-radius:var(--dsw-radius-xs);padding:0 1px}
.dml-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(96px,1fr));gap:8px}
.dml-thumb{position:relative;display:block;width:100%;aspect-ratio:4/3;padding:0;border:.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-lg);background:var(--dsw-alias-bg-skeleton);overflow:hidden;cursor:zoom-in}
.dml-thumb:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}
.dml-thumb img{width:100%;height:100%;object-fit:cover;display:block}
.dml-badge{position:absolute;left:4px;bottom:4px;padding:0 4px;border-radius:var(--dsw-radius-xs);background:var(--dsw-alias-bg-layer-3);color:var(--dsw-alias-label-primary);font-family:var(--ds-font-family-code);font-size:12px;line-height:16px;max-width:calc(100% - 8px);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dml-code{font-family:var(--ds-font-family-code);font-size:12px;line-height:18px;color:var(--dsw-alias-label-primary);overflow-wrap:anywhere}
.dml-next{display:flex;align-items:flex-start;gap:8px;min-width:0}
.dml-next .dml-code{flex:1 1 auto;min-width:0}
.dml-next>button,.dml-footer>button,.dml-file>button{flex:none;white-space:nowrap}
.dml-pre{margin:0;max-height:260px;overflow:auto;white-space:pre-wrap;word-break:break-word;font-family:var(--ds-font-family-code);font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}
.dml-footer{display:flex;flex-wrap:wrap;align-items:center;gap:4px 12px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}
.dml-footer>button{margin-left:auto}
.dml-file{display:flex;align-items:center;gap:8px;min-width:0}
.dml-file>div{flex:1 1 auto;min-width:0;display:flex;flex-direction:column}
.dml-file-name{color:var(--dsw-alias-label-primary)}
.dml-file-path{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary);overflow-wrap:anywhere}
.dml-hidden{position:absolute;width:1px;height:1px;margin:-1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
.dml-page{display:flex;flex-direction:column;gap:20px;min-width:0}
.dml-tabs{width:336px;max-width:100%;overflow-x:auto}
.dml-tabs [role=tab]{white-space:nowrap;padding-left:8px;padding-right:8px}
.dml-panel{display:flex;flex-direction:column;gap:28px;min-width:0}
.dml-panel[hidden]{display:none}
.dml-group{display:flex;flex-direction:column;gap:10px;min-width:0}
.dml-group-title{margin:0;font-size:14px;line-height:22px;font-weight:500;color:var(--dsw-alias-label-primary)}
.dml-hint{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary);overflow-wrap:anywhere}
.dml-toggle{display:flex;flex-direction:column;gap:4px;padding:4px 0}
.dml-toggle-row{display:flex;align-items:flex-start;justify-content:space-between;gap:16px;font-size:13px;line-height:20px;color:var(--dsw-alias-label-primary)}
.dml-choice-label{font-size:13px;line-height:20px;font-weight:500;color:var(--dsw-alias-label-primary)}
.dml-where{display:grid;grid-template-columns:150px minmax(0,1fr);align-items:center;gap:12px 16px}
.dml-where>div{min-width:0;max-width:100%;overflow-x:auto}
.dml-where-label{display:flex;flex-direction:column;gap:2px;font-size:13px;line-height:20px;color:var(--dsw-alias-label-primary)}
.dml-where-label small{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}
.dml-where-note{grid-column:2;margin-top:-6px}
.dml-where>.dml-upload{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,220px),1fr));max-width:568px;gap:8px}
.dml-upload .dml-select{width:100%}
.dml-defs{padding:0;list-style:none;display:flex;flex-direction:column;gap:4px}
.dml-defs b{font-weight:600;color:var(--dsw-alias-label-primary)}
.dml-inactive{opacity:.5}
.dml-cloud{display:grid;grid-template-columns:150px minmax(0,1fr);align-items:center;gap:12px 16px;padding:4px 0}
.dml-cloud-label{font-size:13px;line-height:20px;color:var(--dsw-alias-label-primary)}
/* DSH 的菜单把按钮包在一层行内元素里，菜单宽度按这一层算：宽屏时这一层和按钮一样宽；窄宽度下这一层撑满一行，按钮的 width:100% 按它计算。 */
.dml-cloud-control{display:grid;justify-items:start;min-width:0}
.dml-cloud-value{font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}
.dml-cloud-note{grid-column:2;margin-top:-6px}
.dml-cloud-wide{grid-column:1/-1}
/* 首选引擎的两个选项至少要 280px：本机引擎这一块按自身宽度（不是窗口宽度）在 520px 以下改成上下排，右侧栏打开时的窄中间栏里也不溢出。 */
.dml-engines{container-type:inline-size}
.dml-engine-choice{margin-top:10px}
@container (max-width:520px){.dml-engine-choice{grid-template-columns:minmax(0,1fr);gap:6px}.dml-engine-choice .dml-cloud-note{grid-column:1;margin-top:0}.dml-engine-choice .dml-cloud-control{justify-items:stretch}}
.dml-hint[data-tone=warn]{color:var(--dsw-alias-state-warn-label)}
.dml-hint[data-tone=error]{color:var(--dsw-alias-state-error-primary)}
.dml-select{display:flex;align-items:center;gap:12px;width:280px;max-width:100%;min-height:36px;padding:0 14px;border:0;border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-primary);font:inherit;font-size:14px;line-height:22px;text-align:left;cursor:pointer}
.dml-select:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:-2px}
.dml-select>span{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dml-select>svg{flex:none;color:var(--dsw-alias-label-secondary)}
.dml-select:disabled{cursor:default}
.dml-mi{display:flex;align-items:center;gap:12px;min-width:0;padding-right:22px}
.dml-mi[data-selected]{padding-right:0}
.dml-mi>span:first-child{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dml-mi>span+span{flex:none;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}
@media (max-width:520px){.dml-where{grid-template-columns:minmax(0,1fr);gap:6px}.dml-where-note{grid-column:1;margin-top:0}.dml-cloud{grid-template-columns:minmax(0,1fr);gap:6px}.dml-cloud-note{grid-column:1;margin-top:0}.dml-cloud-control{justify-items:stretch}.dml-select{width:100%}}
.dml-facts-list{display:flex;flex-direction:column;margin:0}
.dml-facts-list>div{display:flex;align-items:center;justify-content:space-between;gap:12px;min-height:40px;padding:6px 2px;border-bottom:.5px solid var(--dsw-alias-border-l2);font-size:13px;line-height:20px}
.dml-facts-list dt{color:var(--dsw-alias-label-secondary);min-width:0;overflow-wrap:anywhere}
.dml-facts-list dd{margin:0;color:var(--dsw-alias-label-primary);text-align:right;white-space:nowrap}
.dml-facts-list .dml-off{color:var(--dsw-alias-label-tertiary)}
.dml-banner{overflow-wrap:anywhere;display:flex;flex-direction:column;gap:8px;padding:10px 12px;border-radius:var(--dsw-radius-lg);background:var(--dsw-alias-bg-module-platform);font-size:13px;line-height:20px;color:var(--dsw-alias-label-primary)}
.dml-banner[data-tone=error]{color:var(--dsw-alias-state-error-primary)}
.dml-banner-actions{display:flex;flex-wrap:wrap;gap:8px}
.dml-banner-detail{font-family:var(--ds-font-family-code);font-size:12px;line-height:18px;overflow-wrap:anywhere;color:var(--dsw-alias-label-secondary)}
.dml-key{display:flex;flex-direction:column}
.dml-key-actions{display:flex;align-items:center;gap:8px;margin-top:-6px;padding-bottom:8px}
.dml-key-error{margin:-6px 0 8px;font-size:12px;line-height:18px;color:var(--dsw-alias-state-error-primary)}
.dml-table{width:100%;border-collapse:collapse;font-size:13px;line-height:20px}
.dml-table th{font-weight:400;text-align:left;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-tertiary);font-size:12px;padding:4px 2px;border-bottom:.5px solid var(--dsw-alias-border-l2)}
.dml-table td{padding:6px 2px;border-bottom:.5px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-primary)}
.dml-table td+td,.dml-table th+th{text-align:right}
.dml-mono{font-family:var(--ds-font-family-code);font-size:12px}
.dml-social{display:flex;flex-direction:column}
.dml-social-row{display:flex;align-items:center;justify-content:space-between;gap:12px;min-height:40px;padding:6px 2px;border-bottom:.5px solid var(--dsw-alias-border-l2);font-size:13px;line-height:20px}
.dml-social-state{flex:none;color:var(--dsw-alias-label-tertiary);white-space:nowrap}
.dml-social-state[data-tone=warn]{color:var(--dsw-alias-state-warn-label)}
@media (max-width:520px){.dml-facts-list>div{flex-direction:column;align-items:flex-start;gap:2px}.dml-facts-list dd{text-align:left;white-space:normal}}
.dml-card{container-type:inline-size}
@container (max-width:480px){
.dml-target{max-width:35%}
.dml-steps{display:flex;flex-direction:column;gap:6px}
.dml-step{display:flex;flex-wrap:wrap;column-gap:8px}
.dml-step-name{flex:1 1 auto}
.dml-step .dml-ms{flex:none}
.dml-step-text{order:3;flex-basis:100%}
.dml-body{padding:10px 12px}
}
`

    // ---------- shared helpers ----------
    const basename = path => String(path).replace(/\/+$/, '').split('/').pop() || String(path)
    const isUrl = text => /^https?:\/\//i.test(text)
    const display = (path, home) => (home && (path.startsWith(home + '/') || path.startsWith(home + '\\')) ? '~' + path.slice(home.length) : path)
    /** 目标的短名字：网址去掉协议，本机路径只留文件名。 */
    const targetName = target => (isUrl(target) ? shortUrl(target) : basename(target))
    function shortUrl(text) {
      try { const url = new URL(text); return url.host.replace(/^www\./, '') + (url.pathname === '/' ? '' : url.pathname) + url.search } catch { return text }
    }
    function duration(ms, t) {
      const s = ms / 1000
      if (ms < 1000) return t('time.ms', { n: String(Math.max(1, Math.round(ms))) })
      const seconds = Math.round(s)
      if (seconds < 60) return t('time.seconds', { n: s < 10 ? s.toFixed(1) : String(seconds) })
      return t('time.minutes', { m: String(Math.floor(seconds / 60)), s: String(seconds % 60) })
    }
    const sizeText = bytes => (!Number.isFinite(bytes) ? '' : bytes >= 1048576 ? (bytes / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(bytes / 1024)) + ' KB')
    const yuanText = yuan => (yuan >= 1 ? yuan.toFixed(2) : yuan >= 0.01 ? yuan.toFixed(2) : yuan.toFixed(4))
    const timeText = (ms, t) => new Intl.DateTimeFormat(t('locale.tag'), { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(ms))
    function archiveTime(stamp) {
      const match = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})/.exec(stamp ?? '')
      return match ? `${match[1]}-${match[2]}-${match[3]} ${match[4]}:${match[5]} UTC` : String(stamp ?? '')
    }
    const NAMED = new Set(['PDF', 'Word', '幻灯片', '表格', '电子书', '文本', '字幕', '网页', '网页已保存', '读取计划', '屏幕', '窗口', '文件夹', '压缩包'])
    const typeLabel = (type, t) => (Object.hasOwn(zh, 'type.' + type) ? t('type.' + type) : type)
    /** 标题里的各项由宿主用中文写好（「有声音」「4 页」）；认得的按界面语言重写，认不得的照原样。 */
    const FACTS = [[/^有声音$/, 'fact.sound'], [/^没有声音$/, 'fact.silent'], [/^扫描版，没有文字层$/, 'fact.scanned'], [/^(\d+) 页$/, 'fact.pages'], [/^(\d+) 张表$/, 'fact.sheets'], [/^(\d+) 章$/, 'fact.chapters'], [/^(\d+) 项$/, 'fact.items'], [/^(\d+) 个条目$/, 'fact.entries'], [/^约 (\d+) 字$/, 'fact.chars']]
    function factLabel(part, t) {
      for (const [pattern, key] of FACTS) { const match = pattern.exec(part); if (match) return t(key, { n: match[1] ?? '' }) }
      return part
    }
    /** 标题里的第一项是不是名字：文档和网页是名字，图片的第一项可能是尺寸，音视频的第一项是时长。 */
    const hasName = head => NAMED.has(head.type) || (head.type === '图片' && head.parts.length > 0 && !/^\d+×\d+$/.test(head.parts[0]))
    function stepReason(step, t) {
      const reason = step.reason ?? ''
      if (/^http_\d+$/.test(reason)) return t('reason.http', { status: reason.slice(5) })
      if (/^archive_http_\d+$/.test(reason)) return t('reason.archive_http', { status: reason.slice(13) })
      return Object.hasOwn(zh, 'reason.' + reason) ? t('reason.' + reason) : t('reason.unknown')
    }
    function stepText(step, t) {
      if (step.state === 'ok') return t('step.ok')
      if (step.state === 'skipped') return t(step.rung === 'archive' ? 'step.notQueried' : 'step.skipped', { reason: stepReason(step, t) })
      return stepReason(step, t)
    }
    function stageText(progress, t) {
      if (!progress?.stage) return ''
      const { stage, done, total, rung, page } = progress
      if (stage === 'web') return rung && Object.hasOwn(zh, 'rung.' + rung) ? t('rung.' + rung) : ''
      if (stage === 'ocr') return Number.isFinite(total) && total > 0 ? t('stage.ocr', { done: String(done ?? 0), total: String(total) }) : page ? t('stage.ocrPage', { page: String(page) }) : ''
      if (stage === 'grids') return t('stage.grids', { done: String((done ?? 0) + 1), total: String(total ?? '?') })
      if (stage === 'transcribe') return t('stage.transcribe', { done: String(done ?? 0), total: String(total ?? '?') })
      return Object.hasOwn(zh, 'stage.' + stage) ? t('stage.' + stage) : ''
    }
    /** 工具结果正文里的素材段：render.js 写成 <media_material> … </media_material>，尖括号转义成 \\u003c、\\u003e。 */
    function materialOf(content) {
      const text = (content ?? []).filter(block => block.type === 'text').map(block => block.text).join('\n')
      const start = text.indexOf('\n<media_material>\n'), end = text.indexOf('\n</media_material>')
      if (start < 0 || end < start) return ''
      return text.slice(start + 18, end).replace(/\\u00(3c|3e|5c)/g, (_, code) => String.fromCharCode(parseInt(code, 16)))
    }
    const rawText = content => (content ?? []).map(block => block.type === 'text' ? block.text : `[${block.type}]`).join('\n')
    function callOf(line) {
      const start = /\blook(?:_zoom|_find|_fetch)?\(/.exec(line)
      if (!start) return
      let quote, depth = 1
      for (let i = start.index + start[0].length; i < line.length; i++) {
        const ch = line[i]
        if (quote) {
          if (ch === '\\') i++
          else if (ch === quote) quote = undefined
        } else if (ch === '"' || ch === "'") quote = ch
        else if (ch === '(') depth++
        else if (ch === ')' && --depth === 0) return line.slice(start.index, i + 1)
      }
    }
    async function copy(text) {
      if (typeof ui.writeClipboard === 'function') return ui.writeClipboard(text)
      try { await navigator.clipboard.writeText(text); return true } catch { return false }
    }
    async function api(path, init, signal) {
      const response = await fetch('api/media-look.' + path, init === undefined
        ? { signal, credentials: 'same-origin', cache: 'no-store', headers: { accept: 'application/json' } }
        : { method: 'POST', credentials: 'same-origin', cache: 'no-store', headers: { accept: 'application/json', 'content-type': 'application/json' }, body: JSON.stringify(init) })
      let body
      if ((response.headers.get('content-type') ?? '').includes('application/json')) {
        try { body = await response.json() } catch { body = undefined }
      }
      if (!response.ok || !body?.ok) throw Object.assign(new Error(body?.message ?? `HTTP ${response.status}`), { status: response.status, code: body?.code, errors: body?.errors })
      return body
    }

    // ---------- tool cards ----------
    // 连续这么多次没查到调用在运行（宿主已重启、调用已结束而卡片还没收到结果），就停止轮询和计时，卡片不再每秒刷新。
    const PROGRESS_IDLE_POLLS = 5
    const PROGRESS_POLL_MS = 1000
    const PROGRESS_TIMEOUT_MS = 10000
    /** 由同一个时钟更新耗时并按需查询进度。窗口隐藏或卡片结束时作废在途请求。 */
    function useProgress(callId, active) {
      const [state, setState] = useState()
      useEffect(() => {
        if (!active) return undefined
        const hidden = () => typeof document !== 'undefined' && document.hidden === true
        let timer, pending, idle = 0, lastStage
        const pause = () => {
          clearInterval(timer)
          pending?.controller.abort()
          pending = undefined
        }
        const poll = async () => {
          const request = { controller: new AbortController(), started: Date.now() }
          pending = request
          try {
            const body = await api('progress?callId=' + encodeURIComponent(callId), undefined, request.controller.signal)
            if (request !== pending || hidden()) return
            idle = body.running ? 0 : idle + 1
            const stage = JSON.stringify(body.progress)
            if (stage !== lastStage) {
              lastStage = stage
              setState({ ...body, tick: Date.now() })
            }
          } catch {
            if (request !== pending || hidden()) return
            idle++
          } finally {
            if (request === pending) pending = undefined
          }
          if (idle >= PROGRESS_IDLE_POLLS) pause()
        }
        const tick = () => {
          if (hidden()) return
          const now = Date.now()
          setState(previous => ({ ...previous, tick: now }))
          if (pending && now - pending.started >= PROGRESS_TIMEOUT_MS) {
            pending.controller.abort()
            pending = undefined
            if (++idle >= PROGRESS_IDLE_POLLS) return pause()
          }
          if (callId && !pending) void poll()
        }
        const onVisibility = () => {
          pause()
          if (!hidden() && idle < PROGRESS_IDLE_POLLS) {
            timer = setInterval(tick, PROGRESS_POLL_MS)
            tick()
          }
        }
        document.addEventListener?.('visibilitychange', onVisibility)
        onVisibility()
        return () => {
          pause()
          document.removeEventListener?.('visibilitychange', onVisibility)
        }
      }, [callId, active])
      return state
    }

    function Thumb({ image, attachment, loadImage, t, onOpen }) {
      const [src, setSrc] = useState(() => (attachment && loadImage?.peek ? loadImage.peek(attachment) : undefined))
      useEffect(() => {
        let live = true
        if (!src && attachment && loadImage) loadImage(attachment).then(url => { if (live) setSrc(url) }, () => {})
        return () => { live = false }
      }, [attachment, loadImage])
      const label = image?.label ?? ''
      return h('button', { type: 'button', className: 'dml-thumb', title: label, 'aria-label': t('image.open', { label: label || image?.anchor || '' }), onClick: () => { if (src) onOpen({ src, alt: label }) } },
        src ? h('img', { src, alt: label, loading: 'lazy' }) : null,
        image?.anchor ? h('span', { className: 'dml-badge' }, image.anchor) : null)
    }

    function Section({ label, children }) {
      return h('div', { className: 'dml-section' }, h('div', { className: 'dml-label' }, label), children)
    }

    function Highlight({ text, query }) {
      if (!query) return text
      const lower = text.toLowerCase(), needle = query.toLowerCase(), parts = []
      let from = 0, at
      while (needle && (at = lower.indexOf(needle, from)) !== -1) {
        if (at > from) parts.push(text.slice(from, at))
        parts.push(h('mark', { key: at }, text.slice(at, at + query.length)))
        from = at + query.length
      }
      parts.push(text.slice(from))
      return h(Fragment, null, ...parts)
    }

    let nextStepCounter = 0
    function NextStep({ line, t }) {
      const [copied, setCopied] = useState(0)
      const [id] = useState(() => 'dml-next-' + (++nextStepCounter))
      useEffect(() => {
        if (!copied) return undefined
        const timer = setTimeout(() => setCopied(0), 1500)
        return () => clearTimeout(timer)
      }, [copied])
      const call = callOf(line)
      return h('li', { className: 'dml-next' },
        h('span', { id: id + '-call', className: 'dml-code' }, call ?? line),
        call ? h(Fragment, null,
          // 按钮的名称由按钮文字和命令组成：一张卡片有多个复制按钮时可以区分，复制后名称随之改变。
          h(ui.Button, { size: 'sm', variant: 'ghost', 'aria-labelledby': `${id}-action ${id}-call`, onClick: async () => { if (await copy(call)) setCopied(count => count + 1) } },
            h('span', { id: id + '-action' }, t(copied ? 'next.copied' : 'next.copy'))),
          // key 随复制次数改变，连续复制时每次都会播报。
          h('span', { className: 'dml-hidden', role: 'status', 'aria-live': 'polite' }, copied ? h('span', { key: copied }, t('next.copied')) : '')) : null)
    }

    function Steps({ steps, t, ordered }) {
      return h(Section, { label: t(ordered ? 'section.readOrder' : 'section.read') },
        h('ul', { className: 'dml-steps' }, steps.map((step, index) => h('li', { key: index, className: 'dml-step', 'data-state': step.state },
          h('span', { className: 'dml-step-name' }, Object.hasOwn(zh, 'rung.' + step.rung) ? t('rung.' + step.rung) : step.rung),
          h('span', { className: 'dml-step-text' }, stepText(step, t)),
          h('span', { className: 'dml-ms' }, step.state === 'skipped' || !Number.isFinite(step.ms) ? '' : duration(step.ms, t))))))
    }

    const engineName = (id, t) => (Object.hasOwn(zh, 'engine.' + id) ? t('engine.' + id) : id)
    function clockText(seconds) {
      const total = Math.round(seconds), hours = Math.floor(total / 3600), minutes = Math.floor((total % 3600) / 60), rest = String(total % 60).padStart(2, '0')
      return hours ? `${hours}:${String(minutes).padStart(2, '0')}:${rest}` : `${minutes}:${rest}`
    }
    /** 音视频和文档「读取方式」的一行，按 meta.look.read 里的代码查词典，不用给模型的句子。 */
    function readText(row, t) {
      const engines = (row.engines ?? []).map(engine => t(engine.cloud ? 'read.cloud' : 'read.local', { name: engineName(engine.id, t) })).join(t('read.join'))
      const parts = []
      if (row.stage === 'source') return Object.hasOwn(zh, 'via.' + row.route) ? t('via.' + row.route, { encoding: row.encoding ?? '' }) : row.route ?? ''
      if (row.stage === 'transcript') {
        if (row.state === 'skipped') return t('read.paused')
        parts.push(engines || t('read.noTranscript'), t('read.segments', { n: String(row.segments ?? 0) }))
        if (row.minutes > 0) parts.push(t('read.uploaded', { minutes: String(Math.round(row.minutes * 10) / 10) }))
        if (row.failed) parts.push(t('read.failed', { n: String(row.failed) }))
      } else if (row.stage === 'frames') {
        if (row.state === 'skipped') return t('read.textOnly')
        parts.push(t('read.frameCount', { n: String(row.frames ?? 0) }))
        if (row.grids) parts.push(t('read.gridCount', { n: String(row.grids) }))
      } else {
        parts.push(engines, t('read.pages', { n: String(row.pages ?? 0) }))
        if (row.reused) parts.push(t('read.reused', { n: String(row.reused) }))
        if (row.auto) parts.push(t('read.auto'))
      }
      return parts.filter(Boolean).join(t('read.sep'))
    }
    function ReadRows({ rows, t }) {
      return h(Section, { label: t('section.read') },
        h('ul', { className: 'dml-steps' }, rows.map((row, index) => h('li', { key: index, className: 'dml-step', 'data-state': row.state === 'skipped' ? 'skipped' : row.failed ? 'failed' : 'ok' },
          h('span', { className: 'dml-step-name' }, Object.hasOwn(zh, 'read.' + row.stage) ? t('read.' + row.stage) : row.stage),
          h('span', { className: 'dml-step-text' }, readText(row, t)),
          h('span', { className: 'dml-ms' })))))
    }
    /** 覆盖账里没读到的部分，放进「未读取的内容」；都读到了就没有。 */
    function coverageLines(coverage, t) {
      if (!coverage) return []
      if (coverage.unit === 'second') {
        const rest = coverage.total - coverage.done
        return rest >= 1 ? [t('unread.time', { rest: clockText(rest), total: clockText(coverage.total) })] : []
      }
      return [
        coverage.noText ? t('unread.noText', { n: String(coverage.noText) }) : '',
        coverage.read < coverage.total ? t('unread.pages', { from: String(coverage.read + 1), total: String(coverage.total) }) : '',
      ].filter(Boolean)
    }

    function Lines({ label, lines }) {
      const shown = lines.map(line => line.replace(/^读取方式：/, ''))
      return h(Section, { label }, h('ul', { className: 'dml-list' }, shown.map((line, index) => h('li', { key: index }, line))))
    }

    function Footer({ look, t, raw, onRaw }) {
      const parts = []
      if (Number.isFinite(look?.elapsedMs)) parts.push(t('footer.elapsed', { time: duration(look.elapsedMs, t) }))
      if (look?.cost?.yuan > 0) parts.push(t('footer.cost', { yuan: yuanText(look.cost.yuan) }))
      if (look?.cache?.minutes !== undefined) parts.push(t(look.cache.hit ? 'footer.cacheHit' : 'footer.cacheMinutes', { minutes: String(look.cache.minutes) }))
      return h('div', { className: 'dml-footer' }, ...parts.map((part, index) => h('span', { key: index }, part)),
        h(ui.Button, { size: 'sm', variant: 'ghost', 'aria-expanded': raw, onClick: onRaw }, t(raw ? 'footer.rawHide' : 'footer.raw')))
    }

    /** 中文和英文、数字之间留一个空格，例如「Markdown 和截图」。 */
    const spaced = text => text.replace(/([A-Za-z0-9])([\u4e00-\u9fff])/g, '$1 $2').replace(/([\u4e00-\u9fff])([A-Za-z0-9])/g, '$1 $2')
    function fileWhat(files, t) {
      const roles = [...new Set(files.map(file => file.role))].map(role => t('role.' + role))
      return spaced(new Intl.ListFormat(t('locale.tag'), { type: 'conjunction' }).format(roles))
    }

    /** 收起那一行的摘要和右侧的补充：按状态和结果的类型分别写。 */
    function summarize({ state, look, toolName, t, block, progress }) {
      if (state === 'preparing') return { text: t('row.preparing') }
      if (state === 'running') {
        const stage = stageText(progress?.progress, t)
        return { text: stage || t('row.running'), suffix: duration(Math.max(0, Date.now() - block.time), t) }
      }
      if (state === 'stopped') return { text: t('row.stopped'), tone: 'stopped' }
      if (state === 'error') {
        if (look?.code === 'no_power_no_network') return { text: t('code.no_power_no_network'), tone: 'paused' }
        if (look?.code === 'fetch_failed' && look.steps?.length) return { text: t('summary.fetchFailed'), tone: 'error' }
        const first = look?.lines?.[0] ?? rawText(block.content).replace(/^Error:\s*/, '').split('\n').find(line => line && !/^【/.test(line))
        return { text: first ?? t('row.failed'), tone: 'error' }
      }
      if (!look) return { text: rawText(block.content).split('\n')[0] ?? '' }
      if (look.kind === 'pending') {
        const stage = stageText(look.progress, t)
        return { text: [t('row.background'), stage].filter(Boolean).join(' · ') }
      }
      const took = Number.isFinite(look.elapsedMs) ? duration(look.elapsedMs, t) : ''
      const join = parts => parts.filter(Boolean).join(' · ')
      if (look.hits) {
        const anchors = [...new Set(look.hits.items.map(item => item.anchor.split('@')[0]).filter(Boolean))]
        return { text: join([look.hits.total ? t(anchors.length ? 'summary.hits' : 'summary.hitCount', { count: String(look.hits.total), anchors: anchors.slice(0, 4).join('、') + (anchors.length > 4 ? '…' : '') }) : t('summary.noHits'), took]) }
      }
      if (look.files?.length) return { text: join([t('summary.saved', { what: fileWhat(look.files, t) }), took]) }
      if (toolName === 'look_zoom' && look.images?.length) return { text: join([t('summary.images', { count: String(look.images.length) }), took]) }
      const head = look.head ?? { type: '', parts: [] }
      const facts = hasName(head) ? head.parts.slice(1) : head.parts
      const used = look.steps?.find(step => step.state === 'ok')
      return { text: join([typeLabel(head.type, t), ...facts.map(part => factLabel(part, t)), used ? t('rung.' + used.rung) : '', took]) }
    }

    function Target({ toolName, block, openFile, home, t }) {
      const target = block.args?.text('target') ?? ''
      if (!target) return null
      const extra = toolName === 'look_zoom' ? block.args.text('at') : toolName === 'look_find' ? block.args.text('query') : undefined
      const name = targetName(target)
      const label = extra ? (toolName === 'look_find' ? `${name}「${extra}」` : `${name} ${extra}`) : name
      const stop = event => { event.stopPropagation() }
      const keys = event => { if (event.key === 'Enter' || event.key === ' ') event.stopPropagation() }
      if (isUrl(target)) return h('a', { className: 'dml-target', href: target, target: '_blank', rel: 'noopener noreferrer', title: target, 'aria-label': t('row.openLink', { name }), onClick: stop, onKeyDown: keys }, h(ui.TextShimmer, null, label))
      if (!openFile) return h('span', { className: 'dml-target', title: target }, h(ui.TextShimmer, null, label))
      const path = target.startsWith('~/') && home ? home + target.slice(1) : target
      return h('button', { type: 'button', className: 'dml-target', title: target, 'aria-label': t('row.openFile', { name }), onClick: event => { stop(event); openFile(path) }, onKeyDown: keys }, h(ui.TextShimmer, null, label))
    }

    function CardBody({ look, state, block, toolName, loadImage, openFile, home, t }) {
      const [raw, setRaw] = useState(!look)
      const [lightbox, setLightbox] = useState()
      const attachments = (block.content ?? []).filter(item => item.type === 'image').map(item => item.attachment)
      const sections = []
      if (state === 'stopped') sections.push(h('div', { key: 'stopped' }, t('stopped.note')))
      if (look && state !== 'stopped') {
        const head = look.head ?? { type: '', parts: [] }
        if (state !== 'error' && look.kind !== 'pending' && head.type) {
          // 标题里没有名字的（图片尺寸、音视频时长打头），标题行写目标的名字，各项都放进下面一行。
          const named = hasName(head)
          const headline = named ? head.parts[0] : targetName(block.args?.text('target') ?? '')
          const facts = [...(named ? head.parts.slice(1) : head.parts).map(part => factLabel(part, t)), look.fetchedAt ? t('head.fetchedAt', { time: timeText(look.fetchedAt, t) }) : ''].filter(Boolean)
          sections.push(h('div', { key: 'head', className: 'dml-head' },
            h('div', { className: 'dml-headline' }, h(ui.Tag, { tone: 'neutral' }, typeLabel(head.type, t)), h('span', null, headline)),
            facts.length ? h('div', { className: 'dml-facts' }, facts.join(' · ')) : null,
            look.archive ? h('div', { className: 'dml-facts' }, t('head.archive', { time: archiveTime(look.archive.timestamp) })) : null))
        }
        if (look.kind === 'pending') sections.push(h('div', { key: 'pending' }, t('pending.note')))
        if (attachments.length) sections.push(h(Section, { key: 'images', label: t('section.images') },
          h('div', { className: 'dml-grid' }, attachments.map((attachment, index) => h(Thumb, { key: attachment.attachmentId + index, attachment, image: look.images?.[index], loadImage, t, onOpen: setLightbox })))))
        if (state === 'error' && !(look.code === 'fetch_failed' && look.steps?.length)) sections.push(h(Lines, { key: 'reason', label: t('section.reason'), lines: Object.hasOwn(zh, 'explain.' + look.code) ? [t('explain.' + look.code)] : look.lines ?? [] }))
        if (look.steps?.length) sections.push(h(Steps, { key: 'steps', steps: look.steps, t, ordered: look.steps.length > 1 }))
        if (look.read?.length) sections.push(h(ReadRows, { key: 'read', rows: look.read, t }))
        const structured = Boolean(look.steps?.length || look.read?.length)
        // 进行中的结果没有读到的内容，只显示说明（比如微博、小红书的风险声明）；报错的说明已经在「原因」里（模型收到的原句）。
        const pending = look.kind === 'pending'
        const notes = structured || pending ? look.notes ?? [] : state === 'error' ? [] : look.lines ?? []
        if (notes.length) sections.push(h(Lines, { key: 'lines', label: t(structured || pending ? 'section.notes' : 'section.read'), lines: notes }))
        if (look.toc?.length) sections.push(h(Section, { key: 'toc', label: t('section.toc') }, h('ul', { className: 'dml-list' }, look.toc.map((item, index) => h('li', { key: index }, h('span', { className: 'dml-anchor' }, item.anchor), h('span', null, item.label))))))
        if (look.figures?.length) sections.push(h(Section, { key: 'figures', label: t('section.figures') }, h('ul', { className: 'dml-list' }, look.figures.map((item, index) => h('li', { key: index }, h('span', { className: 'dml-anchor' }, item.anchor), h('span', null, [item.where, item.label].filter(Boolean).join(' · ')))))))
        if (look.hits?.items.length) sections.push(h(Section, { key: 'hits', label: t('section.hits') }, h('ul', { className: 'dml-list' }, look.hits.items.map((item, index) => h('li', { key: index, className: 'dml-hit' }, h('span', { className: 'dml-anchor' }, item.anchor), h('span', null, h(Highlight, { text: item.text, query: look.hits.query })))))))
        if (look.files?.length) sections.push(h(Section, { key: 'files', label: t('section.files') }, h('ul', { className: 'dml-list' }, look.files.map((file, index) => h('li', { key: index, className: 'dml-file' },
          h('div', null, h('span', { className: 'dml-file-name' }, basename(file.path)), h('span', { className: 'dml-file-path' }, [display(file.path, home), sizeText(file.bytes), t(file.cached ? 'file.cached' : 'file.kept')].filter(Boolean).join(' · '))),
          openFile ? h(ui.Button, { size: 'sm', variant: 'outline', onClick: () => openFile(file.path) }, t('file.open')) : null)))))
        if (toolName === 'look_zoom' && state === 'ok') {
          const text = materialOf(block.content)
          if (text) sections.push(h(Section, { key: 'text', label: t('section.text') }, h('pre', { className: 'dml-pre' }, text)))
        }
        const gaps = coverageLines(look.coverage, t)
        if (look.unread?.chars) sections.push(h(Section, { key: 'unread', label: t('section.unread') }, h('div', null, look.unread.from ? t('unread.from', { chars: String(look.unread.chars), anchor: look.unread.from }) : t('unread.chars', { chars: String(look.unread.chars) }))))
        else if (gaps.length && state === 'ok') sections.push(h(Lines, { key: 'unread', label: t('section.unread'), lines: gaps }))
        else if (look.partial && state === 'ok') sections.push(h(Section, { key: 'unread', label: t('section.unread') }, h('div', null, t('unread.partial'))))
        if (state === 'error' && look.code) {
          // 屏幕和窗口的授权提示与「自动化」的分开写，按结果的 screen 标记选。
          const browserStep = look.code === 'fetch_failed' ? look.steps?.find(step => step.reason === 'browser_missing' || step.reason === 'browser_failed') : undefined
          const actionKey = look.code === 'needs_permission'
            ? look.screen ? 'action.needs_permission_screen' : look.permission === 'automation' ? 'action.needs_permission' : undefined
            : browserStep ? 'action.fetch_failed_' + browserStep.reason : 'action.' + look.code
          if (actionKey && Object.hasOwn(zh, actionKey)) sections.push(h(Section, { key: 'actions', label: t('section.actions') }, h('ul', { className: 'dml-list' }, t(actionKey).split('\n').map((line, index) => h('li', { key: index }, line)))))
        }
        if (look.next?.length) sections.push(h(Section, { key: 'next', label: t('section.next') }, h(Fragment, null,
          h('ul', { className: 'dml-list' }, look.next.map((line, index) => h(NextStep, { key: index, line, t }))),
          look.subagent ? h('p', { className: 'dml-hint' }, t('next.subagent')) : null)))
      }
      sections.push(h(Footer, { key: 'footer', look: state === 'stopped' ? undefined : look, t, raw, onRaw: () => setRaw(!raw) }))
      if (raw) sections.push(h(Section, { key: 'raw', label: t('section.raw') }, h('pre', { className: 'dml-pre' }, rawText(block.content))))
      return h(Fragment, null,
        h('div', { className: 'dml-body' }, ...sections),
        lightbox ? h(ui.ImageLightbox, { src: lightbox.src, alt: lightbox.alt, labels: { dialog: t('image.dialog'), close: t('image.close') }, onClose: () => setLightbox(undefined) }) : null)
    }

    const ICONS = { look: 'IconBrowseOutlineRegular', look_zoom: 'IconFullscreenOutlineRegular', look_find: 'IconSearchOutlineRegular', look_fetch: 'IconDownloadOutlineRegular' }

    function LookCard(props) {
      const { toolName, callId, phase, block, useDisclosure, t, openFile, loadImage, home } = props
      const { expanded, toggle } = useDisclosure()
      const look = phase === 'result' && block.meta?.look?.v === 1 ? block.meta.look : undefined
      const state = phase === 'preparing' ? 'preparing' : phase === 'start' ? 'running' : STOPPED.has(block.error?.code) ? 'stopped' : block.isError ? 'error' : 'ok'
      const running = state === 'running' || state === 'preparing'
      const progress = useProgress(callId, state === 'running')
      const summary = summarize({ state, look, toolName, t, block, progress })
      const expandable = phase === 'result' && (look !== undefined || (block.content ?? []).length > 0)
      const open = expanded && expandable
      const Icon = ui[ICONS[toolName]] ?? ui.IconBrowseOutlineRegular
      const settled = state === 'error' || state === 'stopped'
      const collapsed = h(Fragment, null,
        h('span', { className: 'dml-sep', 'data-shimmer-decoration': true, 'aria-hidden': true }),
        h(Target, { toolName, block, openFile, home, t }),
        summary.text ? h(Fragment, null, h('span', { className: 'dml-sep', 'data-shimmer-decoration': true, 'aria-hidden': true }),
          h('span', { className: 'dml-summary', 'data-state': summary.tone }, h(ui.TextShimmer, null, summary.text))) : null,
        summary.suffix && !settled ? h(Fragment, null, h('span', { className: 'dml-sep', 'data-shimmer-decoration': true, 'aria-hidden': true }), h(ui.TextShimmer, { className: 'dml-suffix' }, summary.suffix)) : null)
      const status = { preparing: 'row.preparing', running: 'row.running', stopped: 'row.stopped', error: 'row.failed' }[state]
      return h('div', { className: 'dml-card', 'data-tool': toolName, 'data-state': state },
        status ? h('span', { className: 'dml-hidden' }, t(status)) : null,
        h(ui.DisclosureRow, {
          icon: h(Icon, { size: 14 }), title: t(toolName + '.title'), open, expandable, onToggle: toggle,
          running, expandOnRowClick: true, keepContentWhenOpen: true, collapsedContent: collapsed,
        }, open ? h(CardBody, { look, state, block, toolName, loadImage, openFile, home, t }) : null))
    }

    // ---------- config page ----------
    const NUMBER = { 'router.slowSeconds': 'integer1', 'cloud.maxCostPerDay': 'min0', 'cloud.maxMinutesPerDay': 'min0', 'web.archive.maxPerDay': 'integer1', 'web.chrome.maxBrowsers': 'integer1', 'web.chrome.pageTimeoutSeconds': 'positive', 'web.cacheMinutes': 'min0', 'web.social.maxPerMinute': 'integer1to30' }
    /** 选云端模型的字段：转写每个引擎一个，文字识别每个提供方一个。 */
    const MODEL_PATHS = ['asr.mimo.model', 'asr.openai.model', 'asr.gemini.model', 'asr.moss-pro.model', 'ocr.cloud.gemini.model', 'ocr.cloud.openai.model']
    const TEXT = new Set([...Object.keys(NUMBER), 'cloud.timeZone', 'web.chrome.path', 'web.allowedPorts'])
    const CLOUD = ['dsh.keySource', 'router.runLocation', 'ocr.runLocation', 'ocr.layout.runLocation', 'router.pluggedCloudWhenSlow', 'router.batteryCloudFirst', 'router.cloudAsr', 'router.slowSeconds', 'ocr.pluggedCloudWhenSlow', 'ocr.batteryCloudFirst', 'ocr.cloud.provider', 'web.archive.enabled', ...MODEL_PATHS]
    /** 配置页「运行位置」的三行：字段、标题、副标题、这一行用哪个字段选云端提供方。 */
    const WHERE = [['router.runLocation', 'route.asr', null, 'router.cloudAsr'], ['ocr.runLocation', 'route.ocr', null, 'ocr.cloud.provider'], ['ocr.layout.runLocation', 'route.layout', 'route.layoutSub', 'ocr.cloud.provider']]
    const LOCATIONS = ['auto', 'local', 'cloud']
    /** dsh.keySource 的两个取值：DSH「模型」页、密钥文件。 */
    const KEY_SOURCES = ['models', 'file']
    /** 本机版面引擎在配置里的 id（ocr.layout.engines 的取值），按默认顺序；值是识别结果里的引擎名，也是卡片词典 engine.* 的键。 */
    const LAYOUT_ENGINES = { 'paddle-vl': 'PaddleOCR-VL', lighton: 'LightOnOCR' }

    const textOf = (path, value) => (path === 'web.allowedPorts' ? (value ?? []).join(', ') : value === undefined || value === null ? '' : String(value))
    /** 把输入框里的文字换成配置值；不合格时返回词典里的原因键。 */
    function parseField(path, text, windows) {
      const trimmed = String(text).trim()
      if (NUMBER[path]) {
        const value = Number(trimmed)
        if (trimmed === '' || !Number.isFinite(value)) return { error: 'invalid.number' }
        const rule = NUMBER[path]
        if (rule === 'min0' && value < 0) return { error: 'invalid.min0' }
        if (rule === 'min1' && value < 1) return { error: 'invalid.min1' }
        if (rule === 'integer1' && (!Number.isSafeInteger(value) || value < 1)) return { error: 'invalid.integer1' }
        if (rule === 'integer1to30' && (!Number.isInteger(value) || value < 1 || value > 30)) return { error: 'invalid.integer1to30' }
        if (rule === 'positive' && value <= 0) return { error: 'invalid.positive' }
        return { value }
      }
      if (path === 'web.allowedPorts') {
        const ports = trimmed.split(/[,，\s]+/).filter(Boolean).map(Number)
        if (!ports.length || ports.some(port => !Number.isInteger(port) || port < 1 || port > 65535)) return { error: 'invalid.ports' }
        return { value: ports }
      }
      if (path === 'cloud.timeZone') {
        try { new Intl.DateTimeFormat('en', { timeZone: trimmed }); return trimmed ? { value: trimmed } : { error: 'invalid.timeZone' } } catch { return { error: 'invalid.timeZone' } }
      }
      if (path === 'web.chrome.path') {
        if (windows) return /^[a-z]:[\\/]/i.test(trimmed) ? { value: trimmed } : { error: 'invalid.pathWindows' }
        return trimmed.startsWith('/') ? { value: trimmed } : { error: 'invalid.path' }
      }
      return { value: text }
    }
    const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
    /** MCP 入口密钥框的检查：只收可见的 ASCII 字符。 */
    function keyProblem(value) {
      const trimmed = value.trim()
      if (!trimmed) return undefined
      if (!/^[\x21-\x7e]+$/.test(trimmed)) return 'invalid.keyAscii'
      return undefined
    }
    function readTab() { try { return window.localStorage.getItem(TAB_KEY) ?? 'route' } catch { return 'route' } }
    function writeTab(tab) { try { window.localStorage.setItem(TAB_KEY, tab) } catch { /* 浏览器不让存时只是下次回到第一个选项卡。 */ } }

    function Toggle({ id, label, name, hint, checked, disabled, inactive, onChange }) {
      return h('div', { className: inactive ? 'dml-toggle dml-inactive' : 'dml-toggle' },
        h('div', { className: 'dml-toggle-row' }, h('span', { id: id + '-label' }, label), h(ui.Switch, { checked, label: name ?? label, disabled, onChange })),
        hint ? h('p', { className: 'dml-hint' }, hint) : null)
    }
    /** DSH 设置页那种下拉：按钮加 DSH 的菜单，选中项右边打勾。每项的 note 写在名字右边；footer 固定在菜单底部，用细线隔开。
     * 按钮的读屏名称是这一行的标题加当前的值。 */
    function Select({ id, labelId, value, items, footer = [], disabled, onChange }) {
      const [open, setOpen] = useState(false)
      const current = [...items, ...footer].find(item => item.type !== 'label' && item.id === value)
      const entry = item => (item.type === 'label' ? item : { id: item.id, disabled: item.disabled,
        label: h('span', { className: 'dml-mi', 'data-selected': item.id === value ? '' : undefined }, h('span', null, item.name), item.note ? h('span', null, item.note) : null) })
      return h(ui.Menu, {
        open: open && !disabled, onClose: () => setOpen(false),
        items: items.map(entry), footer: footer.length ? footer.map(entry) : undefined,
        selectedId: value, onSelect: next => { onChange(next); setOpen(false) },
        portal: true, autoFocus: true, minWidthFromAnchor: true,
        anchor: h('button', { type: 'button', id, className: 'dml-select', 'aria-labelledby': `${labelId} ${id}-value`, 'aria-haspopup': 'menu', 'aria-expanded': open && !disabled, disabled, onClick: () => setOpen(was => !was) },
          h('span', { id: id + '-value' }, current?.name ?? value ?? ''),
          h(ui.IconChevronDownOutlineRegular, { size: 14 })),
      })
    }
    function Group({ title, children }) {
      return h('section', { className: 'dml-group' }, h('h3', { className: 'dml-group-title' }, title), children)
    }
    function Facts({ rows }) {
      return h('dl', { className: 'dml-facts-list' }, rows.map(([term, value], index) => h('div', { key: index }, h('dt', null, term), h('dd', null, value))))
    }

    function ConfigPage({ t }) {
      const [data, setData] = useState()
      const [loadError, setLoadError] = useState()
      const [drafts, setDrafts] = useState({})
      const [recipient, setRecipient] = useState()
      const [keys, setKeys] = useState({})
      const [removals, setRemovals] = useState([])
      const [dshKeys, setDshKeys] = useState({})
      const [dshRemovals, setDshRemovals] = useState([])
      const [saving, setSaving] = useState(false)
      const [serverErrors, setServerErrors] = useState({})
      const [notice, setNotice] = useState()
      const [tab, setTabState] = useState(readTab)
      const setTab = next => { setTabState(next); writeTab(next) }
      const reset = () => { setDrafts({}); setKeys({}); setRemovals([]); setDshKeys({}); setDshRemovals([]); setServerErrors({}) }
      const load = useCallback(async () => {
        try { setData(await api('settings')); setLoadError(undefined) } catch (error) { setLoadError(error.message) }
      }, [])
      useEffect(() => { void load() }, [load])

      if (!data) {
        return h('div', { className: 'dml-page' }, loadError
          ? h('div', { className: 'dml-banner', 'data-tone': 'error', role: 'alert' }, t('page.loadFailed', { message: loadError }), h('div', { className: 'dml-banner-actions' }, h(ui.Button, { size: 'sm', variant: 'outline', onClick: () => { void load() } }, t('page.retry'))))
          : h('p', { className: 'dml-hint', role: 'status' }, t('page.loading')))
      }

      if (data.snapshotWarning) {
        const outcome = (notice?.restored ? t('page.restored') : t('page.saved')) + t('route.sentenceEnd')
        return h('div', { className: 'dml-page' },
          h('div', { className: 'dml-banner', role: 'alert' }, [outcome, t('page.snapshotWarning')].join(t('route.sentenceJoin'))))
      }
      const { values, overridden = [], status, capabilities = {} } = data
      const home = status?.home
      const windows = status?.platform === 'win32'
      const canOpen = status?.platform === 'darwin' || windows
      async function action(path, body = {}) {
        const restoring = path === 'restore'
        if (restoring) setSaving(true)
        setNotice(undefined)
        try {
          const next = await api(path, body)
          if (restoring) { setData(next); reset(); setNotice({ kind: 'saved', restored: true, applied: next.applied, changed: true }) }
        } catch (error) {
          if (restoring && error.code === 'conflict') setNotice({ kind: 'conflict' })
          else if (restoring && error.code === 'manual_config') setNotice({ kind: 'failed', message: t('page.manualConfig') })
          else if (restoring && error.code === 'mcp_outdated') setNotice({ kind: 'failed', message: t('invalid.mcpOutdated') })
          else setNotice({ kind: 'failed', message: error.message })
        } finally { if (restoring) setSaving(false) }
      }

      const reloadButton = h(ui.Button, { size: 'sm', variant: 'outline', disabled: saving, onClick: () => { reset(); setNotice(undefined); void load() } }, t(data.readOnly ? 'page.reloadConfig' : 'page.reload'))
      if (data.readOnly) {
        const conflict = notice?.kind === 'conflict'
        const issue = data.issue
        const detail = issue?.kind === 'spelling' ? t('page.spelling', { fields: issue.fields.join(t('page.fieldSeparator')) })
          : issue?.kind === 'dotted' ? t('page.dotted', { fields: issue.fields.join(t('page.fieldSeparator')), example: issue.example })
          : issue?.kind === 'json' ? t('page.json') : issue?.kind === 'object' ? t('page.object') : issue?.detail ?? data.invalid
        return h('div', { className: 'dml-page' },
          h('p', { className: 'dml-hint' }, t('page.file', { file: display(data.file, home) })),
          h('div', { className: 'dml-banner', 'data-tone': 'error', role: 'alert' },
            h('div', null, t(conflict ? 'page.restoreConflict' : 'page.invalid')),
            conflict ? null : h('div', { className: 'dml-banner-detail' }, detail),
            notice?.kind === 'failed' ? h('div', null, notice.message) : null,
            h('div', { className: 'dml-banner-actions' },
              canOpen ? h(ui.Button, { size: 'sm', variant: 'outline', onClick: () => { void action('open') } }, t('page.openFile')) : null,
              data.hasPrevious ? h(ui.Button, { size: 'sm', variant: 'outline', disabled: saving || conflict, onClick: () => { void action('restore', { version: data.version }) } }, t('page.restore')) : null,
              reloadButton)))
      }
      const pathUnder = (dir, ...parts) => [dir ?? '', ...parts].join(windows ? '\\' : '/')
      // 只有明确报告「没有」才隐藏：旧 Host 不带这个字段时照旧显示。
      const localAsr = capabilities.localAsr !== false, localOcr = capabilities.localOcr !== false
      // Intel Mac 有文字行识别、没有本机版面解析；Windows 两样都没有。
      const localLayout = localOcr && capabilities.localLayout !== false
      const cloudOnly = !localAsr && !localOcr
      const value = path => (Object.hasOwn(drafts, path) ? drafts[path] : TEXT.has(path) ? textOf(path, values[path]) : values[path])
      const edit = (path, next) => { setDrafts(current => ({ ...current, [path]: next })); setServerErrors(current => { const { [path]: _, ...rest } = current; return rest }); setNotice(undefined) }
      // 「密钥来源」按页面上选的值（含没保存的）显示下面两组；选「密钥文件」时没有 MOSS Pro 的 DSH 凭据框，框里没保存的内容也不提交。
      const fileMode = value('dsh.keySource') === 'file'
      const fieldError = path => {
        if (Object.hasOwn(drafts, path) && TEXT.has(path)) { const parsed = parseField(path, drafts[path], windows); if (parsed.error) return t(parsed.error) }
        const server = serverErrors[path]
        return server ? t(server.code === 'overridden' ? 'invalid.overridden' : server.code === 'mcp_outdated' ? 'invalid.mcpOutdated' : 'invalid.server', { message: server.message }) : undefined
      }
      const changes = {}
      let invalid = false
      for (const [path, draft] of Object.entries(drafts)) {
        if (path === 'uploadConsent' && !Object.keys(draft).length) continue
        const parsed = TEXT.has(path) ? parseField(path, draft, windows) : { value: draft }
        if (parsed.error) { invalid = true; continue }
        if (!same(parsed.value, values[path])) changes[path] = parsed.value
      }
      const keyErrorsOf = typed => Object.fromEntries(Object.entries(typed).map(([name, text]) => [name, keyProblem(text)]).filter(([, problem]) => problem))
      const filled = typed => Object.fromEntries(Object.entries(typed).filter(([, text]) => text.trim()))
      const keyErrors = keyErrorsOf(keys), dshKeyErrors = fileMode ? {} : keyErrorsOf(dshKeys)
      if (Object.keys(keyErrors).length || Object.keys(dshKeyErrors).length) invalid = true
      const keySet = filled(keys), dshKeySet = fileMode ? {} : filled(dshKeys), dshUnset = fileMode ? [] : dshRemovals
      const dirty = Object.keys(changes).length > 0 || Object.keys(keySet).length > 0 || removals.length > 0 || Object.keys(dshKeySet).length > 0 || dshUnset.length > 0
      const offline = value('offlineOnly') === true
      const locked = path => saving || overridden.includes(path) || (offline && CLOUD.includes(path))
      const keyState = name => data.keys.find(row => row.name === name)

      async function save(force = false) {
        setSaving(true); setNotice(undefined)
        try {
          const next = await api('save', { changes, version: data.version, keys: { set: keySet, unset: removals }, dshKeys: { set: dshKeySet, unset: dshUnset }, force })
          setData(next); reset(); setNotice({ kind: 'saved', applied: next.applied, changed: Object.keys(changes).some(key => key !== 'uploadConsent') })
        } catch (error) {
          if (error.code === 'conflict') setNotice({ kind: 'conflict' })
          else if (error.errors) { setServerErrors(error.errors); setNotice({ kind: 'failed', message: t('form.fieldErrors', { count: String(Object.keys(error.errors).length) }) }) }
          else setNotice({ kind: 'failed', message: error.message })
        } finally { setSaving(false) }
      }
      /** off 为 true 表示这一项所属的开关关着，框变灰。 */
      const field = (path, label, hint, off = false) => h(ui.SettingsValueField, {
        id: 'dml-' + path.replace(/\./g, '-'), label, hint: overridden.includes(path) ? t('invalid.overridden') : hint, text: value(path), numeric: Boolean(NUMBER[path]),
        invalid: Boolean(fieldError(path)), invalidLabel: fieldError(path) ?? '', disabled: locked(path) || off,
        overridden: false, overriddenLabel: '', resetLabel: '', onReset: () => {}, onEdit: text => edit(path, text),
      })
      /** manual 为 true 表示运行位置没选「自动」，这个开关暂不生效。 */
      const toggle = (path, label, hint, group, manual = false) => h(Toggle, { id: 'dml-' + path.replace(/\./g, '-'), label, name: group ? `${group} · ${label}` : label, hint: overridden.includes(path) ? t('invalid.overridden') : hint, checked: value(path) === true, disabled: locked(path) || manual, inactive: manual || (offline && CLOUD.includes(path)), onChange: next => edit(path, next) })
      const installed = ok => (ok ? t('route.installed') : h('span', { className: 'dml-off' }, t('route.notInstalled')))
      const cloud = (fileMode ? data.fileCloud : data.cloud) ?? {}
      const keyFile = display(data.keysFile, home)
      // 带名字的句子：模板里参数两边不留空格，由 spaced 只在中文和英文、数字相接处补，全角括号旁边不多出空格。
      const tn = (key, params) => spaced(t(key, params))
      const join = parts => parts.filter(Boolean).join(t('route.sentenceJoin'))
      const cloudRow = (kind, engine) => (cloud[kind] ?? []).find(row => row.engine === engine)
      const providerName = engine => t('cloud.provider.' + engine)
      const yuan = number => number.toFixed(2)
      /** 这一家现在能不能调用：读得到、配了密钥，MiMo 的 API 地址也对得上。 */
      const usable = row => row?.state === 'configured' && !row.problem

      /** 选了「云端优先」，选中的那家却用不了时，这一行下面的提示。 */
      const whereNote = (path, providerPath) => {
        const kind = providerPath === 'router.cloudAsr' ? 'asr' : 'ocr', engine = value(providerPath)
        return value(path) === 'cloud' && !offline && !usable(cloudRow(kind, engine))
          ? h('p', { key: path + '-note', className: 'dml-hint dml-where-note', role: 'status' }, tn('route.whereNoKey', { provider: providerName(engine) })) : null
      }

      /** 模型页里没有的提供方（MOSS Pro）：API 密钥在本页填，保存时存进 DSH 的凭据库。 */
      const ownKey = (row, hint) => {
        const name = row.credential, removing = dshRemovals.includes(name), configured = row.state === 'configured'
        const disabled = saving || offline || row.state === 'unavailable'
        const problem = dshKeyErrors[name] ? t(dshKeyErrors[name]) : serverErrors[name] ? serverErrors[name].message : undefined
        return h('div', { className: 'dml-key dml-cloud-wide' },
          h(ui.SettingsSecretField, { id: 'dml-dsh-key-' + name, label: t('cloud.keyLabel'), hint: join([hint, removing ? t('route.keyRemoving') : '']),
            text: dshKeys[name] ?? '', disabled: disabled || removing, configured, stateLabel: t(configured ? 'route.keySet' : 'route.keyUnset'),
            onEdit: text => { setDshKeys(current => ({ ...current, [name]: text })); setServerErrors(current => { const { [name]: _, ...rest } = current; return rest }); setNotice(undefined) } }),
          problem ? h('p', { className: 'dml-key-error', role: 'alert' }, problem) : null,
          configured ? h('div', { className: 'dml-key-actions' }, h(ui.Button, { size: 'sm', variant: 'ghost', disabled,
            onClick: () => { setDshRemovals(current => (removing ? current.filter(item => item !== name) : [...current, name])); setDshKeys(current => { const { [name]: _, ...rest } = current; return rest }) } }, t(removing ? 'route.keyKeep' : 'route.keyRemove'))) : null)
      }

      /** 转写或文字识别的云端两行：提供方和模型，下面写这一家现在的状态和价格。 */
      const cloudBlock = kind => {
        const asr = kind === 'asr'
        const providerPath = asr ? 'router.cloudAsr' : 'ocr.cloud.provider'
        const engine = value(providerPath)
        const rows = cloud[kind] ?? []
        const row = cloudRow(kind, engine)
        const modelPath = asr ? `asr.${engine}.model` : `ocr.cloud.${engine}.model`
        const models = row?.models ?? []
        const chosen = models.find(model => model.id === value(modelPath))
        const nameOf = modelId => models.find(model => model.id === modelId)?.name ?? modelId
        // 运行位置选「只用本机」时用不到云端，缺密钥只用灰字写。
        const manual = asr ? value('router.runLocation') === 'local' : value('ocr.runLocation') === 'local' && value('ocr.layout.runLocation') === 'local'
        const warn = manual ? undefined : 'warn'
        const effect = t('cloud.effect.' + kind + ((asr ? localAsr : localOcr) ? '' : 'CloudOnly'))
        const provider = providerName(engine)
        const id = 'dml-' + kind
        // 密钥文件读不了时菜单里不写各家的状态，原因写在下面。
        const providerItem = item => ({ id: item.engine, name: providerName(item.engine), note: fileMode && item.state === 'unavailable' ? '' : t('cloud.state.' + item.state) })
        const modelItems = asr
          ? models.map(model => ({ id: model.id, name: model.id, note: model.retires ? tn('cloud.retires', { date: model.retires }) : '' }))
          : models.flatMap((model, index) => [
            ...(index === 0 ? [{ type: 'label', id: 'recommended', text: t('cloud.recommended') }] : index === 1 ? [{ type: 'label', id: 'more', text: t(fileMode ? 'cloud.pricedModels' : 'cloud.modelPageModels') }] : []),
            { id: model.id, name: model.name ?? model.id, note: model.yuanPerPage === null ? t('cloud.noPrice') : t('cloud.perPageShort', { price: yuan(model.yuanPerPage) }), disabled: model.yuanPerPage === null },
          ])
        // 文字识别选的模型已不在模型页里（推荐的那个除外）时，宿主改用推荐模型；用密钥文件时照配置里选的模型调用，不换。
        const fallback = !fileMode && !asr && models.length > 0 && (!chosen || (chosen.id !== row.recommended && !chosen.onModelPage))
        const priced = fallback ? models[0] : chosen ?? models[0]
        const price = priced && (asr ? priced.yuanPerHour : priced.yuanPerPage)
        const priceText = typeof price === 'number' ? t(asr ? 'cloud.perHour' : 'cloud.perPage', { price: yuan(price) }) : ''
        const notes = []
        if (fileMode) {
          if (data.keysError) notes.push(['error', join([t('cloud.fileUnreadable', { file: keyFile, code: data.keysError }), effect])])
          else if (row?.state === 'unset') notes.push([warn, join([tn('cloud.fileUnset', { name: row.credential }), effect, t('cloud.fileFix')])])
          else if (row?.problem === 'endpoint_mismatch') notes.push([warn, tn('cloud.fileEndpointMismatch', { name: row.credential })])
          else if (row) notes.push([undefined, join([tn('cloud.fileUses', { name: row.credential }), priceText])])
        }
        else if (cloud.error && row?.kind !== 'own') notes.push(['error', join([t('cloud.error', { message: cloud.error }), effect])])
        else if (row?.kind === 'own') { if (row.state !== 'configured') notes.push([row.state === 'unavailable' ? 'error' : warn, join([tn(row.state === 'unavailable' ? 'cloud.keyUnavailable' : 'cloud.mossUnset', { provider }), effect])]) }
        else if (row && row.state !== 'configured') notes.push([row.state === 'unavailable' ? 'error' : warn, join([tn({ unset: 'cloud.unset', not_added: 'cloud.notAdded', unavailable: 'cloud.unavailable' }[row.state], { provider }), effect])])
        else if (row?.problem === 'endpoint_mismatch') notes.push([warn, tn('cloud.endpointMismatch')])
        else if (row) {
          notes.push([undefined, join([tn('cloud.uses', { provider }), priceText])])
          if (fallback) notes.push([warn, tn('cloud.fallback', { model: nameOf(value(modelPath)), recommended: nameOf(row.recommended) })])
        }
        const choices = modelItems.filter(item => item.type !== 'label')
        return h('div', { className: offline ? 'dml-cloud dml-inactive' : 'dml-cloud' },
          h('span', { id: id + '-provider-label', className: 'dml-cloud-label' }, t(asr ? 'route.asrProvider' : 'route.ocrProvider')),
          h('div', { className: 'dml-cloud-control' }, h(Select, { id: id + '-provider', labelId: id + '-provider-label', value: engine, disabled: locked(providerPath), onChange: next => edit(providerPath, next),
            items: rows.filter(item => item.kind !== 'own').map(providerItem), footer: rows.filter(item => item.kind === 'own').map(providerItem) })),
          h('span', { id: id + '-model-label', className: 'dml-cloud-label' }, t('cloud.model')),
          h('div', { className: 'dml-cloud-control' }, choices.length > 1
            ? h(Select, { id: id + '-model', labelId: id + '-model-label', value: fallback ? row.recommended : value(modelPath), items: modelItems, disabled: locked(modelPath), onChange: next => edit(modelPath, next) })
            : h('span', { className: 'dml-cloud-value' }, priced?.name ?? priced?.id ?? value(modelPath) ?? '')),
          ...(fileMode ? [h('span', { key: 'base-label', className: 'dml-cloud-label' }, t('cloud.baseURL')), h('span', { key: 'base', className: 'dml-cloud-value' }, row?.baseURL ?? '')] : []),
          ...notes.map(([tone, text], index) => h('p', { key: 'note-' + index, className: 'dml-hint dml-cloud-note', 'data-tone': tone, role: tone ? 'status' : undefined }, text)),
          row?.kind === 'own' ? ownKey(row, join([tn('cloud.mossHint', { name: row.credential }), priceText])) : null)
      }
      const where = h(Group, { title: t('route.where') },
        h('div', { className: 'dml-where' }, ...WHERE.flatMap(([path, label, sub, providerPath]) => {
          const id = 'dml-' + path.replace(/\./g, '-')
          return [
            h('span', { key: path + '-label', id: id + '-label', className: 'dml-where-label' }, t(label), sub ? h('small', null, t(sub)) : null),
            h('div', { key: path }, h(ui.SegmentedControl, { id, label: t(label), value: value(path), options: LOCATIONS.map(location => ({ value: location, label: t('route.where.' + location) })), disabled: locked(path), onChange: next => edit(path, next) })),
            whereNote(path, providerPath),
          ].filter(Boolean)
        })),
        h('ul', { className: 'dml-hint dml-defs' }, ...LOCATIONS.map(location => h('li', { key: location }, h('b', null, t('route.where.' + location)), t('route.whereHint.' + location)))),
        h('p', { className: 'dml-hint' }, t('route.whereOffline')))
      function uploadRow() {
        if (fileMode || status?.uploads === undefined) return null
        if (!status.uploads?.length) return h('p', { className: 'dml-hint', role: 'alert' }, t('upload.error'))
        const rows = status.uploads, id = 'dml-upload', disabled = saving || offline
        const current = rows.find(row => row.provider === (recipient ?? value('router.cloudAsr'))) ?? rows[0]
        const edits = drafts.uploadConsent ?? {}
        const permission = row => edits[row.key]?.value ?? row.value
        const change = next => {
          const updates = { ...edits }
          if (next === current.value) delete updates[current.key]
          else updates[current.key] = { expected: current.value, value: next }
          edit('uploadConsent', updates)
        }
        return h('div', { className: 'dml-where' },
          h('span', { id: id + '-label', className: 'dml-where-label' }, t('upload.title')),
          h('div', { className: 'dml-upload' },
            h('span', { id: id + '-recipient-label', hidden: true }, t('upload.recipient')),
            h(Select, { id: id + '-recipient', labelId: id + '-recipient-label', value: current.provider, disabled,
              items: rows.map(row => ({ id: row.provider, name: providerName(row.provider), note: t('upload.' + permission(row)) })), onChange: setRecipient }),
            h(Select, { id, labelId: id + '-label', value: permission(current), disabled,
              items: (current.value === 'ask' ? ['ask', 'allow', 'local'] : ['allow', 'local']).map(value => ({ id: value, name: t('upload.' + value) })), onChange: change })),
          h('p', { className: 'dml-hint dml-where-note', style: { overflowWrap: 'anywhere' } }, t('upload.hint', { origin: current.origin })))
      }
      /** 「API 密钥」组：DSH 入口的密钥来源，dsh.keySource。 */
      const keySourceGroup = () => {
        const path = 'dsh.keySource', id = 'dml-dsh-keySource', problem = overridden.includes(path) ? undefined : fieldError(path)
        return h(Group, { title: t('route.keys') },
          h('div', { className: 'dml-where' },
            h('span', { id: id + '-label', className: 'dml-where-label' }, t('route.keySource')),
            h('div', null, h(ui.SegmentedControl, { id, label: t('route.keySource'), value: value(path), options: KEY_SOURCES.map(source => ({ value: source, label: t('route.keySource.' + source) })), disabled: locked(path), onChange: next => edit(path, next) })),
            h('p', { className: 'dml-hint dml-where-note', 'data-tone': problem ? 'error' : undefined, role: problem ? 'alert' : undefined },
              overridden.includes(path) ? t('invalid.overridden') : problem ?? t('route.keySourceHint.' + (fileMode ? 'file' : 'models')))),
          uploadRow())
      }
      /** 两个版面引擎都装了才出现：选中的写成 ocr.layout.engines 的第一项，另一个排第二；选回文件里的首选时恢复文件里的顺序，不算修改。 */
      const engineChoice = () => {
        const path = 'ocr.layout.engines', id = 'dml-ocr-layout-engines', saved = values[path] ?? []
        const problem = overridden.includes(path) ? undefined : fieldError(path)
        return h('div', { className: 'dml-cloud dml-engine-choice' },
          h('span', { id: id + '-label', className: 'dml-cloud-label' }, t('route.layoutEngine')),
          h('div', { className: 'dml-cloud-control' }, h(ui.SegmentedControl, { id, label: t('route.layoutEngine'), value: value(path)?.[0],
            options: Object.entries(LAYOUT_ENGINES).map(([engine, name]) => ({ value: engine, label: t('engine.' + name) })), disabled: locked(path),
            onChange: next => edit(path, saved[0] === next ? saved : [next, ...Object.keys(LAYOUT_ENGINES).filter(engine => engine !== next)]) })),
          h('p', { className: 'dml-hint dml-cloud-note', 'data-tone': problem ? 'error' : undefined, role: problem ? 'alert' : undefined },
            overridden.includes(path) ? t('invalid.overridden') : problem ?? t('route.layoutEngineHint')))
      }
      const engines = status?.engines ?? {}
      /** 版面引擎空闲多久释放内存（status.layoutIdleSeconds，即 ocr.layout.idleSeconds）：能被 60 整除时写分钟，否则写秒。 */
      const idleTime = seconds => (seconds % 60 === 0 ? t('time.wholeMinutes', { n: String(seconds / 60) }) : t('time.seconds', { n: String(seconds) }))
      const asrManual = value('router.runLocation') !== 'auto'
      const ocrManual = value('ocr.runLocation') !== 'auto' && value('ocr.layout.runLocation') !== 'auto'

      const route = h('div', { className: 'dml-panel', role: 'tabpanel', id: 'dml-panel-route', 'aria-labelledby': 'dml-tab-route', hidden: tab !== 'route' },
        offline ? h('div', { className: 'dml-banner', role: 'status' }, t('page.offlineOn')) : null,
        cloudOnly ? h('p', { className: 'dml-hint' }, t('route.cloudOnly')) : where,
        keySourceGroup(),
        h(Group, { title: t('route.asr') },
          localAsr ? h('p', { className: 'dml-hint' }, t('route.asrAutoOnly')) : null,
          localAsr ? toggle('router.pluggedCloudWhenSlow', t('route.asrPlugged'), t('route.asrPluggedHint'), t('route.asr'), asrManual) : null,
          localAsr ? toggle('router.batteryCloudFirst', t('route.asrBattery'), t('route.asrBatteryHint'), t('route.asr'), asrManual) : null,
          cloudBlock('asr'),
          localAsr ? h('div', null, h('div', { className: 'dml-choice-label' }, t('route.engines')),
            h(Facts, { rows: [[t('route.moss'), installed(engines.moss)], [t('route.parakeet'), installed(engines.parakeet)]] }),
            h('p', { className: 'dml-hint', style: { marginTop: '6px' } }, t('route.asrEnginesHint'))) : null),
        h(Group, { title: t('route.ocr') },
          h('p', { className: 'dml-hint' }, localOcr ? [t('route.ocrIntro'), t('route.ocrAutoOnly')].join(t('route.sentenceJoin')) : t('route.ocrIntro')),
          localOcr ? toggle('ocr.pluggedCloudWhenSlow', t('route.ocrPlugged'), t('route.ocrPluggedHint'), t('route.ocr'), ocrManual) : null,
          localOcr ? toggle('ocr.batteryCloudFirst', t('route.ocrBattery'), t('route.ocrBatteryHint'), t('route.ocr'), ocrManual) : null,
          cloudBlock('ocr'),
          localOcr ? h('div', { className: 'dml-engines' }, h('div', { className: 'dml-choice-label' }, t('route.engines')),
            h(Facts, { rows: [[t('route.paddle'), installed(engines.paddle)],
              ...(localLayout ? [[t('route.paddleVl'), installed(engines['paddle-vl'])], [t('route.lightOn'), installed(engines.lighton)]] : [])] }),
            // 配置把 modelDir 指向了上一版模型的目录（status.paddleVlModel 由 config.json 的哈希认出）：照用，写明怎么换成默认的 1.8。
            localLayout && engines['paddle-vl'] && status?.paddleVlModel === 'PaddleOCR-VL-1.6' ? h('p', { className: 'dml-hint', style: { marginTop: '6px' } }, t('route.paddleVlPrevious')) : null,
            localLayout && engines['paddle-vl'] && engines.lighton ? engineChoice() : null,
            h('p', { className: 'dml-hint', style: { marginTop: '6px' } }, localLayout ? tn('route.ocrEnginesHint', { idle: idleTime(status?.layoutIdleSeconds) }) : t('route.layoutIntel'))) : null),
        cloudOnly ? null : h('div', { className: 'dml-group' }, field('router.slowSeconds', t('route.slow'), t('route.slowHint'))),
        capabilities.screen !== false ? h(Group, { title: t('route.screen') },
          toggle('look.screen.enabled', t('route.screenToggle'), t('route.screenToggleHint'), t('route.screen'))) : null,
        h(Group, { title: t('keyFile.title') },
          h('p', { className: 'dml-hint' }, t(windows ? 'keyFile.hintWindows' : 'keyFile.hint', { file: keyFile })),
          data.keysError ? h('p', { className: 'dml-hint', 'data-tone': 'error', role: 'alert' }, join([t('cloud.fileUnreadable', { file: keyFile, code: data.keysError }), t('keyFile.unreadableEffect')])) : null,
          ...data.keys.map(row => {
            const removing = removals.includes(row.name)
            const uses = t('route.keyUses', { uses: row.uses.map(use => t('route.use.' + use)).join(t('route.useJoin')) })
            const note = row.name === 'GEMINI_API_KEY' ? t('route.keyGemini') : row.name === 'MIMO_API_KEY' ? t('route.keyMimo') : ''
            const problem = keyErrors[row.name] ? t(keyErrors[row.name]) : serverErrors[row.name] ? serverErrors[row.name].message : undefined
            return h('div', { key: row.name, className: 'dml-key' },
              h(ui.SettingsSecretField, { id: 'dml-key-' + row.name, label: row.name, hint: [uses + t('route.sentenceEnd'), note, removing ? t('route.keyRemoving') : ''].filter(Boolean).join(t('route.sentenceJoin')),
                text: keys[row.name] ?? '', disabled: saving || removing || Boolean(data.keysError), configured: row.configured,
                stateLabel: t(data.keysError ? 'cloud.state.unavailable' : row.configured ? 'route.keySet' : 'route.keyUnset'),
                onEdit: text => { setKeys(current => ({ ...current, [row.name]: text })); setServerErrors(current => { const { [row.name]: _, ...rest } = current; return rest }); setNotice(undefined) } }),
              problem ? h('p', { className: 'dml-key-error', role: 'alert' }, problem) : null,
              row.configured ? h('div', { className: 'dml-key-actions' }, h(ui.Button, { size: 'sm', variant: 'ghost', disabled: saving,
                onClick: () => { setRemovals(current => (removing ? current.filter(name => name !== row.name) : [...current, row.name])); setKeys(current => { const { [row.name]: _, ...rest } = current; return rest }) } }, t(removing ? 'route.keyKeep' : 'route.keyRemove'))) : null)
          })),
        h('div', { className: 'dml-group' }, toggle('offlineOnly', t('route.offline'), t(cloudOnly ? 'route.offlineHintCloudOnly' : 'route.offlineHint'))))

      const today = status?.usage?.days?.[0]
      const budget = h('div', { className: 'dml-panel', role: 'tabpanel', id: 'dml-panel-budget', 'aria-labelledby': 'dml-tab-budget', hidden: tab !== 'budget' },
        h(Group, { title: t('budget.today', { zone: values['cloud.timeZone'] }) },
          h(Facts, { rows: [
            [t('budget.cost'), today?.yuan === null ? t('budget.broken') : t('budget.costValue', { used: (today?.yuan ?? 0).toFixed(2), max: String(values['cloud.maxCostPerDay']) })],
            [t('budget.minutes'), today?.minutes === null ? t('budget.broken') : t('budget.minutesValue', { used: String(Math.round((today?.minutes ?? 0) * 10) / 10), max: String(values['cloud.maxMinutesPerDay']) })],
            [t('budget.archive'), t('budget.archiveValue', { used: String(status?.usage?.archive ?? 0), max: String(values['web.archive.maxPerDay']) })],
          ] }),
          h('p', { className: 'dml-hint' }, t(cloudOnly ? 'budget.todayHintCloudOnly' : 'budget.todayHint'))),
        h(Group, { title: t('budget.limits') },
          h('div', null,
            field('cloud.maxCostPerDay', t('budget.maxCost'), t('budget.maxCostHint')),
            field('cloud.maxMinutesPerDay', t('budget.maxMinutes'), t('budget.maxMinutesHint')),
            field('web.archive.maxPerDay', t('budget.maxArchive'), ''),
            field('cloud.timeZone', t('budget.zone'), t('budget.zoneHint')))),
        h(Group, { title: t('budget.week') },
          h('table', { className: 'dml-table' },
            h('thead', null, h('tr', null, h('th', null, t('budget.date')), h('th', null, t('budget.weekMinutes')), h('th', null, t('budget.weekCost')))),
            h('tbody', null, (status?.usage?.days ?? []).map(day => h('tr', { key: day.date },
              h('td', null, day.date.slice(5)),
              h('td', null, day.minutes === null ? t('budget.broken') : t('budget.minutesCell', { n: String(Math.round(day.minutes * 10) / 10) })),
              h('td', null, day.yuan === null ? '—' : '¥' + day.yuan.toFixed(2)))))),
          h('p', { className: 'dml-hint' }, t('budget.weekHint', { dir: display(pathUnder(status?.dataDir, 'cache', 'usage'), home) }))))

      const cookieRows = (status?.cookies ?? []).map(cookie => [cookie.file, cookie.hosts.join('、'), cookie.exists])
      /** 「视频下载的 Cookie」一组：浏览器按检测顺序一行一个，写检查结果，下载时使用的那一个写明；副本文件、交给 yt-dlp 的浏览器名各一行；未设置时写怎么设置。 */
      const downloadGroup = () => {
        const source = status?.download, state = check => t('web.downloadState.' + check.state)
        const rows = source?.kind === 'browser' ? source.checks.map((check, index) => [check.label, index === source.chosen ? t('web.downloadUsed', { state: state(check) }) : state(check)])
          : source?.kind === 'file' ? [[h(Fragment, null, h('div', null, t('web.downloadFile')), h('div', { className: 'dml-mono' }, display(source.file, home))), t(source.exists ? 'web.cookieExists' : 'web.cookieMissing')]]
            : source?.kind === 'yt-dlp' ? [[source.value, t('web.downloadYtDlp')]] : []
        return h(Group, { title: t('web.download') },
          rows.length ? h(Facts, { rows }) : null,
          source?.kind === 'browser' ? h(Fragment, null, h('p', { className: 'dml-hint' }, t('web.downloadOrder')), h('p', { className: 'dml-hint' }, t('web.downloadAccess'))) : null,
          source?.kind === 'none' ? h('p', { className: 'dml-hint' }, t('web.downloadNone')) : null)
      }
      /** 「微博、小红书」一组：开关、风险声明、两个网站（右边写 Cookie 副本配置了没有）、每分钟读取上限。开关关着时下面变灰、不能改；
       * 打开后选了的网站没配置 Cookie 副本时，多一句怎么登记。 */
      const socialGroup = () => {
        const off = value('web.social.enabled') !== true, sitesPath = 'web.social.sites', chosen = value(sitesPath) ?? []
        // 旧宿主只给 cookies。新版以宿主提供的状态为准，缺少的行不参与本次编辑。
        const legacySites = () => ['weibo', 'xiaohongshu'].map(site => {
          const page = site === 'weibo' ? 'm.weibo.cn' : 'www.xiaohongshu.com'
          const covers = domain => {
            const host = String(domain).toLowerCase().replace(/\.$/, '')
            return page === host || page.endsWith('.' + host)
          }
          const copy = status?.cookies?.find(item => item.hosts.some(covers))
          return { site, host: copy?.hosts.find(covers) ?? page.slice(page.indexOf('.') + 1),
            state: !copy ? 'Unconfigured' : copy.exists ? 'Configured' : 'Missing' }
        })
        const rows = (status?.social ?? legacySites()).map(item => ({ ...item, selected: chosen.includes(item.site) }))
        const lacking = !off && rows.some(row => row.selected && row.state !== 'Configured')
        const problem = overridden.includes(sitesPath) ? t('invalid.overridden') : fieldError(sitesPath)
        return h(Group, { title: t('web.social') },
          toggle('web.social.enabled', t('web.socialToggle'), t('web.socialToggleHint')),
          h('p', { className: 'dml-hint', 'data-tone': 'warn' }, t('web.socialRisk')),
          // 开关这一项的保存错误（比如 MCP 安装包太旧）：开关本身不显示字段错误，写在风险声明下面。
          fieldError('web.social.enabled') ? h('p', { className: 'dml-hint', 'data-tone': 'error', role: 'alert' }, fieldError('web.social.enabled')) : null,
          h('div', { className: off ? 'dml-social dml-inactive' : 'dml-social', role: 'group', 'aria-label': t('web.socialSites') },
            rows.map(row => h('div', { key: row.site, className: 'dml-social-row' },
              h(ui.Checkbox, { checked: row.selected, label: t('web.site.' + row.site), disabled: off || locked(sitesPath),
                onChange: checked => edit(sitesPath, checked ? [...new Set([...chosen, row.site])] : chosen.filter(site => site !== row.site)) }),
              h('span', { className: 'dml-social-state', 'data-tone': !off && row.selected && row.state !== 'Configured' ? 'warn' : undefined },
                t('web.social' + row.state, { host: row.host }))))),
          problem ? h('p', { className: 'dml-hint', 'data-tone': overridden.includes(sitesPath) ? undefined : 'error', role: overridden.includes(sitesPath) ? undefined : 'alert' }, problem) : null,
          lacking ? h('p', { className: 'dml-hint' }, t('web.socialRegister', { dir: display(pathUnder(status?.dataDir, 'private', ''), home) })) : null,
          h('p', { className: off ? 'dml-hint dml-inactive' : 'dml-hint' }, t('web.socialXhs')),
          h('div', { className: off ? 'dml-inactive' : undefined }, field('web.social.maxPerMinute', t('web.socialRate'), t('web.socialRateHint'), off)))
      }
      const web = h('div', { className: 'dml-panel', role: 'tabpanel', id: 'dml-panel-web', 'aria-labelledby': 'dml-tab-web', hidden: tab !== 'web' },
        h('div', { className: 'dml-group' }, toggle('web.archive.enabled', t('web.archive'), t('web.archiveHint'))),
        h(Group, { title: t('web.cookies') },
          cookieRows.length ? h(Facts, { rows: cookieRows.map(([file, use, exists]) => [h(Fragment, null, h('div', null, use), h('div', { className: 'dml-mono' }, display(file, home))), t(exists ? 'web.cookieExists' : 'web.cookieMissing')]) }) : null,
          !(status?.cookies ?? []).length ? h('p', { className: 'dml-hint' }, t('web.cookiesEmpty', { dir: display(pathUnder(status?.dataDir, 'private', ''), home) })) : null,
          h('p', { className: 'dml-hint' }, t('web.cookiesHint'))),
        socialGroup(),
        downloadGroup(),
        h(Group, { title: t('web.sources') },
          status?.sources ? h(Facts, { rows: [[h('div', { className: 'dml-mono' }, display(status.sources.file, home)), status.sources.count ? t('web.sourcesCount', { count: String(status.sources.count) }) : t('web.sourcesEmpty')]] }) : null,
          h('p', { className: 'dml-hint' }, t('web.sourcesHint')),
          canOpen && status?.sources?.count ? h('div', { className: 'dml-key-actions' }, h(ui.Button, { size: 'sm', variant: 'outline', onClick: () => { void action('open', { file: 'sources' }) } }, t('web.sourcesOpen'))) : null),
        h(Group, { title: t('web.ego') },
          h('p', { className: 'dml-hint' }, (status?.ego ?? []).length ? t('web.egoSites', { sites: status.ego.join('、') }) : t('web.egoNone')),
          h('p', { className: 'dml-hint' }, t('web.egoUnavailable'))),
        h(Group, { title: t('web.chrome') },
          h('div', null,
            field('web.chrome.path', t('web.chromePath'), t('web.chromePathHint')),
            field('web.chrome.maxBrowsers', t('web.browsers'), t('web.browsersHint')),
            field('web.chrome.pageTimeoutSeconds', t('web.timeout'), ''),
            field('web.cacheMinutes', t('web.cacheMinutes'), ''),
            field('web.allowedPorts', t('web.ports'), t('web.portsHint'))),
          toggle('web.allowFakeIpRange', t('web.fakeIp'), t('web.fakeIpHint'))))

      const applied = notice?.kind === 'saved' ? [(notice.restored ? t('page.restored') : t('page.saved')) + t('route.sentenceEnd'),
        notice.applied?.dsh === 'now' ? t('page.applied.now') : notice.applied?.dsh === 'after_jobs' ? t('page.applied.after_jobs') : '',
        notice.changed ? t('page.applied.mcp') : '', notice.applied?.keys || notice.applied?.dshKeys ? t('page.applied.keys') : '', data.statusWarning ? t('page.statusWarning') : ''].filter(Boolean).join(t('route.sentenceJoin')) : ''
      return h('div', { className: 'dml-page' },
        h('div', null,
          status?.environment ? h('p', { className: 'dml-hint' }, (network => windows ? t('page.statusNetwork', { network }) : t('page.status', { power: t(status.environment.power === 'battery' ? 'page.power.battery' : 'page.power.ac'), network }))(t(status.environment.online === null ? 'page.localOnly' : status.environment.online ? 'page.online' : 'page.offline'))) : null,
          h('p', { className: 'dml-hint' }, t('page.file', { file: display(data.file, home) }))),
        data.ignoredFields?.length ? h('div', { className: 'dml-banner', role: 'alert' }, t('page.ignored', { fields: data.ignoredFields.join(t('page.fieldSeparator')) })) : null,
        notice?.kind === 'conflict' ? h('div', { className: 'dml-banner', role: 'alert' }, t('page.conflict'),
          h('div', { className: 'dml-banner-actions' }, reloadButton,
            h(ui.Button, { size: 'sm', variant: 'outline', onClick: () => { void save(true) } }, t('page.overwrite')))) : null,
        applied ? h('div', { className: 'dml-banner', role: 'status' }, applied) : null,
        h(ui.SegmentedTabs, { className: 'dml-tabs', label: t('tab.label'), value: tab, onChange: setTab,
          items: ['route', 'budget', 'web'].map(id => ({ value: id, label: t(id === 'route' && cloudOnly ? 'tab.routeCloud' : 'tab.' + id), id: 'dml-tab-' + id, panelId: 'dml-panel-' + id })) }),
        h(ui.SettingsForm, {
          labels: { unavailable: t('form.unavailable'), readOnly: t('form.readOnly'), saveFailed: t('form.saveFailed', { message: notice?.kind === 'failed' ? notice.message : '' }), save: t('form.save'), saving: t('form.saving') },
          state: { available: true, writable: true, dirty, invalid, saving, failed: notice?.kind === 'failed' },
          onSave: () => { void save(false) }, onDiscard: reset,
        }, route, budget, web))
    }

    function ConfigEntry(props) {
      return props.view === 'summary' ? props.t('plugin.summary') : h(ConfigPage, props)
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), `${PACKAGE}: dictionaries`)
        ctx.effect(() => {
          const style = document.createElement('style')
          style.dataset.plugin = PACKAGE
          style.textContent = CSS
          document.head.appendChild(style)
          return () => { style.remove() }
        }, `${PACKAGE}: styles`)
        ctx.slots.inject('tool.call.toolview', function* () {
          for (const key of TOOLS) yield ctx.slots.register({ name: 'tool.call.toolview', key, locale: NS }, LookCard)
        })
        ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({ name: 'plugins.bundle.config', key: PACKAGE, locale: NS }, ConfigEntry))
      },
    }
  },
})
