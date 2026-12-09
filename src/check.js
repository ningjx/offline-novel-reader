
'use strict';
/* ============================================================================
   离线小说阅读器 — 应用脚本（单文件模块化）
   架构分层（自底向上）:
     utils           通用工具 / EventBus(观察者)
     storage         StorageAdapter 接口 + IndexedDB / localStorage 两套实现（存储层）
     worker          Web Worker 线程池（多线程章节切分）
     data            DataManager（数据仓库: 书籍/章节/进度 CRUD）
     tts             语音朗读服务（浏览器原生 SpeechSynthesis）
     reader          LineBreaker + Pager 分页排版引擎 + Reader 阅读控制器
     backup          备份导出 / 导入（迁移）
     app             App 门面（Facade）：组装以上模块 + 绑定 UI 事件
   ========================================================================== */

/* ---------- 0. 工具函数 utils ---------- */
const $  = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

function debounce(fn, ms) {
  let t = 0;
  return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}

/** 数字简写（跟随界面语言：中文 万/亿，英文 K/M） */
function fmtNum(n) { return I18N.fmt(n); }

function nowStamp() { return new Date().toISOString(); }

/** 稳定性好的字符串 FNV-1a 哈希（用于生成书籍 ID，可复现，用于去重检测） */
function fnv1a(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
  }
  return h.toString(16);
}

function downloadBlob(filename, blob) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(url); a.remove(); }, 1500);
}

/* ---------- Toast 通知（同一时间只保留一条，固定居中位置，避免多次叠加错位） ---------- */
function toast(msg, isErr = false, ms = 2600) {
  const host = $('#toasts');
  host.textContent = '';
  const box = document.createElement('div');
  box.className = 'toast' + (isErr ? ' err' : '');
  box.textContent = msg;
  host.appendChild(box);
  box._timer = setTimeout(() => box.remove(), ms);
}

/** 通用确认框 → Promise<boolean> */
function confirmDialog({ title = I18N.t('cfTitle'), message = '', okText = I18N.t('ok'), danger = false }) {
  return new Promise(resolve => {
    $('#cf-title').textContent = title;
    $('#cf-message').innerHTML = message;
    const ok = $('#cf-ok');
    ok.textContent = okText;
    ok.className = 'btn ' + (danger ? 'danger' : 'primary');
    const close = val => {
      $('#dlg-confirm').style.display = 'none';
      ok.onclick = null; $('#cf-cancel').onclick = null;
      $('#dlg-confirm').querySelectorAll('[data-close]').forEach(b => b.onclick = null);
      resolve(val);
    };
    ok.onclick = () => close(true);
    $('#cf-cancel').onclick = () => close(false);
    $('#dlg-confirm').querySelectorAll('[data-close]').forEach(b => b.onclick = () => close(false));
    $('#dlg-confirm').style.display = 'flex';
  });
}

/** 进度覆盖层：show 返回 {set(v), setSub(s), done()} */
function progressUI() {
  const wrap = $('#progress-overlay');
  const fill = $('#prog-fill'), pct = $('#prog-pct'), sub = $('#prog-sub'), title = $('#prog-title');
  return {
    show(t) {
      title.textContent = t; fill.style.width = '0%'; pct.textContent = '0%';
      sub.textContent = ''; wrap.classList.add('show');
    },
    set(v) {
      const p = Math.max(0, Math.min(100, Math.round(v * 100)));
      fill.style.width = p + '%'; pct.textContent = p + '%';
    },
    setSub(s) { sub.textContent = s; },
    done() { wrap.classList.remove('show'); },
  };
}

/** 弹窗开关通用绑定 */
function bindModal(modal, openBtn) {
  if (openBtn) openBtn.onclick = () => { modal.style.display = 'flex'; };
  modal.querySelectorAll('[data-close]').forEach(b => {
    b.onclick = () => { modal.style.display = 'none'; };
  });
  modal.addEventListener('mousedown', e => {
    if (e.target === modal) modal.style.display = 'none';
  });
}

/* ---------- 0.5 国际化 I18n（中 / EN 界面切换，由 App 门面驱动） ----------
 *  用法: I18N.t(key, {param}) 取当前语言文案，{param} 做占位替换；
 *  I18N.applyStatic() 把 [data-i18n] / [data-i18n-ph] / [data-i18n-title] / [data-i18n-html]
 *  的静态文案一次性应用到 DOM（切换语言后重跑即可）。 */
const I18N_LANGS = {
  zh: {
    // 通用 / 标题
    appTitle: '离线小说阅读器',
    appName: '离线小说阅读器',
    untitled: '未命名小说',
    bookCover: '书',
    cancel: '取消',
    ok: '确定',
    // 顶栏
    btnImport: '⬆ 导入小说',
    btnImportBook: '⬆ 导入书籍',
    btnExport: '导出备份',
    btnImpBack: '导入备份',
    impTitle: '导入 .txt / .md 小说文件（可多选）',
    pasteTitle: '粘贴文本导入',
    exportTitle: '导出全部书籍与阅读进度为备份文件',
    impBackTitle: '从备份文件恢复书籍与阅读进度',
    settingsTitle: '阅读设置',
    helpTitle: '帮助',
    langSwitch: '切换界面语言（中 / EN）',
    langMore: '切换界面语言\n（中 / EN）',
    moreTitle: '更多功能',
    // 侧栏
    searchPh: '搜索书名 / 作者…',
    dbInit: '数据库…',
    workerInit: '线程:—',
    stDbIdb: 'IndexedDB 已连接',
    stDbLs: '兼容存储(localStorage)',
    workerReady: '后台就绪',
    workerMain: '主线程',
    stWorker: '线程: {m}',
    // 空状态欢迎页
    welcomeHtml: '<b>欢迎使用离线小说阅读器</b>',
    emptyHintHtml: '点击「<b>导入小说</b>」选择 <b>.txt / .md</b> 文件开始阅读（自动识别 UTF-8 / GBK 编码）。',
    emptyMigrateHtml: '换设备时：旧设备点「<b>导出备份</b>」，新设备打开本页后点「<b>导入备份</b>」即可恢复全部书籍与阅读位置。',
    emptyOfflineHtml: '完全离线运行：书籍、进度和设置全部保存在浏览器本地（IndexedDB）。',
    // 阅读工具栏
    tocTitle: '目录',
    chapPrevTitle: '上一章',
    chapNextTitle: '下一章',
    ttsPlayTitle: '从当前页开始朗读（朗读中再点停止）',
    ttsRateTitle: '朗读语速',
    ttsVoiceTitle: '发音人',
    pagePrevTitle: '上一页 (←)',
    pageNextTitle: '下一页 (→)',
    percentTitle: '全书进度',
    noBook: '未打开书籍',
    stHint: '划选正文 → 朗读 / 复制 · 键盘 {prev} / {next} 翻页',
    stReading: '🔊 朗读中…',
    lastPage: '已是最后一页',
    firstPage: '已是第一页',
    lastChapter: '已是最后一章',
    firstChapter: '已是第一章',
    // 划词
    selSpeak: '朗读',
    selCopy: '复制',
    copied: '已复制',
    copyFail: '复制失败，请长按手动复制',
    noTts: '当前浏览器不支持语音合成(SpeechSynthesis)',
    speakingSel: '正在朗读选中文字…',
    bookFinished: '全书朗读完成',
    ttsResume: '已从上次停止处继续朗读',
    awakeTitle: '常亮时长',
    awakeNone: '默认',
    awakeM5: '5 分钟',
    awakeM30: '30 分钟',
    awakeH1: '1 小时',
    awakeH2: '2 小时',
    awakeH5: '5 小时',
    awakeNo: '当前浏览器不支持屏幕常亮，将在锁屏后熄屏',
    awakeFs: '已进入全屏以保持屏幕常亮，退出全屏后常亮停止',
    awakeExitFs: '已退出全屏，屏幕常亮停止',
    awakeFail: '无法保持屏幕常亮（需全屏模式或受支持环境）',
    // 粘贴导入
    pasteTitleH: '粘贴导入小说',
    pasteName: '书名',
    pasteNamePh: '必填',
    pasteBody: '正文（可粘贴大段文本，自动切分章节）',
    pasteTextPh: '把小说内容粘贴到这里…',
    pasteOk: '导入',
    pasteSource: '粘贴导入',
    needTitle: '请填写书名',
    needText: '正文不能为空',
    // 设置
    setTitle: '⚙ 阅读设置',
    setTheme: '主题', setFontSize: '字号', setFontWeight: '字重', setLineHeight: '行距', setFont: '字体',
    setPageWidth: '页宽',
    setPageTitle: '标签页标题',
    setPageTitlePh: '留空使用默认标题',
    setShortcuts: '快捷键（点击按键删除，＋ 添加）',
    kbPrev: '上一页', kbNext: '下一页', kbStart: '章首', kbEnd: '章末',
    kbAdd: '添加按键', kbReset: '恢复默认', kbCapture: '请按键…', kbEmpty: '未设置', kbRemove: '点击删除该按键',
    pinOn: '顶栏已固定（点击改为悬停显示）',
    pinOff: '顶栏自动隐藏（点击固定）',
    pinOnToast: '顶栏已固定',
    pinOffToast: '顶栏已取消固定：鼠标移到页面顶部才显示',
    setHitZone: '点击页面左右两侧边翻页',
    setIndent: '段落首行缩进两字符',
    setNote: '设置与阅读进度会自动保存到浏览器数据库；「导出备份」会包含全部书籍内容、进度和设置。',
    doneBtn: '完成',
    theme_light: '浅色', theme_sepia: '羊皮纸', theme_dark: '深色', theme_green: '护眼绿',
    font_serif: '宋体系 (衬线)', font_kai: '楷体系', font_sans: '黑体系 (无衬线)',
    fontGSerif: '宋体 / 衬线', fontGKai: '楷体 / 手写', fontGSans: '黑体 / 无衬线', fontGOther: '仿宋 / 其他',
    fontAuto: '自动（按系统默认）',
    fontCustom: '自定义字体…', fontCustomPh: '输入字体名，如 思源宋体',
    fontSample: '床前明月光，疑是地上霜。',
    imgFail: '图片加载失败',
    fontNotInstalled: '（本机未安装，浏览器会回退到默认字体）',
    // 帮助
    helpHtml: '<h4>快速上手</h4>' +
      '<p>「导入小说」选择本地 .txt / .md 文件（支持多选、UTF-8 与 GBK 编码）；也可以「粘贴导入」。</p>' +
      '<p>书籍与阅读位置保存在浏览器 IndexedDB 中，自动持久化，刷新不丢失。</p>' +
      '<h4>换设备迁移</h4>' +
      '<p>旧设备：<b>导出备份</b> → 得到 backup.json；新设备：打开本页面 → <b>导入备份</b> → 全部书籍 + 进度恢复。</p>' +
      '<h4>划选正文</h4>' +
      '<p>在正文中划选文字后，可以<b>朗读</b>或<b>复制</b>选中的文字。</p>' +
      '<h4>朗读</h4>' +
      '<p>使用浏览器原生语音合成；点击 ▶ 从当前页连续朗读，朗读到页尾自动翻页；可调节语速与发音人。</p>' +
      '<h4>快捷键与手势</h4>' +
      '<div class="key-row"><span><kbd>←</kbd> / <kbd>→</kbd> 或 <kbd>PageUp</kbd> / <kbd>PageDown</kbd></span><span>上一页 / 下一页</span></div>' +
      '<div class="key-row"><span><kbd>Home</kbd> / <kbd>End</kbd></span><span>章首 / 章末</span></div>' +
      '<div class="key-row"><span>移动端：左右滑动</span><span>翻页</span></div>' +
      '<div class="key-row"><span>「☰」按钮</span><span>打开 / 收起书库</span></div>' +
      '<div class="key-row"><span>长按 / 划选文字</span><span>朗读、复制</span></div>' +
      '<div class="key-row"><span><kbd>📌</kbd></span><span>固定 / 自动隐藏顶栏</span></div>' +
      '<p class="muted-text">快捷键与标签页标题可在「阅读设置」中自定义。</p>' +
      '<h4>性能说明</h4>' +
      '<p>章节切分在后台 Web Worker 线程异步执行（多线程），主界面不卡顿；分页排版采用测量分页，翻页流畅。</p>',
    // 确认框 / 进度
    cfTitle: '确认',
    progDefault: '处理中…',
    // 书库
    metaChap: '{n} 章', metaChars: '{n} 字',
    metaRead: '读到 {p}%', metaUnread: '未开始',
    delBookTitle: '删除这本书',
    listEmptySearch: '没有匹配的书籍',
    listEmptyHtml: '书库为空<br>点击右上角「导入小说」开始',
    deleteTitle: '删除书籍',
    deleteMsgHtml: '确定删除《{title}》？<br><span class="muted-text">章节内容与阅读进度将一并删除，且无法撤销。</span>',
    deleteOk: '删除',
    deletedMsg: '已删除《{title}》',
    bookMissing: '书籍不存在',
    timeAgoJust: '刚刚',
    timeAgoMin: '{n} 分钟前',
    timeAgoHour: '{n} 小时前',
    timeAgoDay: '{n} 天前',
    // 导入
    noTxtFiles: '请选择 .txt 或 .md 文本文件',
    importing: '正在导入 ({a}/{b})',
    importFail: '导入「{name}」失败: {msg}',
    dupTitle: '检测到重复书籍',
    dupMsgHtml: '《{title}》已存在于书库（内容相同）。<br>重新导入将<b>更新章节内容并重置阅读进度</b>。是否继续？',
    dupOk: '重新导入',
    reimported: '已重新导入《{title}》',
    imported: '导入成功：《{title}》',
    // 数据层
    progSplit: '正在切分章节…',
    progWorker: '后台线程处理中',
    progOrganize: '整理章节…',
    progWrite: '正在写入数据库…',
    workerErr: 'Worker 异常: {msg}',
    // 备份
    progCollect: '正在收集数据…',
    progReadDb: '读取数据库',
    progPackJson: '正在打包 JSON',
    progOverwrite: '正在覆盖导入…',
    progMerge: '正在合并导入…',
    progBooks: '共 {n} 本书',
    errBackupJson: '备份文件不是有效的 JSON',
    errBackupSchema: '不是本阅读器生成的备份文件（schema 不匹配）',
    exportedMsg: '已导出备份 {name}<br>{books} 本书 · {chapters} 章 · 共 {chars} 字',
    exportFail: '导出备份失败: {msg}',
    importTitle: '导入备份',
    bkFileHtml: '备份文件：<b>{name}</b><br>',
    bkTimeHtml: '导出时间：{t}<br>',
    bkContainsHtml: '包含：<b>{books}</b> 本书、<b>{chapters}</b> 章、<b>{positions}</b> 条阅读进度<br><br>',
    bkCharsHtml: '总字数约 <b>{chars}</b><br><br>',
    bkMergeHtml: '<b>合并</b>：保留当前设备已有书籍，仅添加备份中不重复的内容与进度。<br>',
    bkOverwriteHtml: '<b>覆盖</b>：清空当前设备全部数据，完整恢复备份内容（推荐在新设备上使用）。',
    mergeOk: '合并导入',
    overwriteExtra: '覆盖导入（清空现有数据）',
    confirmOverwriteTitle: '确认覆盖',
    confirmOverwriteMsgHtml: '覆盖将<b>清空当前设备上所有书籍、进度与设置</b>，并恢复为备份中的内容。确定继续吗？',
    confirmOverwriteOk: '确认覆盖',
    importDone: '导入完成：新增 {books} 本 · {chapters} 章 · {positions} 条进度 · 跳过 {skipped} 项',
    importFail: '导入备份失败: {msg}',
    // 存储 / 异常
    noStorage: '浏览器无可用存储（IndexedDB/localStorage 均不可用），无法使用本应用',
    storageFull: 'localStorage 容量不足：{msg}（建议改用支持 IndexedDB 的浏览器）',
    runtimeError: '运行错误',
    errToast: '发生错误: {msg}',
    initFail: '初始化失败: {msg}',
    defaultVoice: '默认发音人',
  },
  en: {
    appTitle: 'Offline Novel Reader',
    appName: 'Offline Novel Reader',
    untitled: 'Untitled novel',
    bookCover: 'Book',
    cancel: 'Cancel',
    ok: 'OK',
    btnImport: '⬆ Import',
    btnImportBook: '⬆ Import books',
    btnExport: 'Export backup',
    btnImpBack: 'Import backup',
    impTitle: 'Import .txt / .md novel files (multi-select)',
    pasteTitle: 'Paste text to import',
    exportTitle: 'Export all books & reading progress as a backup file',
    impBackTitle: 'Restore books & progress from a backup file',
    settingsTitle: 'Reader settings',
    helpTitle: 'Help',
    langSwitch: 'Switch UI language (English / 中文)',
    langMore: 'Switch UI language\n(English / 中文)',
    moreTitle: 'More',
    searchPh: 'Search title / author…',
    dbInit: 'Database…',
    workerInit: 'Thread:—',
    stDbIdb: 'IndexedDB connected',
    stDbLs: 'Fallback storage (localStorage)',
    workerReady: 'worker ready',
    workerMain: 'main thread',
    stWorker: 'Thread: {m}',
    welcomeHtml: '<b>Welcome to the Offline Novel Reader</b>',
    emptyHintHtml: 'Click <b>Import</b> and choose <b>.txt / .md</b> files to start reading (UTF-8 / GBK auto-detected).',
    emptyMigrateHtml: 'Moving devices: click <b>Export backup</b> on the old device, then open this page on the new one and click <b>Import backup</b> to restore everything.',
    emptyOfflineHtml: 'Fully offline: books, progress and settings all live in your browser (IndexedDB).',
    tocTitle: 'Table of contents',
    chapPrevTitle: 'Previous chapter',
    chapNextTitle: 'Next chapter',
    ttsPlayTitle: 'Read aloud from this page (tap again to stop)',
    ttsRateTitle: 'Reading speed',
    ttsVoiceTitle: 'Voice',
    pagePrevTitle: 'Previous page (←)',
    pageNextTitle: 'Next page (→)',
    percentTitle: 'Whole-book progress',
    noBook: 'No book open',
    stHint: 'Select text → speak / copy · {prev} / {next} keys turn pages',
    stReading: '🔊 Reading…',
    lastPage: 'This is the last page',
    firstPage: 'This is the first page',
    lastChapter: 'This is the last chapter',
    firstChapter: 'This is the first chapter',
    selSpeak: 'Speak',
    selCopy: 'Copy',
    copied: 'Copied',
    copyFail: 'Copy failed, long-press to copy manually',
    noTts: 'Speech synthesis is not supported in this browser',
    speakingSel: 'Reading selected text…',
    bookFinished: 'Finished reading the book',
    ttsResume: 'Resumed from where you stopped',
    awakeTitle: 'Wake screen',
    awakeNone: 'Default',
    awakeM5: '5 minutes',
    awakeM30: '30 minutes',
    awakeH1: '1 hour',
    awakeH2: '2 hours',
    awakeH5: '5 hours',
    awakeNo: 'Screen wake lock is not supported here; the screen may sleep when locked',
    awakeFs: 'Entered fullscreen to keep the screen awake; it stops after exiting fullscreen',
    awakeExitFs: 'Exited fullscreen, screen awake stopped',
    awakeFail: 'Cannot keep the screen awake (needs fullscreen or a supported environment)',
    pasteTitleH: 'Paste-import a novel',
    pasteName: 'Title',
    pasteNamePh: 'required',
    pasteBody: 'Body (paste freely; chapters are split automatically)',
    pasteTextPh: 'Paste the novel text here…',
    pasteOk: 'Import',
    pasteSource: 'Pasted text',
    needTitle: 'Please enter a title',
    needText: 'The text must not be empty',
    setTitle: '⚙ Reader settings',
    setTheme: 'Theme', setFontSize: 'Font size', setFontWeight: 'Font weight', setLineHeight: 'Line height', setFont: 'Font',
    setPageWidth: 'Page width',
    setPageTitle: 'Browser tab title',
    setPageTitlePh: 'Leave empty for the default title',
    setShortcuts: 'Shortcuts (click a key to remove, + to add)',
    kbPrev: 'Previous page', kbNext: 'Next page', kbStart: 'Chapter start', kbEnd: 'Chapter end',
    kbAdd: 'Add key', kbReset: 'Reset', kbCapture: 'Press a key…', kbEmpty: 'unset', kbRemove: 'Click to remove this key',
    pinOn: 'Toolbar pinned (click to auto-hide)',
    pinOff: 'Toolbar auto-hides (click to pin)',
    pinOnToast: 'Toolbar pinned',
    pinOffToast: 'Toolbar unpinned: hover near the top of the page to show it',
    setHitZone: 'Tap left/right edges of the page to turn pages',
    setIndent: 'Indent the first line of each paragraph',
    setNote: 'Settings & progress are saved to the browser database automatically; "Export backup" includes all books, progress and settings.',
    doneBtn: 'Done',
    theme_light: 'Light', theme_sepia: 'Sepia', theme_dark: 'Dark', theme_green: 'Green',
    font_serif: 'Serif (song)', font_kai: 'Kai', font_sans: 'Sans (hei)',
    fontGSerif: 'Serif', fontGKai: 'Kai / handwriting', fontGSans: 'Sans-serif', fontGOther: 'Fangsong / others',
    fontAuto: 'Auto (system default)',
    fontCustom: 'Custom font…', fontCustomPh: 'Font name, e.g. Noto Serif SC',
    fontSample: 'The quick brown fox jumps over the lazy dog.',
    imgFail: 'Image failed to load',
    fontNotInstalled: ' (not installed — the browser falls back)',
    helpHtml: '<h4>Quick start</h4>' +
      '<p>Click <b>Import</b> and pick local .txt / .md files (multi-select, UTF-8 & GBK supported); you can also <b>paste text</b>.</p>' +
      '<p>Books and reading positions are stored in the browser IndexedDB automatically and survive refreshes.</p>' +
      '<h4>Moving devices</h4>' +
      '<p>Old device: <b>Export backup</b> → get backup.json; new device: open this page → <b>Import backup</b> → all books + progress restored.</p>' +
      '<h4>Select text</h4>' +
      '<p>Select text in the reader to <b>Speak</b> it or <b>Copy</b> it to the clipboard.</p>' +
      '<h4>Text-to-speech</h4>' +
      '<p>Uses the browser native speech synthesis; click ▶ to read continuously from the current page with automatic page turns; adjust speed and voice.</p>' +
      '<h4>Shortcuts & gestures</h4>' +
      '<div class="key-row"><span><kbd>←</kbd> / <kbd>→</kbd> or <kbd>PageUp</kbd> / <kbd>PageDown</kbd></span><span>Previous / next page</span></div>' +
      '<div class="key-row"><span><kbd>Home</kbd> / <kbd>End</kbd></span><span>Chapter start / end</span></div>' +
      '<div class="key-row"><span>Mobile: swipe left / right</span><span>Turn pages</span></div>' +
      '<div class="key-row"><span>«☰» button</span><span>Open / close the library</span></div>' +
      '<div class="key-row"><span>Select text</span><span>Speak, copy</span></div>' +
      '<div class="key-row"><span><kbd>📌</kbd></span><span>Pin / auto-hide the toolbar</span></div>' +
      '<p class="muted-text">Shortcuts and the browser tab title can be customized in Reader settings.</p>' +
      '<h4>Performance</h4>' +
      '<p>Chapter splitting runs asynchronously on a background Web Worker thread (multithreading), so the UI stays smooth; pagination is measured for fluid page turns.</p>',
    cfTitle: 'Confirm',
    progDefault: 'Working…',
    metaChap: '{n} ch', metaChars: '{n} chars',
    metaRead: 'Read {p}%', metaUnread: 'Not started',
    delBookTitle: 'Delete this book',
    listEmptySearch: 'No matching books',
    listEmptyHtml: 'The library is empty<br>Click "Import" in the top-right to start',
    deleteTitle: 'Delete book',
    deleteMsgHtml: 'Delete "{title}"?<br><span class="muted-text">Chapters and progress will be removed permanently. This cannot be undone.</span>',
    deleteOk: 'Delete',
    deletedMsg: 'Deleted "{title}"',
    bookMissing: 'Book not found',
    timeAgoJust: 'just now',
    timeAgoMin: '{n} min ago',
    timeAgoHour: '{n} h ago',
    timeAgoDay: '{n} d ago',
    noTxtFiles: 'Please choose .txt or .md text files',
    importing: 'Importing ({a}/{b})',
    importFail: 'Failed to import "{name}": {msg}',
    dupTitle: 'Duplicate book detected',
    dupMsgHtml: '"{title}" is already in your library (identical content).<br>Re-importing will <b>update the chapters and reset reading progress</b>. Continue?',
    dupOk: 'Re-import',
    reimported: 'Re-imported "{title}"',
    imported: 'Imported "{title}"',
    progSplit: 'Splitting chapters…',
    progWorker: 'Working in a background thread',
    progOrganize: 'Organizing chapters…',
    progWrite: 'Saving to database…',
    workerErr: 'Worker error: {msg}',
    progCollect: 'Collecting data…',
    progReadDb: 'Reading database',
    progPackJson: 'Packing JSON',
    progOverwrite: 'Overwriting…',
    progMerge: 'Merging…',
    progBooks: '{n} books total',
    errBackupJson: 'The backup file is not valid JSON',
    errBackupSchema: 'Not a backup from this reader (schema mismatch)',
    exportedMsg: 'Backup saved: {name}<br>{books} books · {chapters} chapters · {chars} chars total',
    exportFail: 'Export failed: {msg}',
    importTitle: 'Import backup',
    bkFileHtml: 'File: <b>{name}</b><br>',
    bkTimeHtml: 'Exported: {t}<br>',
    bkContainsHtml: 'Contains: <b>{books}</b> books, <b>{chapters}</b> chapters, <b>{positions}</b> positions<br><br>',
    bkCharsHtml: 'About <b>{chars}</b> chars total<br><br>',
    bkMergeHtml: '<b>Merge</b>: keep this device\'s books; only add non-duplicate content & progress.<br>',
    bkOverwriteHtml: '<b>Overwrite</b>: clear all local data and fully restore the backup (recommended on a new device).',
    mergeOk: 'Merge import',
    overwriteExtra: 'Overwrite (clear current data)',
    confirmOverwriteTitle: 'Confirm overwrite',
    confirmOverwriteMsgHtml: 'Overwriting will <b>clear all books, progress and settings</b> on this device and restore the backup content. Continue?',
    confirmOverwriteOk: 'Overwrite',
    importDone: 'Import done: {books} books · {chapters} chapters · {positions} positions · {skipped} skipped',
    importFail: 'Import failed: {msg}',
    noStorage: 'No usable storage in this browser (IndexedDB/localStorage unavailable) — the app cannot run',
    storageFull: 'localStorage quota exceeded: {msg} (consider a browser with IndexedDB)',
    runtimeError: 'Runtime error',
    errToast: 'Error: {msg}',
    initFail: 'Init failed: {msg}',
    defaultVoice: 'Default voice',
  },
};

const I18N = {
  lang: 'zh',
  /** 取当前语言文案；缺失时回退中文，再缺失返回 key 本身 */
  t(key, params) {
    const table = I18N_LANGS[this.lang] || I18N_LANGS.zh;
    let s = table[key];
    if (s === undefined) s = I18N_LANGS.zh[key] ?? key;
    if (params) {
      for (const k of Object.keys(params)) {
        s = s.split('{' + k + '}').join(String(params[k]));
      }
    }
    return s;
  },
  /** 数字简写：中文 万/亿，英文 K/M */
  fmt(n) {
    if (n == null || isNaN(n)) return '0';
    const trimZero = s => (s.indexOf('.') >= 0 ? s.replace(/0+$/, '').replace(/\.$/, '') : s);
    if (this.lang === 'en') {
      if (n >= 1e6) return trimZero((n / 1e6).toFixed(2)) + 'M';
      if (n >= 1e3) return trimZero((n / 1e3).toFixed(1)) + 'K';
      return String(n);
    }
    if (n >= 1e8) return (n / 1e8).toFixed(2) + ' 亿';
    if (n >= 1e4) return (n / 1e4).toFixed(1) + ' 万';
    return String(n);
  },
  /** 把静态文案应用到 DOM（data-i18n / data-i18n-ph / data-i18n-title / data-i18n-html） */
  applyStatic() {
    document.documentElement.lang = this.lang === 'zh' ? 'zh-CN' : 'en';
    document.title = this.t('appTitle');
    for (const el of document.querySelectorAll('[data-i18n]')) el.textContent = this.t(el.dataset.i18n);
    for (const el of document.querySelectorAll('[data-i18n-ph]')) el.placeholder = this.t(el.dataset.i18nPh);
    for (const el of document.querySelectorAll('[data-i18n-title]')) el.title = this.t(el.dataset.i18nTitle);
    for (const el of document.querySelectorAll('[data-i18n-html]')) el.innerHTML = this.t(el.dataset.i18nHtml);
    // 语言切换按钮显示目标语言
    const btn = document.getElementById('btn-lang');
    if (btn) btn.textContent = this.lang === 'zh' ? '🌐 EN' : '🌐 中';
  },
};

/* ---------- 1. 事件总线 EventBus（观察者模式：模块间解耦） ---------- */
class EventBus {
  constructor() { this._map = new Map(); }
  on(event, fn) {
    if (!this._map.has(event)) this._map.set(event, []);
    this._map.get(event).push(fn);
    return () => this.off(event, fn);
  }
  off(event, fn) {
    const list = this._map.get(event);
    if (!list) return;
    const i = list.indexOf(fn);
    if (i >= 0) list.splice(i, 1);
  }
  emit(event, ...args) {
    const list = this._map.get(event);
    if (!list) return;
    for (const fn of [...list]) { try { fn(...args); } catch (e) { console.error('[EventBus]', event, e); } }
  }
}

/* ---------- 2. 存储层 Storage（抽象接口 + 两种实现） ----------
 *  接口: init / putBook / getBook / getAllBooks / deleteBook /
 *        putChapters / getChapters / deleteChapters /
 *        putPosition / getPosition / getSetting / setSetting / deleteSettings /
 *        exportAll / importAll / clearAll
 *  默认实现: IndexedDB（浏览器原生数据库，容量大、异步）
 *  降级实现: localStorage（某些受限浏览器环境，容量小，会提示）
 */
const RETIRED_SETTINGS = new Set(['customDict', 'selAction', 'showPhonetic']);

class IndexedDBAdapter {
  constructor() { this.name = 'novel_reader_db'; this.version = 1; this.db = null; }
  get mode() { return 'indexeddb'; }

  init() {
    return new Promise((resolve, reject) => {
      if (typeof indexedDB === 'undefined') return reject(new Error('no indexedDB'));
      const req = indexedDB.open(this.name, this.version);
      req.onupgradeneeded = e => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains('books'))     db.createObjectStore('books', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('chapters'))   db.createObjectStore('chapters', { keyPath: ['bookId', 'index'] });
        if (!db.objectStoreNames.contains('positions'))  db.createObjectStore('positions', { keyPath: 'bookId' });
        if (!db.objectStoreNames.contains('settings'))   db.createObjectStore('settings', { keyPath: 'key' });
      };
      req.onsuccess = () => { this.db = req.result; resolve(); };
      req.onerror    = () => reject(req.error || new Error('IndexedDB open failed'));
      req.onblocked  = () => reject(new Error('IndexedDB blocked by another tab'));
    });
  }
  _tx(store, mode) { return this.db.transaction(store, mode).objectStore(store); }
  _req(r) { return new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); }); }

  async putBook(book)    { await this._req(this._tx('books', 'readwrite').put(book)); }
  async getBook(id)      { return this._req(this._tx('books', 'readonly').get(id)); }
  async getAllBooks()    { return this._req(this._tx('books', 'readonly').getAll()); }
  async deleteBook(id) {
    const tx = this.db.transaction(['books', 'chapters', 'positions'], 'readwrite');
    tx.objectStore('books').delete(id);
    const range = IDBKeyRange.bound([id, 0], [id, Number.MAX_SAFE_INTEGER]);
    tx.objectStore('chapters').delete(range);
    tx.objectStore('positions').delete(id);
    await new Promise((res, rej) => { tx.oncomplete = res; tx.onerror = () => rej(tx.error); tx.onabort = () => rej(tx.error); });
  }

  async putChapters(bookId, chapters) {
    const store = this._tx('chapters', 'readwrite');
    for (const ch of chapters) await this._req(store.put(ch));
  }
  async getChapters(bookId) {
    const range = IDBKeyRange.bound([bookId, 0], [bookId, Number.MAX_SAFE_INTEGER]);
    const all = await this._req(this._tx('chapters', 'readonly').getAll(range));
    all.sort((a, b) => a.index - b.index);
    return all;
  }

  async putPosition(pos)   { await this._req(this._tx('positions', 'readwrite').put(pos)); }
  async getPosition(id)    { return this._req(this._tx('positions', 'readonly').get(id)); }

  async getSetting(key) {
    const row = await this._req(this._tx('settings', 'readonly').get(key));
    return row ? row.value : undefined;
  }
  async setSetting(key, value) {
    await this._req(this._tx('settings', 'readwrite').put({ key, value, updatedAt: nowStamp() }));
  }
  async deleteSettings(keys) {
    const tx = this.db.transaction('settings', 'readwrite');
    const store = tx.objectStore('settings');
    for (const key of keys) store.delete(key);
    await new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onabort = () => reject(tx.error);
    });
  }

  async exportAll() {
    const books = await this._req(this._tx('books', 'readonly').getAll());
    const chapters = [];
    for (const b of books) chapters.push({ bookId: b.id, items: await this.getChapters(b.id) });
    const positions = await this._req(this._tx('positions', 'readonly').getAll());
    const settings  = await this._req(this._tx('settings', 'readonly').getAll());
    return { books, chapters, positions, settings };
  }

  async importAll(data, mode) {
    const report = { books: 0, chapters: 0, positions: 0, settings: 0, skipped: 0 };
    if (mode === 'overwrite') await this.clearAll();
    // merge 模式下 localIds = 导入前已存在的书籍；只有这些书的内容才需要「跳过保留本地」
    const localIds = mode === 'merge' ? new Set((await this.getAllBooks()).map(b => b.id)) : new Set();
    for (const bk of data.books || []) {
      if (mode === 'merge' && localIds.has(bk.id)) { report.skipped++; continue; }
      await this.putBook(bk); report.books++;
    }
    for (const cg of data.chapters || []) {
      if (mode === 'merge' && localIds.has(cg.bookId)) { report.skipped += (cg.items || []).length; continue; }
      for (const ch of cg.items || []) { await this._req(this._tx('chapters', 'readwrite').put(ch)); report.chapters++; }
    }
    for (const p of data.positions || []) {
      if (mode === 'merge' && localIds.has(p.bookId)) { report.skipped++; continue; }
      await this.putPosition(p); report.positions++;
    }
    for (const s of data.settings || []) {
      if (mode === 'merge' && await this.getSetting(s.key) !== undefined) { report.skipped++; continue; }
      await this.setSetting(s.key, s.value); report.settings++;
    }
    return report;
  }

  async clearAll() {
    for (const store of ['books', 'chapters', 'positions', 'settings']) {
      await this._req(this._tx(store, 'readwrite').clear());
    }
  }
}

class LocalStorageAdapter {
  constructor() {
    this.P = 'nr1';
    try { this._test(); } catch (e) { throw new Error('localStorage unavailable'); }
  }
  get mode() { return 'localstorage'; }
  _test() { localStorage.setItem(this.P + ':t', '1'); localStorage.removeItem(this.P + ':t'); }
  _get(key, def) { try { const v = localStorage.getItem(key); return v == null ? def : JSON.parse(v); } catch { return def; } }
  _set(key, val) {
    try { localStorage.setItem(key, JSON.stringify(val)); }
    catch (e) { throw new Error(I18N.t('storageFull', { msg: e.message })); }
  }
  async init() {}
  async putBook(book) {
    const list = this._get(this.P + ':books', []);
    const i = list.findIndex(b => b.id === book.id);
    if (i >= 0) list[i] = book; else list.push(book);
    this._set(this.P + ':books', list);
  }
  async getBook(id) { return this._get(this.P + ':books', []).find(b => b.id === id) || null; }
  async getAllBooks() { return this._get(this.P + ':books', []); }
  async deleteBook(id) {
    this._set(this.P + ':books', this._get(this.P + ':books', []).filter(b => b.id !== id));
    localStorage.removeItem(`${this.P}:ch:${id}`);
    localStorage.removeItem(`${this.P}:pos:${id}`);
  }
  async putChapters(bookId, chapters) {
    const existing = this._get(`${this.P}:ch:${bookId}`, []);
    const map = new Map(existing.map(c => [c.index, c]));
    for (const ch of chapters) map.set(ch.index, ch);
    this._set(`${this.P}:ch:${bookId}`, [...map.values()].sort((a, b) => a.index - b.index));
  }
  async getChapters(bookId) { return this._get(`${this.P}:ch:${bookId}`, []); }
  async putPosition(pos)    { this._set(`${this.P}:pos:${pos.bookId}`, pos); }
  async getPosition(id)     { return this._get(`${this.P}:pos:${id}`, null); }
  async getSetting(key)     { const all = this._get(this.P + ':settings', {}); return all[key]; }
  async setSetting(key, value) {
    const all = this._get(this.P + ':settings', {});
    all[key] = value; this._set(this.P + ':settings', all);
  }
  async deleteSettings(keys) {
    const storageKey = this.P + ':settings';
    const all = this._get(storageKey, {});
    const existing = Object.keys(all).filter(key => keys.has(key));
    if (!existing.length) return;
    for (const key of existing) delete all[key];
    if (Object.keys(all).length) this._set(storageKey, all);
    else localStorage.removeItem(storageKey);
  }
  async exportAll() {
    const books = await this.getAllBooks();
    const chapters = [], positions = [];
    for (const b of books) {
      chapters.push({ bookId: b.id, items: await this.getChapters(b.id) });
      const p = await this.getPosition(b.id);
      if (p) positions.push(p);
    }
    const s = this._get(this.P + ':settings', {});
    return { books, chapters, positions, settings: Object.entries(s).map(([key, value]) => ({ key, value })) };
  }
  async importAll(data, mode) {
    const report = { books: 0, chapters: 0, positions: 0, settings: 0, skipped: 0 };
    const localIds = mode === 'merge' ? new Set((await this.getAllBooks()).map(b => b.id)) : new Set();
    if (mode === 'overwrite') {
      await this.clearAll();
    }
    for (const bk of data.books || []) {
      if (mode === 'merge' && localIds.has(bk.id)) { report.skipped++; continue; }
      await this.putBook(bk); report.books++;
    }
    for (const cg of data.chapters || []) {
      if (mode === 'merge' && localIds.has(cg.bookId)) { report.skipped += (cg.items || []).length; continue; }
      await this.putChapters(cg.bookId, cg.items || []); report.chapters += (cg.items || []).length;
    }
    for (const p of data.positions || []) {
      if (mode === 'merge' && localIds.has(p.bookId)) { report.skipped++; continue; }
      await this.putPosition(p); report.positions++;
    }
    for (const s of data.settings || []) {
      const all = this._get(this.P + ':settings', {});
      if (mode === 'merge' && all[s.key] !== undefined) { report.skipped++; continue; }
      all[s.key] = s.value; this._set(this.P + ':settings', all); report.settings++;
    }
    return report;
  }
  async clearAll() {
    const keys = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith(this.P + ':')) keys.push(k);
    }
    keys.forEach(k => localStorage.removeItem(k));
  }
}


/* ---------- 3. 文本编解码 ---------- */
/** 字节 → 文本：尝试 UTF-8(含BOM)，失败则 GBK，再失败则 Big5，最后 UTF-8 宽松模式 */
function decodeTextBytes(buf) {
  const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let offset = 0;
  if (u8.length >= 3 && u8[0] === 0xEF && u8[1] === 0xBB && u8[2] === 0xBF) offset = 3;
  const slice = u8.subarray(offset);
  const tryDecode = (enc, fatal) => {
    try { return { text: new TextDecoder(enc, { fatal }).decode(slice), encoding: enc }; }
    catch { return null; }
  };
  for (const enc of ['utf-8', 'gbk', 'big5']) {
    const r = tryDecode(enc, true);
    if (r) return r;
  }
  return { text: new TextDecoder('utf-8', { fatal: false }).decode(slice), encoding: 'utf-8(宽松)' };
}

/* ---------- 4. 章节切分（纯函数，同时用于 Web Worker 与主线程降级） ---------- */
/* 图片段落标记：段落字符串以该控制符 + 图片 URL 开头。splitChapters 内部另有一份同值
 * 局部常量（Worker 只序列化函数体，不能再引用模块作用域变量），两处必须保持一致。 */
const IMG_MARK = '\u0001IMG\u0001';
/** 段落是否为图片；是则返回 URL，否则返回 null */
function imgUrlOf(text) {
  if (!text) return null;
  if (text.slice(0, IMG_MARK.length) === IMG_MARK) {
    const u = text.slice(IMG_MARK.length).trim();
    return /^(?:https?:|data:image\/)/i.test(u) ? u : null;
  }
  // 兼容升级前已导入的书：整段就是一个 <img> 标签（去空白后形如 <imgsrc="...">）
  const m = text.match(/^<img\s*(?:[^>]*?)src\s*=\s*["']?([^"'\s>]+)["']?[^>]*>$/i);
  return m && /^(?:https?:|data:image\/)/i.test(m[1]) ? m[1] : null;
}

/** 章节标题规范化：章节号与章节名统一用全角冒号「：」分隔。
 *  「第1章、戒不掉的肌肉反应」「第1章 开始」「第1章戒不掉」→「第1章：戒不掉的肌肉反应」；
 *  只有章节号、或不是「第X章/节/回…」格式（如 序章、Chapter 12）时原样返回。 */
function normChapterTitle(title) {
  const s = String(title || '').trim();
  const m = s.match(/^(第\s*[0-9０-９零一二三四五六七八九十百千万两〇]+\s*[章节回部集篇])\s*[：:、，,.\-—·]?\s*(.*)$/);
  if (!m) return s;
  const head = m[1].replace(/\s+/g, '');
  const name = (m[2] || '').trim();
  return name ? head + '：' + name : head;
}
/**
 * 把整本小说文本切分为章节数组。
 * 规则: 优先按「第X章/节/回」等标题行识别，「第X卷」作为卷边界（不当作章节）；
 *       第一个标题之前的内容（书名 / 作者 / 简介）作为「作品信息」章，可以正常阅读；
 *       标题行识别不足 2 个时，退化为按固定字数切块，保证任何文本都能阅读。
 * 返回: {
 *   chapters: [{index, title, paras, chars, volume, volumeIndex}],
 *   totalChars,
 *   volumes: [{title, start}]   // 卷标题 + 卷内第一章下标（目录折叠分组用）
 * }
 */
function splitChapters(text, opts = {}) {
  const targetChars = opts.targetChars || 4500;
  // 归一化换行 & 去掉 \r
  let t = text.replace(/\r\n?/g, '\n').replace(/\uFEFF/g, '');
  const lines = t.split('\n');

  // --- 标题行识别 ---
  // 图片段落：整段以控制符标记保存，渲染时替换为 <img>。原文里的 <img src="...">
  // 会先被下面的「去空白」压成 <imgsrc="...">，所以正则允许 img 与 src 之间没有空格。
  const IMG_MARK = '\u0001IMG\u0001';
  const IMG_RE = /<img\s*(?:[^>]*?)src\s*=\s*["']?([^"'\s>]+)["']?[^>]*>/gi;
  const okImgUrl = u => /^(?:https?:|data:image\/)/i.test(u);
  // 顺带清理抓取文本里常见的排版标签（<p> / <br> / <span> 等），避免原样显示成文字
  const cleanText = t => t.replace(/<\/?(?:p|div|span|strong|em|b|i|br|font|center)\b[^>]*>/gi, '').replace(/\s+/g, '').trim();
  /** 把一行拆成「文字段 / 图片段」；文字段的空白按原逻辑全部去掉 */
  const splitImageLine = (raw) => {
    const out = [];
    let last = 0, m;
    IMG_RE.lastIndex = 0;
    while ((m = IMG_RE.exec(raw))) {
      const txt = cleanText(raw.slice(last, m.index));
      if (txt) out.push(txt);
      if (okImgUrl(m[1])) out.push(IMG_MARK + m[1]);
      last = m.index + m[0].length;
    }
    const rest = cleanText(raw.slice(last));
    if (rest) out.push(rest);
    return out;
  };

  const volumeRe = /^\s*(?:第\s*[0-9０-９零一二三四五六七八九十百千万两〇]+\s*卷|卷\s*[0-9０-９零一二三四五六七八九十百千万两〇]+)[^\n]{0,60}\s*$/;
  const titleRe = [
    /^\s*第\s*[0-9０-９零一二三四五六七八九十百千万两〇]+\s*[章节回部集篇][^\n]{0,60}\s*$/,  // 第十二章 风云
    /^\s*(?:序\s*章|楔\s*子|前\s*言|引\s*子|题\s*记|尾\s*声|后\s*记|番\s*外|终\s*章|结\s*语)\s*$/, // 章节性段落
    /^\s*(?:chapter|volume|part|book)\s+[0-9]{1,5}\s*[.:：]?\s*[^\n]{0,60}$/i,                  // Chapter 12: ...
  ];
  const isTitle = (s) => titleRe.some(re => re.test(s));
  const isVolume = (s) => volumeRe.test(s);

  // 卷 / 章标题共同构成切分边界；识别不足 2 个时退回按字数切块
  let headingCount = 0;
  for (const l of lines) {
    if (l.length <= 80 && (isTitle(l) || isVolume(l))) headingCount++;
  }

  let chapters = null;
  if (headingCount >= 2) {
    // 逐行归类：卷标题开新卷；章标题开新章；其余行归入当前章。
    // 第一个标题之前的内容（书名 / 作者 / 简介）作为「作品信息」章，避免开头信息无法阅读。
    const sections = [];
    let cur = { kind: 'preface', title: null, lines: [], volume: null, volumeIndex: -1 };
    let volTitle = null, volIndex = -1, volSeq = 0;
    for (const line of lines) {
      const s = line.trim();
      if (s.length <= 80 && isVolume(s)) {
        if (cur.lines.length) sections.push(cur);
        volTitle = s;
        volIndex = volSeq++;
        cur = { kind: 'volume', title: s, lines: [], volume: volTitle, volumeIndex: volIndex };
      } else if (s.length <= 80 && isTitle(s)) {
        if (cur.lines.length) sections.push(cur);
        cur = { kind: 'chapter', title: s, lines: [], volume: volTitle, volumeIndex: volIndex };
      } else {
        for (const p of splitImageLine(s)) cur.lines.push(p);
      }
    }
    if (cur.lines.length) sections.push(cur);
    chapters = sections.filter(sec => sec.lines.length).map(sec => ({
      title: sec.kind === 'preface' ? '作品信息' : sec.title,
      paras: sec.lines,
      volume: sec.kind === 'preface' ? null : (sec.volume || null),
      volumeIndex: sec.kind === 'preface' ? -1 : (typeof sec.volumeIndex === 'number' ? sec.volumeIndex : -1),
    }));
    if (chapters.length === 0) chapters = null; // 全空：退回按块切分
  }

  // --- 兜底：按段落块 → 按目标字数切块 ---
  if (!chapters) {
    const blocks = [];
    let cur = [];
    let curLen = 0;
    for (const line of lines) {
      const s = line.trim();
      if (!s) {
        if (cur.length) { blocks.push(cur); cur = []; curLen = 0; }
        continue;
      }
      const parts = splitImageLine(s);
      for (const part of parts) {
        cur.push(part);
        curLen += part.startsWith(IMG_MARK) ? 0 : part.length;
      }
      if (curLen >= targetChars) { blocks.push(cur); cur = []; curLen = 0; }
    }
    if (cur.length) blocks.push(cur);
    if (!blocks.length) blocks.push([]);
    let merged = [];
    for (const b of blocks) merged = merged.concat(b);
    if (merged.length === 0) merged = ['（空白文档：无内容）'];
    // 把段落聚成「节」；超长段落按字符切段，保证任意文本都能被分章
    chapters = [];
    let chunk = [];
    let len = 0;
    const flushChunk = () => {
      if (chunk.length) { chapters.push(chunk); chunk = []; len = 0; }
    };
    const addPara = (p) => {
      if (p.startsWith(IMG_MARK)) {   // 图片不参与字数切段
        chunk.push(p);
        if (len >= targetChars) flushChunk();
        return;
      }
      let rest = p;
      while (rest.length > targetChars) {
        const piece = rest.slice(0, targetChars);
        chunk.push(piece); len += piece.length;
        flushChunk();
        rest = rest.slice(targetChars);
      }
      chunk.push(rest); len += rest.length;
      if (len >= targetChars) flushChunk();
    };
    for (const p of merged) addPara(p);
    flushChunk();
    chapters = chapters.map((chunk, i) => ({
      title: `第 ${i + 1} 节`,
      paras: chunk,
    }));
  }

  // --- 过滤空章节 / 计算字数 ---
  chapters = chapters
    .filter(c => c.paras.length > 0)
    .map((c, i) => {
      // 图片段不计入字数（否则 URL 长度会污染进度百分比）
      const chars = c.paras.reduce((n, p) => n + (p.startsWith(IMG_MARK) ? 0 : p.length), 0);
      return {
        index: i,
        title: c.title || `第 ${i + 1} 节`,
        paras: c.paras,
        chars,
        volume: c.volume || null,
        volumeIndex: typeof c.volumeIndex === 'number' ? c.volumeIndex : -1,
      };
    });
  if (!chapters.length) {
    chapters = [{ index: 0, title: '正文', paras: ['（没有可显示的正文内容）'], chars: 0, volume: null, volumeIndex: -1 }];
  }

  // 卷边界：同一卷的章节连续排列，记录每卷标题与卷内首个章节下标（目录分组 / 折叠）
  const volumes = [];
  let lastVol = -1;
  chapters.forEach((c, i) => {
    if (c.volumeIndex >= 0 && c.volumeIndex !== lastVol) {
      volumes.push({ title: c.volume || `第 ${c.volumeIndex + 1} 卷`, start: i });
      lastVol = c.volumeIndex;
    }
  });

  const totalChars = chapters.reduce((n, c) => n + c.chars, 0);
  return { chapters, totalChars, volumes };
}

/* ---------- 5. 后台 Worker（多线程） ---------- */
/*  优先把章节切分放到独立线程执行，主线程保持流畅；
 *  若 Worker 创建失败（受限环境），自动降级为在主线程同步执行（对应函数见上）。 */
const WORKER_SCRIPT = `'use strict';
${splitChapters.toString()}
self.onmessage = (e) => {
  const { id, text } = e.data || {};
  try {
    const r = splitChapters(text);
    self.postMessage({ id, ok: true, chapters: r.chapters, totalChars: r.totalChars, volumes: r.volumes });
  } catch (err) {
    self.postMessage({ id, ok: false, error: String(err && err.stack || err) });
  }
};`;

class TextWorker {
  constructor() {
    this.worker = null;
    this.seq = 0;
    this.pending = new Map();
  }
  get available() { return !!this.worker; }

  static create() {
    const w = new TextWorker();
    try {
      const blob = new Blob([WORKER_SCRIPT], { type: 'application/javascript' });
      const url = URL.createObjectURL(blob);
      w.worker = new Worker(url);
      URL.revokeObjectURL(url);
      w.worker.onmessage = (e) => {
        const { id, ok, error, ...rest } = e.data || {};
        const p = w.pending.get(id);
        if (!p) return;
        w.pending.delete(id);
        ok ? p.resolve(rest) : p.reject(new Error(error));
      };
      w.worker.onerror = (e) => {
        w.worker = null;
        for (const p of w.pending.values()) p.reject(new Error(I18N.t('workerErr', { msg: e.message })));
        w.pending.clear();
      };
    } catch (e) {
      console.warn('Web Worker 不可用，将使用主线程切分:', e);
      w.worker = null;
    }
    return w;
  }

  /** 切分文本；Worker 不可用时主线程执行（同为异步接口，调用方无感知） */
  split(text) {
    if (!this.worker) {
      // 分片让出主线程，避免大文件阻塞 UI（异步编程）
      return new Promise(resolve => {
        setTimeout(() => {
          const r = splitChapters(text);
          resolve({ chapters: r.chapters, totalChars: r.totalChars, volumes: r.volumes });
        }, 0);
      });
    }
    return new Promise((resolve, reject) => {
      const id = ++this.seq;
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ id, text });
    });
  }
  destroy() { if (this.worker) { this.worker.terminate(); this.worker = null; } }
}

/* ---------- 6. 数据管理 DataManager（仓库模式：统一书籍/章节/进度/设置的读写） ---------- */
class DataManager {
  constructor(adapter, bus) {
    this.adapter = adapter;
    this.bus = bus;
    this._booksCache = null;
    this.requestId = 0;
  }
  get mode() { return this.adapter.mode; }

  /* ---- 书籍 ---- */
  async listBooks() {
    if (!this._booksCache) {
      const books = await this.adapter.getAllBooks();
      books.forEach(b => { if (!b.chapterChars) b.chapterChars = []; });
      this._booksCache = books;
    }
    return this._booksCache.slice().sort((a, b) => (b.lastReadAt || 0) > (a.lastReadAt || 0) ? 1 : -1);
  }
  async getBook(id) {
    const b = await this.adapter.getBook(id);
    if (b && !b.chapterChars) b.chapterChars = [];
    return b;
  }
  async saveBook(book) {
    if (this._booksCache) {
      const i = this._booksCache.findIndex(b => b.id === book.id);
      if (i >= 0) this._booksCache[i] = book; else this._booksCache.push(book);
    }
    await this.adapter.putBook(book);
    this.bus.emit('books:changed');
  }
  async deleteBook(id) {
    this._booksCache = null;
    await this.adapter.deleteBook(id);
    this.bus.emit('books:changed');
  }

  /* ---- 导入 ---- */
  /** 计算书籍 ID（内容哈希，可复现 → 相同文件识别为同一本书） */
  static bookIdOf(text) {
    const sample = (text.length > 2048 ? text.slice(0, 1024) + text.slice(text.length - 1024) : text) + ':' + text.length;
    return 'book_' + fnv1a(sample);
  }

  /**
   * 导入文本。返回 { duplicate, book }；duplicate 时 book 为已存在的旧书籍。
   */
  async importText({ title, sourceName, text }) {
    const id = DataManager.bookIdOf(text);
    const existing = await this.getBook(id);
    if (existing) {
      return { duplicate: true, book: existing };
    }
    const book = await this._splitAndSave(id, title, sourceName, text);
    return { duplicate: false, book };
  }

  /** 覆盖导入（去重确认后）：保留同一 id，重置阅读进度 */
  async replaceBook({ id, title, sourceName, text }) {
    const book = await this._splitAndSave(id, title, sourceName, text);
    await this.adapter.putPosition({ bookId: id, chapterIndex: 0, pageIndex: 0, percent: 0, charOffset: 0, updatedAt: nowStamp() });
    return book;
  }

  async _splitAndSave(id, title, sourceName, text) {
    const now = Date.now();
    const book = {
      id,
      title: title || sourceName || I18N.t('untitled'),
      sourceName: sourceName || '',
      encoding: '',
      size: text.length,
      importedAt: now,
      updatedAt: now,
      lastReadAt: 0,
      percent: 0,
      hash: DataManager.bookIdOf(text),
    };
    const progress = progressUI();
    progress.show(I18N.t('progSplit'));
    progress.setSub(I18N.t('progWorker'));
    progress.set(0.05);
    // 切分（Web Worker 线程 / 主线程降级）
    const { chapters, totalChars, volumes } = await this._worker.split(text);
    progress.setSub(I18N.t('progOrganize'));
    book.chapterCount = chapters.length;
    book.totalChars = totalChars;
    book.chapterChars = chapters.map(c => c.chars);
    book.chapterTitles = chapters.map(c => c.title);
    book.volumes = Array.isArray(volumes) ? volumes : [];
    // 写入数据库（异步分批）
    progress.show(I18N.t('progWrite'));
    const list = chapters.map((c, i) => ({
      bookId: id, index: i, title: c.title, paras: c.paras, chars: c.chars,
    }));
    for (let i = 0; i < list.length; i += 200) {
      const batch = list.slice(i, i + 200);
      await this.adapter.putChapters(id, batch);
      progress.set(0.1 + 0.85 * (Math.min(i + 200, list.length) / list.length));
    }
    book.updatedAt = Date.now();
    progress.set(0.97);
    await this.saveBook(book);
    progress.set(1);
    progress.done();
    return book;
  }

  /* ---- 章节 ---- */
  async loadChapters(bookId) {
    const chapters = await this.adapter.getChapters(bookId);
    return chapters;
  }

  /* ---- 阅读进度 ---- */
  async savePosition({ bookId, chapterIndex, pageIndex, percent, charOffset }) {
    const pos = { bookId, chapterIndex, pageIndex, percent, charOffset, updatedAt: nowStamp() };
    await this.adapter.putPosition(pos);
    const book = await this.getBook(bookId);
    if (book) {
      book.percent = percent;
      book.lastReadAt = Date.now();
      await this.saveBook(book);
    }
    return pos;
  }
  async getPosition(bookId) { return this.adapter.getPosition(bookId); }

  /* ---- 设置 ---- */
  async getSetting(key, def) { const v = await this.adapter.getSetting(key); return v === undefined ? def : v; }
  async setSetting(key, value) {
    await this.adapter.setSetting(key, value);
    this.bus.emit('settings:changed', { key, value });
  }

  /* ---- 备份 ---- */
  async exportAll() {
    const data = await this.adapter.exportAll();
    return { ...data, settings: data.settings.filter(s => !RETIRED_SETTINGS.has(s.key)) };
  }
  async importAll(data, mode) {
    const settings = (data.settings || []).filter(s => !RETIRED_SETTINGS.has(s.key));
    return this.adapter.importAll({ ...data, settings }, mode);
  }
}


/* ---------- 9. 语音朗读 TTSManager（浏览器原生 SpeechSynthesis 封装） ---------- */
class TTSManager {
  constructor() {
    this.supported = typeof window !== 'undefined' && 'speechSynthesis' in window;
    this.voices = [];
    this.rate = 1;
    this.voice = null;      // 当前选择 voiceURI
    this.queue = [];        // [{text, onstart, onend}]
    this.cur = null;
    this._onVoices = [];
    if (this.supported) {
      const load = () => {
        this.voices = speechSynthesis.getVoices() || [];
        for (const fn of this._onVoices) fn(this.voices);
      };
      load();
      speechSynthesis.addEventListener && speechSynthesis.addEventListener('voiceschanged', load);
    }
  }
  onVoices(fn) {
    this._onVoices.push(fn);
    if (this.voices.length) fn(this.voices);
  }
  setRate(r) { this.rate = clampNum(r, 0.5, 2); }
  setVoice(uri) { this.voice = this.voices.find(v => v.voiceURI === uri) || this.voices.find(v => v.lang && v.lang.toLowerCase().startsWith('zh')) || null; }

  enqueue(text, opts = {}) {
    text = String(text).trim();
    if (!text) { opts.onend && opts.onend(); return; }
    this.queue.push({ text, onstart: opts.onstart, onend: opts.onend });
    this._pump();
  }
  _pump() {
    if (!this.supported) { this.queue = []; return; }
    if (this.cur || this.queue.length === 0) return;
    const item = this.queue.shift();
    const u = new SpeechSynthesisUtterance(item.text);
    u.rate = this.rate;
    u.voice = this.voice || null;
    u.lang = u.voice ? u.voice.lang : this._langFor(item.text);
    const done = () => { this.cur = null; item.onend && item.onend(); this._pump(); };
    u.onstart = () => item.onstart && item.onstart();
    u.onend = done;
    u.onerror = (e) => { console.warn('TTS error', e.error); done(); };
    this.cur = u;
    // 部分浏览器长句 15 秒会被掐断: 入队前已按句切分, 这里再防抖一下
    try { speechSynthesis.speak(u); } catch (e) { done(); }
  }
  _langFor(text) {
    if (!text) return 'zh-CN';
    let cjk = 0, total = 0;
    for (const ch of text) {
      if (/\s/.test(ch)) continue;
      total++;
      if (/[\u4e00-\u9fff\u3400-\u4dbf]/.test(ch)) cjk++;
    }
    return total > 0 && cjk / total >= 0.35 ? 'zh-CN' : 'en-US';
  }
  stop() {
    if (!this.supported) return;
    this.queue = [];
    this.cur = null;
    speechSynthesis.cancel();
  }
  pause() { if (this.supported) speechSynthesis.pause(); }
  resume() { if (this.supported) speechSynthesis.resume(); }
  get speaking() { return this.supported && (this.cur != null || this.queue.length > 0 || speechSynthesis.speaking); }
  /** 朗读单段文本（供划词朗读等使用） */
  speakOnce(text, rate, voiceURI, onend) {
    this.setRate(rate); this.setVoice(voiceURI);
    this.enqueue(text, { onend });
  }
}
function clampNum(n, a, b) { return Math.min(b, Math.max(a, n)); }

/* ---------- 10. 排版引擎：断行 + 分页（测量式分页，异步不阻塞 UI） ---------- */
/**
 * LineBreaker: 用 canvas.measureText 按真实宽度断行（中文按字符、英文按单词边界）
 */
class LineBreaker {
  constructor() {
    this.canvas = document.createElement('canvas');
    this.ctx = this.canvas.getContext ? this.canvas.getContext('2d') : null;
    this._measureCache = new Map(); // 缓存 "font|text" → 宽度（上限控制）
    this._cacheMax = 60000;
  }
  fontString(fontSize, family, weight = 400) { return `${weight} ${fontSize}px ${family}`; }
  measure(text, font) {
    if (!this.ctx) return null; // 无 canvas 时返回 null → 走估算
    const key = font + '|' + text;
    let w = this._measureCache.get(key);
    if (w == null) {
      this.ctx.font = font;
      w = this.ctx.measureText(text).width;
      if (this._measureCache.size >= this._cacheMax) this._measureCache.clear();
      this._measureCache.set(key, w);
    }
    return w;
  }
  /** 估算宽度（无 canvas 兜底）：CJK≈1em, ASCII≈0.55em */
  estimate(text, fontSize) {
    let w = 0;
    for (const ch of text) {
      w += /[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/.test(ch) ? fontSize : fontSize * 0.55;
    }
    return w;
  }
  /** 20ms 时间片内让出主线程（异步编程：大章节分页不卡 UI） */
  static async yield() {
    await new Promise(r => setTimeout(r, 0));
  }
  /** 二分查找: 在 [start,len] 内找最大可容纳的断点（≤ maxW） */
  _findBreak(text, start, maxW, font, fontSize) {
    let lo = start + 1;
    let hi = text.length;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      const w = this.measure(text.slice(start, mid), font) ?? this.estimate(text.slice(start, mid), fontSize);
      if (w <= maxW) lo = mid; else hi = mid - 1;
    }
    if (lo === start) lo = Math.min(text.length, start + Math.max(1, Math.floor(maxW / fontSize)));
    return lo;
  }

  /** 返回行区间数组 [[s,e], ...]（每 80 行让出一次主线程）
   *  firstMaxW: 首行可用宽度（段落首行有 text-indent 时比正常行窄） */
  async breakLines(text, maxW, font, fontSize, firstMaxW) {
    const lines = [];
    let start = 0;
    let count = 0;
    while (start < text.length) {
      const w = (lines.length === 0 && firstMaxW) ? Math.max(40, firstMaxW) : maxW;
      const end = this._findBreak(text, start, w, font, fontSize);
      lines.push([start, end]);
      start = end;
      count++;
      if (count % 80 === 0) await LineBreaker.yield();
    }
    return lines;
  }
}

/**
 * ChapterPager: 把一章的段落排成“页”。
 * 页内数据: { lines: [{p, s, e}], startChar, endChar }
 *  - p: 段落下标  s/e: 该段落内的字符区间（跨页可拆分）
 */
class ChapterPager {
  constructor({ pageW, pageH, vPad, fontSize, fontWeight, lineHeight, fontFamily, breaker, indent }) {
    this.pageW = pageW; this.pageH = pageH; this.vPad = vPad;
    this.fontSize = fontSize; this.lineHeight = lineHeight;
    this.fontFamily = fontFamily;
    this.breaker = breaker;
    this.indent = !!indent;   // 段落首行缩进两个字符（CSS text-indent:2em）
    this.font = breaker.fontString(fontSize, fontFamily, fontWeight);
    this.lineH = Math.round(fontSize * lineHeight);
    this.availH = Math.max(60, pageH - vPad * 2);
    // 段落底部间距（与 CSS .para margin-bottom:.35em 一致），分页时计入避免最后一行被裁切
    this.paraGap = Math.round(fontSize * 0.35);
    // 纯静态预算（不做 DOM 实测）：底部预留 1.5 行——中文避头尾规则会让浏览器偶尔
    // 比 canvas 估算多折一行，留半行缓冲即可；再多就会在每页底部留下明显空白
    this.budgetH = Math.max(40, this.availH - Math.round(this.lineH * 1.5) - this.paraGap);
    this.maxLines = Math.max(1, Math.floor(this.availH / this.lineH));
    // 插图占位高度：保持低调，不抢正文版面（约页宽一半、页高 34%，最多 220px）
    this.imgH = Math.max(80, Math.round(Math.min(this.pageW * 0.5, this.availH * 0.34, 220)));
  }

  async paginate(paras, title, opts) {
    const pages = [];
    let group = [];          // 正在填充的页
    let groupStartChar = 0;
    let groupChars = 0;
    let used = 0;            // 当前页已占用的垂直高度(px)
    let charTotal = 0;       // 已排入行的章节字符数（供 percent 用）
    const flush = () => {
      if (!group.length) return;
      pages.push({
        lines: group.slice(),
        startChar: groupStartChar,
        endChar: groupStartChar + groupChars,
        used,                              // 记录该页已占用的行高(px)，供孤行合并校验
      });
      group = [];
      groupChars = 0;
      used = 0;
    };
    let lineCount = 0;
    const maxW = Math.max(80, this.pageW); // pageW 已扣除内边距
    // 首行要扣掉 text-indent:2em，否则估算会比浏览器少排两个字、经常多出一行
    const firstMaxW = this.indent ? Math.max(40, maxW - this.fontSize * 2) : maxW;

    // 章首标题：首页顶部显示「第X章 章节名」，按与 CSS 相同的字号/行高预留高度，
    // 避免标题挤占正文导致首页最后几行被裁切（CSS: .page-title，1.12em / 1.55 / 下边距 .7em）
    let titleH = 0;
    const ttl = String(title || '').trim();
    if (ttl) {
      const tSize = Math.max(12, Math.round(this.fontSize * 1.12));
      const tLineH = Math.round(tSize * 1.55);
      const tFont = this.breaker.fontString(tSize, this.fontFamily, 700);
      let tLines = 1;
      try { tLines = (await this.breaker.breakLines(ttl, maxW, tFont, tSize)).length || 1; } catch (e) { tLines = 1; }
      titleH = tLines * tLineH + Math.round(this.fontSize * 0.7);
    }
    used = titleH;

    for (let p = 0; p < paras.length; p++) {
      const text = paras[p];
      if (!text) continue;
      // 图片段落：不参与断行，按固定占位高度整块排入（默认不放大，见 this.imgH）
      if (imgUrlOf(text)) {
        const need = this.imgH + this.paraGap;
        if (group.length > 0 && used + need > this.budgetH) {
          flush();
          groupStartChar = charTotal;
        }
        group.push({ p, s: 0, e: 0, img: true, h: this.imgH });
        used += need;
        lineCount++;
        continue;
      }
      let paraLines = [];
      try {
        paraLines = await this.breaker.breakLines(text, maxW, this.font, this.fontSize, firstMaxW);
      } catch (e) {
        // 极端情况兜底：整段作为一行
        paraLines = [[0, text.length]];
      }
      for (const [s, e] of paraLines) {
        // 与 CSS 渲染对齐的间距模型：`.para` 的间距是「段末 margin-bottom:.35em」（见 #page-content .para），
        // 只有当「段完整落在本页」时该段的末行才带这段边距；跨页段落（.para.tight）无间距。
        // 旧模型把间距计在段首行，与实际渲染不符——逐词一本书（一行一段）时每行少算 ~.35em，必然底部溢出。
        const fullPara = (s === 0) && (e >= text.length);
        const endPad = fullPara ? this.paraGap : 0;
        const need = this.lineH + endPad;
        if (group.length > 0 && used + need > this.budgetH) {
          flush();
          groupStartChar = charTotal;
        }
        group.push({ p, s, e });
        used += need;
        groupChars += e - s;
        charTotal += e - s;
        lineCount++;
      }
    }
    flush();

    // 最后一页过短时并入前一页（避免孤行）——但要校验前一页剩余高度：
    // 上一页通常是排满的，若无条件把尾页行硬塞进去，实际渲染高度会超出预算，
    // 底部 1~3 行被 overflow:hidden 裁掉（手机端逐词展示时尤其明显）。
    // 仅当放得下时才合并，否则保留为独立尾页（内容完整优先于孤行美观）。
    if (pages.length > 1) {
      const last = pages[pages.length - 1];
      if (last.lines.length <= 2) {
        const prev = pages[pages.length - 2];
        let extra = 0;
        for (const ln of last.lines) {
          if (ln.img) { extra += (ln.h || this.imgH) + this.paraGap; continue; }
          const fullPara = (ln.s === 0) && (ln.e >= paras[ln.p].length);
          extra += this.lineH + (fullPara ? this.paraGap : 0);
        }
        if (prev.used + extra <= this.budgetH) {
          prev.lines.push(...last.lines);
          prev.endChar = last.endChar;
          prev.used += extra;
          pages.pop();
        }
      }
    }

    // 折衷保障：有真实测量器时，用 DOM 高度再校对一遍——
    // canvas 估算与浏览器实际换行总有出入，实测能把每页填到接近底部且不裁行
    if (opts && typeof opts.measure === 'function') {
      await this._balancePages(pages, paras, title, opts.measure, opts.maxH);
    }

    const charCount = paras.reduce((n, t) => n + t.length, 0);
    return { pages, charCount, lineCount };
  }

  /** 用真实 DOM 高度校对分页：超高页把末行挪到下一页，还有空间的页从下一页补行 */
  async _balancePages(pages, paras, title, measure, maxH) {
    const withTitle = (i) => i === 0 && !!String(title || '').trim();
    const limit = Math.max(60, maxH || this.pageH);
    for (let i = 0; i < pages.length; i++) {
      const pg = pages[i];
      if (!pg.lines.length) continue;
      let h = measure(pg.lines, withTitle(i));
      let guard = 0;
      while (h > limit && pg.lines.length > 1 && guard++ < 400) {
        if (!pages[i + 1]) pages.push({ lines: [] });
        pages[i + 1].lines.unshift(pg.lines.pop());
        h = measure(pg.lines, withTitle(i));
      }
      guard = 0;
      while (pages[i + 1] && pages[i + 1].lines.length && guard++ < 400) {
        const trial = pg.lines.concat([pages[i + 1].lines[0]]);
        const h2 = measure(trial, withTitle(i));
        if (h2 > limit) break;
        pg.lines = trial;
        pages[i + 1].lines.shift();
        h = h2;
      }
      if ((i & 3) === 3) await LineBreaker.yield();   // 每 4 页让出一次主线程
    }
    // 去掉空页，并按最终行区间重算每页的字符偏移与占用高度
    const out = pages.filter(p => p.lines.length);
    let charTotal = 0;
    for (const pg of out) {
      const start = charTotal;
      let used = 0;
      for (const ln of pg.lines) {
        if (ln.img) { used += (ln.h || this.imgH) + this.paraGap; continue; }
        charTotal += ln.e - ln.s;
        used += this.lineH + (((ln.s === 0) && (ln.e >= paras[ln.p].length)) ? this.paraGap : 0);
      }
      pg.startChar = start;
      pg.endChar = charTotal;
      pg.used = used;
    }
    pages.length = 0;
    for (const p of out) pages.push(p);
    return pages;
  }
}

/* ---------- 11. 阅读控制器 Reader ---------- */
/* 阅读字体：按「衬线 / 楷体 / 无衬线」分组的候选清单。
 * 页面本身不内嵌字体文件，只用系统已安装的字体；startFontPicker 会用 canvas
 * 逐项检测本机是否真的装了，只把装了的列出来，另有「自定义」可填任意字体名。 */
const FONT_GROUPS = [
  { key: 'fontGSerif', families: [
    'Songti SC', 'SimSun', 'NSimSun', 'STSong', '华文宋体', '华文中宋', 'Noto Serif SC',
    'Source Han Serif SC', '思源宋体', '方正书宋', 'Book Antiqua', 'Palatino Linotype', 'Georgia', 'Times New Roman',
  ] },
  { key: 'fontGKai', families: [
    'KaiTi', 'STKaiti', 'Kaiti SC', '楷体', '华文楷体', '方正楷体', '华文行楷', '华文新魏',
  ] },
  { key: 'fontGSans', families: [
    'PingFang SC', 'Microsoft YaHei', '微软雅黑', 'Noto Sans SC', 'Source Han Sans SC', '思源黑体',
    'DengXian', '等线', 'SimHei', '黑体', 'MS YaHei', 'Segoe UI', 'Helvetica Neue', 'Arial',
  ] },
  { key: 'fontGOther', families: [
    'FangSong', '仿宋', '仿宋_GB2312', '华文仿宋', 'STFangsong', 'STFangSong',
    'STXihei', '华文细黑', 'STHupo', '华文琥珀', 'STLiti', '隶书', '华文隶书',
    'LiSu', 'YouYuan', '幼圆', '方正舒体', '方正姚体',
  ] },
];
/* 常见字体别名（自定义输入「微软雅黑」这类中文名时补上本机真正可用的族名） */
const FONT_ALIASES = {
  '微软雅黑': ['Microsoft YaHei', 'Microsoft YaHei UI'],
  '仿宋': ['FangSong', 'FangSong_GB2312'],
  '仿宋_gb2312': ['FangSong_GB2312', 'FangSong'],
  '黑体': ['SimHei'],
  '楷体': ['KaiTi'],
  '宋体': ['SimSun'],
  '新宋体': ['NSimSun'],
  '隶书': ['LiSu'],
  '幼圆': ['YouYuan'],
  '等线': ['DengXian'],
  '华文楷体': ['STKaiti'],
  '华文宋体': ['STSong'],
  '华文仿宋': ['STFangsong'],
  '华文细黑': ['STXihei'],
  '华文行楷': ['STXingkai'],
  '华文新魏': ['STXinwei'],
  '华文琥珀': ['STHupo'],
  '华文隶书': ['STLiti'],
  '方正舒体': ['FZShuTi'],
  '方正姚体': ['FZYaoTi'],
  '苹方': ['PingFang SC', 'PingFang TC'],
  '思源宋体': ['Source Han Serif SC', 'Noto Serif SC'],
  '思源黑体': ['Source Han Sans SC', 'Noto Sans SC'],
};

/* 旧版三个预设值 → 实际字体族（保证老设置 / 老备份继续可用） */
const FONT_PRESETS = {
  serif: '"Songti SC","Noto Serif CJK SC","Source Han Serif SC","SimSun","STSong",serif',
  kai: '"KaiTi","STKaiti","Kaiti SC","楷体","华文楷体",serif',
  sans: '"PingFang SC","Microsoft YaHei","Noto Sans CJK SC","微软雅黑",sans-serif',
};
/* 旧预设键 → 字体分组（升级时迁移成具体字体名，便于在下拉里选中） */
const FONT_LEGACY_GROUP = { serif: 'fontGSerif', kai: 'fontGKai', sans: 'fontGSans' };
const NOTO_SANS_SC_LOCAL = '"Noto Sans SC Local"';

/** 把单个字体名展开为 CSS 字体族列表（中文名补英文别名，最后带上通用族兜底） */
function fontStackOf(name, generic = 'serif') {
  const n = String(name || '').trim();
  if (!n) return FONT_PRESETS.serif;   // 空 = 自动（与原「宋体系」默认外观一致）
  if (FONT_PRESETS[n]) return FONT_PRESETS[n];
  if (n.toLowerCase() === 'noto sans sc') return `${NOTO_SANS_SC_LOCAL},"Noto Sans SC",${generic}`;
  const alias = FONT_ALIASES[n.toLowerCase()] || FONT_ALIASES[n] || [];
  const families = [n, ...alias].filter((f, i, a) => a.indexOf(f) === i);
  return families.map(f => /[\s"'\\]/.test(f) ? `"${f}"` : f).join(',') + ',' + generic;
}
/* 字体是否已安装的探测：用「目标字体 + 某通用族」与「该通用族自身」的实测宽度对比。
 * 装了的话目标字体会生效、宽度与通用族不同；没装则两者完全一致。
 * 逐个通用族各比各的（有的字体恰好与某个通用族等宽，会造成漏判）。 */
const FontDetector = {
  _ctx: null,
  _cache: new Map(),
  _measure(size, fs) {
    this._ctx.font = size + 'px ' + fs;
    return this._ctx.measureText('汉字测试ABCgjpqy0123').width;
  },
  has(family) {
    const name = String(family || '').trim();
    if (!name) return false;
    if (this._cache.has(name)) return this._cache.get(name);
    if (!this._ctx) {
      const c = document.createElement('canvas');
      this._ctx = c.getContext ? c.getContext('2d') : null;
    }
    let ok = true;   // 无 canvas 环境：不过滤，全部列出
    if (this._ctx) {
      const size = 72;
      const quoted = '"' + name.replace(/"/g, '') + '"';
      ok = ['serif', 'sans-serif', 'monospace'].some(g =>
        Math.abs(this._measure(size, quoted + ',' + g) - this._measure(size, g)) > 0.6);
    }
    this._cache.set(name, ok);
    return ok;
  },
};

/* 默认快捷键（值对应 KeyboardEvent.key，可在设置中自定义） */
const KEY_ACTIONS = ['prev', 'next', 'chapterStart', 'chapterEnd'];
const DEFAULT_KEYMAP = {
  prev: ['ArrowLeft', 'PageUp'],
  next: ['ArrowRight', 'PageDown', ' '],
  chapterStart: ['Home'],
  chapterEnd: ['End'],
};
/** 把存储 / 备份中的快捷键配置规整为完整映射（缺失或损坏的动作回退默认） */
function normalizeKeyMap(m) {
  const src = (m && typeof m === 'object') ? m : {};
  const out = {};
  for (const a of KEY_ACTIONS) {
    out[a] = Array.isArray(src[a])
      ? src[a].filter(k => typeof k === 'string' && k)
      : DEFAULT_KEYMAP[a].slice();
  }
  return out;
}

class Reader {
  constructor(bus) {
    this.bus = bus;
    this.breaker = new LineBreaker();
    this.book = null;
    this.chapters = null;          // [{index,title,paras,chars}]
    this.chapterIndex = -1;
    this.pageIndex = -1;
    this._pagesCache = new Map();  // chapterIndex -> {pages, charCount, pagerCtx}
    this._renderedPage = null;
    this._metrics = null;
    this.reading = false;
    this.readingMode = 'page';     // page: 页级连续朗读
    this.hotZonesOn = true;
    this._resume = null;           // 朗读断点 {chapterIndex,pageIndex,chars}：主动停止时记录，同页再点朗读续播
    this._ttsSentStart = 0;        // 当前句在本页内的字符偏移（每句开读前更新）
    this._ttsNav = false;          // 朗读内部跨章标记：豁免 gotoChapter 的断点清除

    this.el = {
      root: $('#reader'),
      empty: $('#reader-empty'),
      title: $('#rt-title'),
      pageLabel: $('#rt-page'),
      percent: $('#rt-percent'),
      content: $('#page-content'),
      ttsPlay: $('#tts-play'),
      btnPrev: $('#btn-page-prev'),
      btnNext: $('#btn-page-next'),
      chapPrev: $('#btn-chap-prev'),
      chapNext: $('#btn-chap-next'),
      toc: $('#btn-toc'),
    };
    this.tts = new TTSManager();
    this.savePos = debounce(() => this._persistPosition(), 500);
    this._bindUI();
  }

  /* ---------- 打开 / 关闭 ---------- */
  async openBook(book) {
    this.stopReading();
    this._resume = null;   // 换书：朗读断点失效（断点绑定章节索引）
    this.book = book;
    this.chapters = await this.data.loadChapters(book.id);
    this._pagesCache = new Map();
    this.el.root.classList.add('show');
    this.el.root.classList.remove('no-book');   // 有书：阅读区占满、显示正文页框
    this.el.empty.style.display = 'none';
    this.el.title.textContent = book.title || I18N.t('untitled');
    this.bus.emit('books:changed');
    // 等待一帧让布局生效后再测量分页
    await new Promise(r => requestAnimationFrame(() => r()));
    await new Promise(r => requestAnimationFrame(() => r()));
    this._refreshMetrics();
    // 恢复上次阅读位置
    const pos = await this.data.getPosition(book.id);
    if (pos && pos.chapterIndex < this.chapters.length) {
      const prefix = this._prefixChars(pos.chapterIndex);
      await this.gotoChapter(pos.chapterIndex, -1, pos.charOffset != null ? pos.charOffset - prefix : -1);
    } else {
      await this.gotoChapter(0, 0);
    }
    this.bus.emit('reader:open', { book });
  }

  closeBook() {
    this.stopReading();
    this.book = null;
    this.chapters = null;
    this._renderedPage = null;
    // 关闭后回到空态：保留工具栏（常显），进入 no-book 收缩态（只占工具栏高度）
    this.el.root.classList.add('show', 'no-book');
    this.el.empty.style.display = '';
    this.bus.emit('reader:close');
  }

  /* ---------- 度量与排版 ---------- */
  /** 读取正文区可用宽高（读取 clientWidth/Height 会同步触发布局，字体刚改也能量到真实值） */
  _refreshMetrics() {
    const content = this.el.content;
    const cs = getComputedStyle(content);
    const padL = parseFloat(cs.paddingLeft) || 0;
    const padR = parseFloat(cs.paddingRight) || 0;
    const padT = parseFloat(cs.paddingTop) || 0;
    const padB = parseFloat(cs.paddingBottom) || 0;
    this._metrics = {
      pageW: content.clientWidth - padL - padR,
      pageH: content.clientHeight - padT - padB,
    };
  }

  /** 用新的排版重新分页，定位到当前可见页的起始字符 */
  _repaginateAtCurrentOffset() {
    if (!this.book) return Promise.resolve();
    const rendered = this._renderedPage;
    const posOffset = rendered && rendered.chapter === this.chapters?.[this.chapterIndex] ? rendered.startChar : 0;
    this._pagesCache = new Map();
    return this.gotoChapter(this.chapterIndex, -1, posOffset);
  }

  _pagerFor() {
    const s = this.settings;
    return new ChapterPager({
      pageW: Math.max(200, this._metrics.pageW),
      pageH: Math.max(200, this._metrics.pageH),
      vPad: 0,   // _refreshMetrics 已扣掉 CSS 上下内边距，这里再扣会重复、白白空掉一大截
      fontSize: s.fontSize,
      fontWeight: s.fontWeight,
      lineHeight: s.lineHeight,
      fontFamily: fontStackOf(s.fontFamily, s.fontFamily === 'sans' ? 'sans-serif' : 'serif'),
      breaker: this.breaker,
      indent: !!s.indent,
    });
  }

  async _ensurePages(chapterIndex) {
    const cache = this._pagesCache;
    if (cache.has(chapterIndex)) return cache.get(chapterIndex);
    const chapter = this.chapters[chapterIndex];
    const measure = this._makePageMeasurer(chapter);
    const opts = measure ? { measure, maxH: this.el.content.clientHeight } : null;
    const pager = this._pagerFor();
    // 本机字体加载完成后再测宽，避免把回退字体的宽度写进缓存。
    if (document.fonts && pager.fontFamily.startsWith(NOTO_SANS_SC_LOCAL)) {
      await document.fonts.load(pager.font).catch(() => {});
    }
    const result = await pager.paginate(chapter.paras, chapter.title, opts);
    if (cache !== this._pagesCache) return result;
    cache.set(chapterIndex, result);
    // 只保留最近 3 章的分页缓存，防止内存膨胀
    if (cache.size > 3) {
      for (const key of cache.keys()) {
        if (key !== this.chapterIndex && key !== this.chapterIndex + 1 && key !== this.chapterIndex - 1) {
          cache.delete(key);
        }
      }
    }
    return result;
  }

  _prefixChars(chapterIndex) {
    let n = 0;
    const chars = this.book.chapterChars || [];
    for (let i = 0; i < chapterIndex && i < chars.length; i++) n += chars[i] || 0;
    return n;
  }
  get _totalChars() { return this.book.totalChars || this.book.chapterChars.reduce((n, c) => n + c, 0) || 1; }

  /* ---------- 导航 ---------- */
  async gotoChapter(index, pageIndex = 0, charOffsetInChapter = -1) {
    if (!this.chapters || !this.chapters.length) return;
    index = clampNum(index, 0, this.chapters.length - 1);
    // 用户翻章/跳转：朗读断点作废（朗读内部跨章经 _ttsNav 标记豁免）
    if (!this._ttsNav && this._resume) this._resume = null;
    this.chapterIndex = index;
    // 顶部标题只显示章节名（书名由侧栏与状态栏展示）
    this.el.title.textContent = normChapterTitle(this.chapters[index].title) || '';
    const cache = this._pagesCache;
    const { pages } = await this._ensurePages(index);
    if (cache !== this._pagesCache || index !== this.chapterIndex || !this.book) return;
    let target = 0;
    if (pageIndex >= 0 && pageIndex < pages.length) {
      target = pageIndex;
    } else if (charOffsetInChapter >= 0 && pages.length > 1) {
      target = this._pageForCharOffset(pages, charOffsetInChapter);
    }
    this.pageIndex = target;
    this._render();
    this._afterNav();
  }

  _pageForCharOffset(pages, offset) {
    let best = 0;
    for (let i = 0; i < pages.length; i++) {
      if (pages[i].startChar <= offset) best = i; else break;
    }
    return best;
  }

  async nextPage() {
    if (!this.book) return;
    this._resume = null;   // 用户翻页：朗读断点作废
    const cache = this._pagesCache, index = this.chapterIndex;
    const { pages } = await this._ensurePages(index);
    if (cache !== this._pagesCache || index !== this.chapterIndex || !this.book) return;
    if (this.pageIndex < pages.length - 1) { this.pageIndex++; this._render(); this._afterNav(); }
    else if (this.chapterIndex < this.chapters.length - 1) { await this.gotoChapter(this.chapterIndex + 1, 0); }
    else { toast(I18N.t('lastPage')); }
  }
  async prevPage() {
    if (!this.book || !this._pagesCache.has(this.chapterIndex)) return;
    this._resume = null;   // 用户翻页：朗读断点作废（回到"从当前页头开始朗读"）
    if (this.pageIndex > 0) { this.pageIndex--; this._render(); this._afterNav(); }
    else if (this.chapterIndex > 0) {
      const cache = this._pagesCache, index = this.chapterIndex;
      const { pages } = await this._ensurePages(index - 1);
      if (cache !== this._pagesCache || index !== this.chapterIndex || !this.book) return;
      await this.gotoChapter(index - 1, pages.length - 1);
    } else { toast(I18N.t('firstPage')); }
  }
  async nextChapter() {
    if (this.chapterIndex < this.chapters.length - 1) await this.gotoChapter(this.chapterIndex + 1, 0);
    else toast(I18N.t('lastChapter'));
  }
  async prevChapter() {
    if (this.chapterIndex > 0) await this.gotoChapter(this.chapterIndex - 1, 0);
    else toast(I18N.t('firstChapter'));
  }

  /* 按全书百分比跳转（0~1） */
  async gotoPercent(p) {
    const chars = this.book.chapterChars || [];
    let target = Math.round(p * this._totalChars);
    let ci = 0;
    for (let i = 0; i < chars.length; i++) {
      if (target <= chars[i]) { ci = i; break; }
      target -= chars[i];
      ci = i + 1;
    }
    ci = clampNum(ci, 0, this.chapters.length - 1);
    await this.gotoChapter(ci, -1, target);
  }

  /* ---------- 渲染 ---------- */
  /** 构建一页的 DOM 片段：渲染与「按真实高度分页」共用同一套结构，保证测量即所见 */
  _pageFragment(chapter, lines, withTitle, forMeasure) {
    const frag = document.createDocumentFragment();
    if (withTitle && chapter && chapter.title) {
      const h = document.createElement('div');
      h.className = 'page-title';
      h.textContent = normChapterTitle(chapter.title);
      frag.appendChild(h);
    }
    let cur = null;
    let lastEl = null;
    for (let li = 0; li < lines.length; li++) {
      const ln = lines[li];
      // 图片段落：整块渲染为居中图片，高度与分页预留一致（点开可在新标签看原图）
      if (ln.img) {
        cur = null; lastEl = null;
        const box = document.createElement('div');
        box.className = 'page-img';
        box.dataset.p = ln.p;
        box.style.height = (ln.h || 160) + 'px';
        const url = imgUrlOf(chapter.paras[ln.p]);
        if (url && !forMeasure) {
          const img = document.createElement('img');
          img.src = url;
          img.alt = '';
          img.loading = 'lazy';
          img.decoding = 'async';
          img.referrerPolicy = 'no-referrer';
          img.onerror = () => { img.remove(); box.classList.add('bad'); box.textContent = I18N.t('imgFail'); };
          box.onclick = (ev) => {
            ev.stopPropagation();   // 点图不触发左右翻页
            try { window.open(url, '_blank', 'noopener'); } catch (e) { /* noop */ }
          };
          box.appendChild(img);
        }
        frag.appendChild(box);
        continue;
      }
      const text = chapter.paras[ln.p].slice(ln.s, ln.e);
      if (!cur || cur.p !== ln.p) {
        cur = { p: ln.p };
        const el = document.createElement('p');
        el.className = 'para';
        el.dataset.p = ln.p; el.dataset.s = ln.s; el.dataset.e = ln.e;
        el.textContent = text;
        frag.appendChild(el);
        lastEl = el;
      } else {
        lastEl.dataset.e = ln.e;
        lastEl.textContent += text;
      }
    }
    // 跨页/跨段落的过渡段收紧段距（与 CSS .para.tight 对应），测量与显示保持一致
    for (const el of frag.querySelectorAll('.para')) {
      const p = +el.dataset.p;
      const full = +el.dataset.s === 0 && +el.dataset.e >= chapter.paras[p].length;
      if (!full) el.classList.add('tight');
    }
    return frag;
  }

  /** 真实高度测量器：把一页内容装进同尺寸的隐藏容器里，返回 scrollHeight（>maxH 即超高） */
  _makePageMeasurer(chapter) {
    const src = this.el.content;
    if (!src) return null;
    const W = src.clientWidth, H = src.clientHeight;
    const cssText = src.style.cssText;
    return (lines, withTitle) => {
      const box = document.createElement('div');
      box.id = 'page-content';          // 复用同一套 CSS（测量是同步的，随即移除）
      box.style.cssText = cssText;
      box.style.position = 'fixed';
      box.style.left = '-20000px';
      box.style.top = '0';
      box.style.width = W + 'px';
      box.style.height = H + 'px';
      box.style.visibility = 'hidden';
      box.style.pointerEvents = 'none';
      box.style.zIndex = '-1';
      box.appendChild(this._pageFragment(chapter, lines, withTitle, true));
      document.body.appendChild(box);
      const h = box.scrollHeight;
      box.remove();
      return h;
    };
  }

  _render() {
    const chapter = this.chapters[this.chapterIndex];
    if (!chapter) return;
    const { pages } = this._pagesCache.get(this.chapterIndex) || { pages: [] };
    const page = pages[this.pageIndex] || pages[0];
    const root = this.el.content;
    root.textContent = '';
    this._renderedPage = page ? { chapter, startChar: page.startChar } : null;
    if (!page) return;
    root.appendChild(this._pageFragment(chapter, page.lines, this.pageIndex === 0, false));
    // 折衷保障（零移行、零重排）：仅一次轻量测量——若本页真实渲染高度超出可视区
    // （浏览器断行/行高与估算的残余偏差），允许页内向下滚动看全最后一行；
    // 正常页不加 can-scroll，外观与交互完全不变
    const c = this.el.content;
    // 先移除 can-scroll 再测量：它会给正文加额外底部内边距，留着会让上一次的状态「锁死」，
    // 之后每页都误判为溢出、底部凭空多出一大截空白
    c.classList.remove('can-scroll');
    c.scrollTop = 0;
    if (c.scrollHeight > c.clientHeight + 1) {
      // 渲染后放不下，说明分页时的尺寸和当前窗口不一致（窗口刚缩放 / 字体刚切换等）。
      // 按当前尺寸立刻重排一次，而不是给正文加滚动条；_healing 防递归。
      if (!this._healing) {
        this._healing = true;
        this._repaginateAtCurrentOffset().finally(() => { this._healing = false; });
        return;
      }
      c.classList.add('can-scroll');   // 极端兜底（单行都放不下时才走到这里）
    }
  }

  _currentBookPercent() {
    const prefix = this._prefixChars(this.chapterIndex);
    const { pages } = this._pagesCache.get(this.chapterIndex) || { pages: [{ startChar: 0 }] };
    const page = pages[this.pageIndex] || pages[0];
    return clampNum((prefix + page.startChar) / Math.max(1, this._totalChars), 0, 1);
  }

  _afterNav() {
    const { pages } = this._pagesCache.get(this.chapterIndex) || { pages: [] };
    this.el.pageLabel.textContent = `${this.pageIndex + 1} / ${pages.length || 1}`;
    const p = this._currentBookPercent();
    this.el.percent.textContent = Math.round(p * 100) + '%';
    // 手机端专属百分比（位于「上一章«」左侧）与桌面 #rt-percent 同步
    const pm = document.getElementById('rt-percent-m');
    if (pm) pm.textContent = Math.round(p * 100) + '%';
    // 手机端专属章节页状态（位于百分比左侧）与桌面 #rt-page 同步（如 4 / 10）
    const pmm = document.getElementById('rt-page-m');
    if (pmm) pmm.textContent = this.el.pageLabel.textContent;
    this.bus.emit('reader:page', {
      bookId: this.book.id,
      chapterIndex: this.chapterIndex,
      pageIndex: this.pageIndex,
      percent: p,
      title: normChapterTitle(this.chapters[this.chapterIndex].title),
    });
    this.savePos();
  }

  _persistPosition() {
    if (!this.book) return;
    const prefix = this._prefixChars(this.chapterIndex);
    const { pages } = this._pagesCache.get(this.chapterIndex) || { pages: [] };
    const page = pages[this.pageIndex] || pages[0];
    if (!page) return;
    const percent = this._currentBookPercent();
    this.data.savePosition({
      bookId: this.book.id,
      chapterIndex: this.chapterIndex,
      pageIndex: this.pageIndex,
      percent,
      charOffset: prefix + page.startChar,
    });
  }

  /* ---------- 设置应用 ---------- */
  applySettings(settings) {
    this.settings = settings;
    const content = this.el.content;
    content.style.setProperty('--font-size', settings.fontSize + 'px');
    content.style.fontWeight = String(settings.fontWeight ?? 400);
    content.style.setProperty('--reader-line-height', settings.lineHeight);
    // fontFamily 存的是字体名（旧数据为 serif/kai/sans 三个预设值，同样兼容）
    content.style.fontFamily = fontStackOf(settings.fontFamily,
      settings.fontFamily === 'sans' ? 'sans-serif' : 'serif');
    content.style.width = settings.pageWidth + '%';
    content.classList.toggle('no-indent', !settings.indent);
    this.hotZonesOn = !!settings.hitZone;
    this.tts.setRate(settings.ttsRate);
    this.tts.setVoice(settings.ttsVoice);
    if (this.book && this._metrics) {
      // 读取 clientWidth/Height 会同步触发布局，字体 / 字号刚改也能立即量到真实尺寸再重排
      this._refreshMetrics();
      this._repaginateAtCurrentOffset();
    }
  }

  /* ---------- 划词 ---------- */
  /** 由 App 注入，接收选中的文字和操作类型（speak 或 copy） */
  onSelectionAction = null;

  /* ---------- TTS 朗读 ---------- */
  startReading() {
    if (!this.settings) return;
    if (!this.tts.supported) { toast(I18N.t('noTts'), true); return; }
    this.stopReading();
    this.reading = true;
    this._syncTtsUI();
    this._readCurrentPage();
  }
  stopReading(manual) {
    // 朗读中由用户主动停止：记录「朗读断点」（章/页 + 本页已读到第几句的字符偏移）。
    // 之后若停留在同一页，再点朗读即从停止处继续；若翻走了，翻页路径会清除断点、从页首重读。
    // （无参调用 = 自然结束/切换书/程序性停止，不记录；(_ttsNav 跨章过程)中的点击不记录，避免章/页错位）
    if (manual && this.reading && !this._ttsNav) {
      this._resume = { chapterIndex: this.chapterIndex, pageIndex: this.pageIndex, chars: this._ttsSentStart || 0 };
    }
    this.reading = false;
    this.tts.stop();
    this.el.content.querySelectorAll('.para-tts').forEach(el => el.classList.remove('para-tts'));
    this._syncTtsUI();
  }
  _syncTtsUI() {
    this.el.ttsPlay.textContent = this.reading ? '⏹' : '▶';
    this.bus.emit('tts:state', { reading: this.reading });
  }

  async _readCurrentPage() {
    if (!this.book || !this.chapters) { toast(I18N.t('noBook')); return this.stopReading(); }
    const chapter = this.chapters[this.chapterIndex];
    const { pages } = this._pagesCache.get(this.chapterIndex) || { pages: [] };
    const page = pages[this.pageIndex];
    if (!page) return this.stopReading();
    // 合并本页段落（跨页段落只读本页部分）
    const groups = [];
    for (const ln of page.lines) {
      if (ln.img) continue;   // 图片不朗读
      const last = groups[groups.length - 1];
      const text = chapter.paras[ln.p].slice(ln.s, ln.e);
      if (last && last.p === ln.p) last.text += text;
      else groups.push({ p: ln.p, text });
    }
    // 断点恢复：仅当「记录的章/页 == 当前章/页」时继续；否则（用户已翻走）断点作废、从当前页头开始
    let skip = 0;
    if (this._resume) {
      if (this._resume.chapterIndex === this.chapterIndex && this._resume.pageIndex === this.pageIndex && this._resume.chars > 0) {
        skip = this._resume.chars;
        toast(I18N.t('ttsResume'));
      }
      this._resume = null;
    }
    let spoken = 0;
    for (const g of groups) {
      if (!this.reading) return;
      if (spoken + g.text.length <= skip) { spoken += g.text.length; continue; }  // 整段已读过
      const sentences = splitSentences(g.text);
      let base = spoken;
      for (const s of sentences) {
        if (base >= skip) {
          if (!this.reading) return;
          this._ttsSentStart = base;   // 每句开读前记录页内偏移——主动停止时即断点位置
          await this._speakAndWait(s, g.p);
        }
        base += s.length;
      }
      spoken = base;
    }
    if (!this.reading) return;
    if (this.pageIndex < pages.length - 1) {
      this.pageIndex++;
      this._render();
      this._afterNav();
      await this._readCurrentPage();
    } else if (this.chapterIndex < this.chapters.length - 1) {
      this._ttsNav = true;   // 标记朗读内部跨章，gotoChapter 不清朗读断点
      await this.gotoChapter(this.chapterIndex + 1, 0);
      this._ttsNav = false;
      await this._readCurrentPage();
    } else {
      toast(I18N.t('bookFinished'));
      this.stopReading();
    }
  }
  _speakAndWait(text, paraIndex) {
    return new Promise(resolve => {
      this.tts.enqueue(text, {
        onstart: () => {
          this.el.content.querySelectorAll('.para-tts').forEach(el => el.classList.remove('para-tts'));
          const el = this.el.content.querySelector(`.para[data-p="${paraIndex}"]`);
          if (el) el.classList.add('para-tts');
          this.bus.emit('tts:state', { reading: true, paraIndex });
        },
        onend: resolve,
      });
    });
  }

  /* ---------- UI 事件 ---------- */
  _bindUI() {
    this.el.btnPrev.onclick = () => this.prevPage();
    this.el.btnNext.onclick = () => this.nextPage();
    this.el.chapPrev.onclick = () => this.prevChapter();
    this.el.chapNext.onclick = () => this.nextChapter();
    this.el.toc.onclick = () => this.bus.emit('reader:toc-open');
    // 播放按钮即开关：未在朗读 → 开始（有停止断点且未翻页时自动续播）；朗读中 → 停止（记录断点）
    this.el.ttsPlay.onclick = () => { this.reading ? this.stopReading(true) : this.startReading(); };
    // 全局键盘翻页（输入框/弹窗打开时不劫持按键）
    window.addEventListener('keydown', e => this._onKey(e));
    // 朗读中切后台 / 锁屏 / 屏幕变暗：浏览器会中断语音并可能补偿性快速触发 TTS 回调，
    // 使朗读循环在后台飞跑、唤醒后位置突然前跳很多页。
    // 因此页面隐藏时立即暂停朗读并记录断点——恢复后停留在停止处，点 ▶ 从断点继续。
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden' && this.reading) this.stopReading(true);
    });

    // 点击翻页热区：不用覆盖层（会挡住文本选取、显示手掌光标），
    // 改为正文上的 click 按横坐标判定（左 26% 上页 / 右 26% 下页）
    this.el.content.addEventListener('click', e => {
      // 本次点击用于「关闭弹出的面板」（App 在 pointerdown 关闭时置位）：只关面板、不翻页
      if (this._suppressPageTurn) { this._suppressPageTurn = false; return; }
      if (!this.hotZonesOn || this._hasSelection()) return;
      const r = this.el.content.getBoundingClientRect();
      const rel = (e.clientX - r.left) / Math.max(1, r.width);
      if (rel < 0.26) this.prevPage();
      else if (rel > 0.74) this.nextPage();
    });

    // 触摸滑动
    let tx = 0, ty = 0;
    $('#page-frame').addEventListener('touchstart', e => {
      const t = e.touches[0]; tx = t.clientX; ty = t.clientY;
    }, { passive: true });
    $('#page-frame').addEventListener('touchend', e => {
      const t = e.changedTouches[0];
      const dx = t.clientX - tx, dy = t.clientY - ty;
      if (Math.abs(dx) > 56 && Math.abs(dx) > Math.abs(dy) * 1.4 && !this._hasSelection()) {
        // 本页内容超出可视区（可页内滚动看全）且尚未滚到底时：横向滑动留给查看剩余内容，不翻页
        const c = this.el.content;
        if (c.classList.contains('can-scroll') && c.scrollHeight - c.scrollTop - c.clientHeight > 8) return;
        dx < 0 ? this.nextPage() : this.prevPage();
      }
    }, { passive: true });

    // 划词弹层（移动端：抑制系统菜单，自绘朗读 / 复制工具栏）
    this._popupAt = 0;
    this.el.content.addEventListener('mouseup', e => this._maybeShowSelection(e));
    this.el.content.addEventListener('touchend', e => setTimeout(() => this._maybeShowSelection(e), 120), { passive: true });
    // Android 长按会触发 contextmenu：有选区时拦截，改弹自绘工具栏
    this.el.content.addEventListener('contextmenu', e => {
      if (this._hasSelection()) {
        e.preventDefault();
        this._maybeShowSelection({ clientX: e.clientX, clientY: e.clientY });
      }
    });
    document.addEventListener('mousedown', e => {
      // 触摸结束后的“合成 mousedown”会晚于自绘工具栏弹出，忽略该窗口期内的收起
      if (Date.now() - this._popupAt < 450) return;
      if (!$('#sel-popup').contains(e.target)) this._hideSelection();
    });

    window.addEventListener('resize', debounce(() => {
      if (this.book) this.applySettings(this.settings);
    }, 280));
  }
  _hasSelection() { const s = window.getSelection(); return s && s.toString().trim().length > 0; }
  _onKey(e) {
    if (!this.book) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;   // 保留浏览器/系统组合键
    const t = e.target;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
    // 有弹窗打开时不翻页
    for (const m of document.querySelectorAll('.modal-backdrop')) {
      if (m.style.display !== 'none') return;
    }
    const map = (this.settings && this.settings.keyMap) || DEFAULT_KEYMAP;
    const hit = act => Array.isArray(map[act]) && map[act].includes(e.key);
    if (hit('next')) { e.preventDefault(); this.nextPage(); }
    else if (hit('prev')) { e.preventDefault(); this.prevPage(); }
    else if (hit('chapterStart')) { e.preventDefault(); this.gotoChapter(this.chapterIndex, 0); }
    else if (hit('chapterEnd')) { e.preventDefault(); this.gotoChapter(this.chapterIndex, 1e9); }
  }
  _maybeShowSelection(e) {
    const sel = window.getSelection();
    if (!sel) return;
    const text = sel.toString().trim();
    const anchor = sel.anchorNode;
    if (text.length === 0 || text.length > 500) return this._hideSelection();
    if (anchor && this.el.content.contains(anchor)) {
      const popup = $('#sel-popup');
      popup.innerHTML = '';
      const mk = (label, type) => {
        const b = document.createElement('button');
        b.className = 'sp-btn'; b.textContent = label;
        b.onclick = (ev) => { ev.preventDefault(); ev.stopPropagation(); this._hideSelection(); if (this.onSelectionAction) this.onSelectionAction(text, type); };
        popup.appendChild(b);
      };
      mk(I18N.t('selSpeak'), 'speak');
      const sep = document.createElement('span'); sep.className = 'sp-sep'; popup.appendChild(sep);
      mk(I18N.t('selCopy'), 'copy');
      const x = e.clientX || (this.el.content.clientWidth / 2), y = e.clientY || 100;
      popup.style.left = x + 'px';
      popup.style.top = y + 'px';
      popup.classList.add('show');
      this._popupAt = Date.now();
    } else {
      this._hideSelection();
    }
  }
  _hideSelection() {
    $('#sel-popup').classList.remove('show');
    if (typeof window.getSelection === 'function') {
      try { /* 保留选区，仅隐藏弹层 */ } catch (e) { /* noop */ }
    }
  }
}

/** 把长文本切分为句子（用于朗读队列） */
function splitSentences(text) {
  const out = [];
  let cur = '';
  for (const ch of text) {
    cur += ch;
    if ('。！？!?；;…\n'.includes(ch) || cur.length >= 60) { out.push(cur); cur = ''; }
  }
  if (cur.trim()) out.push(cur);
  if (!out.length && text) out.push(text);
  return out;
}


/* ---------- 12. 备份管理 BackupManager（迁移：导出 / 导入） ---------- */
const APP_VERSION = '1.0.0';

class BackupManager {
  constructor(data) { this.data = data; }

  /** 导出：打包全部书籍内容 + 进度 + 设置为一个 JSON 文件 */
  async export() {
    const prog = progressUI();
    prog.show(I18N.t('progCollect')); prog.set(0.15); prog.setSub(I18N.t('progReadDb'));
    const data = await this.data.exportAll();
    prog.set(0.7); prog.setSub(I18N.t('progPackJson'));
    const chapters = data.chapters.reduce((n, c) => n + (c.items ? c.items.length : 0), 0);
    const payload = {
      app: 'Offline Novel Reader',
      appVersion: APP_VERSION,
      schema: 1,
      exportedAt: nowStamp(),
      counts: {
        books: data.books.length,
        chapters,
        positions: data.positions.length,
        settings: data.settings.length,
        totalChars: data.books.reduce((n, b) => n + (b.totalChars || 0), 0),
      },
      data,
    };
    await new Promise(r => setTimeout(r, 30)); // 让进度渲染一下
    prog.set(0.9);
    const json = JSON.stringify(payload);
    const blob = new Blob([json], { type: 'application/json' });
    const d = new Date();
    const pad = n => String(n).padStart(2, '0');
    const name = `novel-reader-backup-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}.json`;
    downloadBlob(name, blob);
    prog.done();
    return { name, counts: payload.counts };
  }

  /** 解析备份文件 */
  parse(text) {
    let payload;
    try { payload = JSON.parse(text); } catch (e) { throw new Error(I18N.t('errBackupJson')); }
    if (!payload || payload.schema !== 1 || !payload.data || !Array.isArray(payload.data.books)) {
      throw new Error(I18N.t('errBackupSchema'));
    }
    return payload;
  }

  /** 导入: mode = 'merge'(合并去重) | 'overwrite'(覆盖) */
  async import(payload, mode, onTick) {
    const prog = progressUI();
    prog.show(mode === 'overwrite' ? I18N.t('progOverwrite') : I18N.t('progMerge'));
    prog.set(0.1);
    prog.setSub(I18N.t('progBooks', { n: payload.data.books.length }));
    const report = await this.data.importAll(payload.data, mode, onTick);
    prog.set(1); prog.done();
    return report;
  }

  static summarize(data) {
    return {
      books: (data.books || []).length,
      chapters: (data.chapters || []).reduce((n, c) => n + (c.items ? c.items.length : 0), 0),
      positions: (data.positions || []).length,
    };
  }
}

/* ---------- 13. 应用门面 App（Facade：组装各模块 + 绑定 UI） ---------- */
class App {
  constructor() {
    this.bus = new EventBus();
    this.settings = { ...App.DEFAULT_SETTINGS };
    this._activeBookId = null;
    this._searchTerm = '';
    this._tocCollapsed = new Set();   // 目录中已折叠的卷（按卷起始章节下标记录）
  }

  static get DEFAULT_SETTINGS() {
    return {
      lang: '',           // '' = 跟随浏览器语言自动检测
      theme: 'light',
      fontSize: 18,
      fontWeight: 400,
      lineHeight: 1.9,
      fontFamily: 'serif',
      pageWidth: 84,
      hitZone: true,
      indent: true,
      ttsRate: 1,
      ttsVoice: '',
      awakeDur: 0,          // 屏幕常亮时长（分钟）：0=默认（跟随系统熄屏），5/30/60/120/300 分钟
      toolbarPinned: true,  // 顶栏是否常驻（false = 仅在鼠标靠近页面顶部时滑出）
      keyMap: normalizeKeyMap(null),   // 翻页 / 章首章末快捷键
      pageTitle: '',        // 自定义浏览器标签页标题（空 = 使用应用默认标题）
    };
  }

  /* ---------- 屏幕常亮（Screen Wake Lock）---------- */
  /** 应用常亮设置：duration 内保持屏幕点亮；Chrome 要求全屏/PWA 才授予常亮，
      请求失败时自动进入全屏重试；到期 / 切回「默认」时释放并退出为常亮进入的全屏 */
  _applyWakeLock() {
    // 清理既有
    if (this._wakeTimer) { clearTimeout(this._wakeTimer); this._wakeTimer = null; }
    if (this._wakeSentinel) { const s = this._wakeSentinel; this._wakeSentinel = null; try { s.release(); } catch (e) { /* 已释放 */ } }
    const dur = (this.settings && this.settings.awakeDur) || 0;
    if (!dur) {
      this._wakeUntil = 0;
      this._exitWakeFullscreen();
      return;
    }
    if (!navigator.wakeLock || !navigator.wakeLock.request) { toast(I18N.t('awakeNo'), true); return; }
    if (document.visibilityState !== 'visible') return;   // 后台时浏览器策略不允许；回前台由 visibilitychange 续期
    const remain = this._wakeUntil ? Math.max(0, this._wakeUntil - Date.now()) : dur * 60000;
    if (remain <= 0) {
      this._wakeUntil = 0;                 // 窗口已过期：释放并退出全屏，恢复默认熄屏
      this._exitWakeFullscreen();
      return;
    }
    this._wakeUntil = Date.now() + remain;
    this._requestWake(remain);
  }
  /** 请求常亮：失败（非全屏被拒）→ 进入全屏后重试一次；仍失败则提示 */
  async _requestWake(remain) {
    const grant = async () => {
      const s = await navigator.wakeLock.request('screen');
      this._wakeSentinel = s;
      if (s.addEventListener) s.addEventListener('release', () => { if (this._wakeSentinel === s) this._wakeSentinel = null; });
      this._wakeTimer = setTimeout(() => this._applyWakeLock(), remain);  // 到点按时长释放
    };
    try {
      await grant();
    } catch (err) {
      // Chrome：screen 常亮要求全屏/PWA——自动进入全屏后重试
      if (!document.fullscreenElement) {
        try { await document.documentElement.requestFullscreen(); } catch (e) { /* 不支持/被拒绝 */ }
      }
      try {
        await grant();
        toast(I18N.t('awakeFs'));
      } catch (e2) {
        toast(I18N.t('awakeFail'), true);
      }
    }
  }
  /** 常亮结束（切回默认 / 窗口到期）：退出为常亮而进入的全屏 */
  _exitWakeFullscreen() {
    if (document.fullscreenElement && this._wakeFs) {
      this._wakeFs = false;
      try { document.exitFullscreen(); } catch (e) { /* 忽略 */ }
    }
  }

  async init() {
    // ---- 存储层（IndexedDB 优先，localStorage 降级）----
    this.adapter = await App._pickAdapter();
    await this.adapter.deleteSettings(RETIRED_SETTINGS).catch(e => console.warn('清理旧设置失败：', e));
    this.data = new DataManager(this.adapter, this.bus);
    this.data._worker = TextWorker.create();

    // ---- 设置 ----
    for (const key of Object.keys(App.DEFAULT_SETTINGS)) {
      this.settings[key] = await this.data.getSetting(key, App.DEFAULT_SETTINGS[key]);
    }
    this.settings.fontWeight = App._normalizeFontWeight(this.settings.fontWeight);
    this.settings.keyMap = normalizeKeyMap(this.settings.keyMap);
    // ---- 界面语言（设置优先，未设置时跟随浏览器语言）----
    const detect = () => (navigator.language || navigator.languages?.[0] || '').toLowerCase().startsWith('zh') ? 'zh' : 'en';
    I18N.lang = (this.settings.lang === 'zh' || this.settings.lang === 'en') ? this.settings.lang : detect();
    if (this.settings.lang !== I18N.lang) {
      this.settings.lang = I18N.lang;
      this.data.setSetting('lang', I18N.lang).catch(() => {});
    }
    I18N.applyStatic();
    this._applyDocTitle();
    this._applySettings();
    this._applyToolbarPin(this.settings.toolbarPinned !== false, false);

    this.backup = new BackupManager(this.data);

    // ---- 阅读器 ----
    this.reader = new Reader(this.bus);
    this.reader.data = this.data;
    this.reader.settings = this.settings;
    this.reader.onSelectionAction = (text, type) => this._handleSelection(text, type);
    this.reader.applySettings(this.settings);

    // ---- 事件与 UI ----
    this._wireBus();
    this._migrateLegacyFont();
    this._buildFontPicker();
    this._bindUI();
    this._renderKeyBindings();
    this._syncStatusHint();
    await this.refreshBooks();

    // ---- 状态栏 ----
    $('#st-db').textContent = this.adapter.mode === 'indexeddb' ? I18N.t('stDbIdb') : I18N.t('stDbLs');
    $('#st-worker').textContent = I18N.t('stWorker', { m: I18N.t(this.data._worker.available ? 'workerReady' : 'workerMain') });
    $('#st-book').textContent = I18N.t('noBook');
    this._fillRateSelect('#tts-rate');
    this._fillAwakeSelect();
    this._fillSettingSelects();
    // 阅读区常显：即使尚未打开书（书库为空 / 未恢复上次阅读），工具栏也保持可见；
    // 打开书后 openBook 里再次 add('show') 幂等无副作用
    $('#reader').classList.add('show', 'no-book');
    this._voices = [];
    this.reader.tts.onVoices(voices => { this._voices = voices; this._fillVoiceSelect(voices); });

    // ---- 恢复上次阅读的书籍 ----
    const lastId = await this.data.getSetting('lastBookId', null);
    if (lastId) {
      const book = await this.data.getBook(lastId);
      if (book) await this.openBook(book.id);
    }

    document.body.dataset.ready = '1';
    console.info(`[NovelReader] v${APP_VERSION} 就绪 · 存储: ${this.adapter.mode}`);
  }

  static async _pickAdapter() {
    try {
      const a = new IndexedDBAdapter();
      await a.init();
      return a;
    } catch (e) {
      console.warn('IndexedDB 不可用，降级为 localStorage：', e);
    }
    try {
      return new LocalStorageAdapter();
    } catch (e) {
      toast(I18N.t('noStorage'), true, 6000);
      throw e;
    }
  }

  /* ---------- 设置 ---------- */
  static _normalizeFontWeight(value) {
    const weight = Number(value);
    return Number.isInteger(weight) && weight >= 100 && weight <= 900 ? weight : App.DEFAULT_SETTINGS.fontWeight;
  }

  async setSetting(key, value) {
    if (key === 'fontWeight') value = App._normalizeFontWeight(value);
    this.settings[key] = value;
    await this.data.setSetting(key, value);
    // 仅影响阅读排版的设置需要重排页面；其余即时生效即可
    const layoutKeys = new Set(['theme', 'fontSize', 'fontWeight', 'lineHeight', 'fontFamily', 'pageWidth', 'hitZone', 'indent']);
    if (layoutKeys.has(key)) {
      this._applySettings();
    } else if (key === 'ttsRate') {
      this.reader.tts.setRate(value);
      this._syncSettingsDialog();
    } else if (key === 'ttsVoice') {
      this.reader.tts.setVoice(value);
    } else if (key === 'pageTitle') {
      this._applyDocTitle();
      this._syncSettingsDialog();
    } else if (key === 'keyMap') {
      this._renderKeyBindings();
      this._syncStatusHint();
      this._syncSettingsDialog();
    } else if (key === 'toolbarPinned') {
      this._applyToolbarPin(!!value);
    } else {
      this._syncSettingsDialog();
    }
  }
  _applySettings() {
    document.body.dataset.theme = this.settings.theme;
    if (this.reader) this.reader.applySettings(this.settings);
    this._syncSettingsDialog();
  }
  _syncSettingsDialog() {
    $('#set-theme').value = this.settings.theme;
    $('#set-fontsize').value = String(this.settings.fontSize);
    $('#set-fontweight').value = String(this.settings.fontWeight);
    this._previewFontWeight(String(this.settings.fontWeight));
    $('#set-lineheight').value = String(this.settings.lineHeight);
    this._syncFontPicker();
    $('#set-pagewidth').value = String(this.settings.pageWidth);
    const pt = $('#set-pagetitle');
    if (pt && document.activeElement !== pt) pt.value = this.settings.pageTitle || '';
    $('#set-hitzone').checked = !!this.settings.hitZone;
    $('#set-indent').checked = !!this.settings.indent;
  }

  /* ---------- 阅读字体选择器 ---------- */
  /** 当前字体是否属于内置候选（空 = 自动；旧预设键 serif/kai/sans 也算内置） */
  _isBuiltinFont(name) {
    if (!name || FONT_PRESETS[name]) return true;
    return FONT_GROUPS.some(g => g.families.includes(name));
  }
  /** 旧版本只有 serif / kai / sans 三个预设键：迁移成同组里本机已装的具体字体名 */
  _migrateLegacyFont() {
    const cur = this.settings.fontFamily;
    const groupKey = FONT_LEGACY_GROUP[cur];
    if (!groupKey) return cur;
    const grp = FONT_GROUPS.find(g => g.key === groupKey);
    const installed = grp ? grp.families.filter(f => FontDetector.has(f)) : [];
    const next = installed[0] || '';
    this.settings.fontFamily = next;
    this.data.setSetting('fontFamily', next).catch(() => {});
    return next;
  }
  /** 构建下拉：首项「自动」，然后只列出本机确实安装了的候选字体，末尾附「自定义字体…」 */
  _buildFontPicker() {
    const sel = $('#set-fontfamily');
    if (!sel) return;
    const cur = this.settings.fontFamily;
    sel.innerHTML = '';
    const auto = document.createElement('option');
    auto.value = '';
    auto.textContent = I18N.t('fontAuto');
    sel.appendChild(auto);
    for (const g of FONT_GROUPS) {
      const installed = g.families.filter(f => FontDetector.has(f));
      if (!installed.length) continue;
      const grp = document.createElement('optgroup');
      grp.label = I18N.t(g.key);
      for (const f of installed) {
        const o = document.createElement('option');
        o.value = f; o.textContent = f;
        grp.appendChild(o);
      }
      sel.appendChild(grp);
    }
    const custom = document.createElement('option');
    custom.value = App.CUSTOM_FONT;
    custom.textContent = I18N.t('fontCustom');
    sel.appendChild(custom);
    sel.value = this._isBuiltinFont(cur) ? (cur || '') : App.CUSTOM_FONT;
  }
  /** 同步自定义字体输入框的显示与值、以及示例文字 */
  _syncFontPicker() {
    const sel = $('#set-fontfamily');
    const box = $('#set-customfont');
    if (!sel || !box) return;
    const cur = this.settings.fontFamily;
    const builtin = this._isBuiltinFont(cur);
    sel.value = builtin ? (cur || '') : App.CUSTOM_FONT;
    box.style.display = builtin ? 'none' : '';
    if (document.activeElement !== box) box.value = builtin ? '' : cur;
    const sample = $('#font-sample');
    if (sample) sample.style.fontFamily = fontStackOf(cur, 'serif');
  }
  _previewFontWeight(value) {
    $('#set-fontweight-value').value = value;
    $('#font-sample').style.fontWeight = value;
  }
  static get CUSTOM_FONT() { return '__custom__'; }

  /* ---------- 浏览器标签页标题 ---------- */
  _applyDocTitle() {
    const custom = String(this.settings.pageTitle || '').trim();
    document.title = custom || I18N.t('appTitle');
  }
  /* ---------- 状态栏提示（随快捷键设置更新） ---------- */
  _syncStatusHint() {
    const el = $('#st-hint');
    if (!el) return;
    const map = normalizeKeyMap(this.settings.keyMap);
    const one = keys => (keys && keys.length ? App._fmtKey(keys[0]) : '—');
    el.textContent = I18N.t('stHint', { prev: one(map.prev), next: one(map.next) });
  }

  /* ---------- 顶栏：固定 / 自动隐藏 ---------- */
  _syncPinUI() {
    const btn = $('#btn-pin');
    if (!btn) return;
    const pinned = this.settings.toolbarPinned !== false;
    btn.classList.toggle('on', pinned);
    btn.textContent = pinned ? '📌' : '📍';
    btn.title = I18N.t(pinned ? 'pinOn' : 'pinOff');
    btn.setAttribute('aria-pressed', pinned ? 'true' : 'false');
  }
  /** 应用固定状态；reflow=true 时（有书）重新分页以适配新增/释放的工具栏高度 */
  _applyToolbarPin(pinned, reflow = true) {
    const root = $('#reader');
    if (!root) return;
    root.classList.toggle('auto-hide', !pinned);
    root.classList.remove('bar-show');
    this._syncPinUI();
    if (reflow && this.reader && this.reader.book) {
      requestAnimationFrame(() => requestAnimationFrame(() => this.reader.applySettings(this.settings)));
    }
  }

  /* ---------- 快捷键自定义 ---------- */
  static _fmtKey(k) {
    return ({ ' ': 'Space', ArrowLeft: '←', ArrowRight: '→', ArrowUp: '↑', ArrowDown: '↓',
      PageUp: 'PgUp', PageDown: 'PgDn', Escape: 'Esc', '\\': '\\' })[k]
      || (k.length === 1 ? k.toUpperCase() : k);
  }
  _renderKeyBindings() {
    const host = $('#key-bindings');
    if (!host) return;
    const map = normalizeKeyMap(this.settings.keyMap);
    const labels = { prev: I18N.t('kbPrev'), next: I18N.t('kbNext'), chapterStart: I18N.t('kbStart'), chapterEnd: I18N.t('kbEnd') };
    host.innerHTML = '';
    for (const act of KEY_ACTIONS) {
      const row = document.createElement('div');
      row.className = 'kb-row';
      row.dataset.act = act;
      const label = document.createElement('span');
      label.className = 'kb-label';
      label.textContent = labels[act];
      const keys = document.createElement('span');
      keys.className = 'kb-keys';
      if (!map[act].length) {
        const em = document.createElement('span');
        em.className = 'kb-empty';
        em.textContent = I18N.t('kbEmpty');
        keys.appendChild(em);
      }
      for (const k of map[act]) {
        const kb = document.createElement('kbd');
        kb.textContent = App._fmtKey(k);
        kb.title = I18N.t('kbRemove');
        kb.onclick = () => {
          const next = normalizeKeyMap(this.settings.keyMap);
          next[act] = next[act].filter(x => x !== k);
          this.setSetting('keyMap', next);
        };
        keys.appendChild(kb);
      }
      const add = document.createElement('button');
      add.className = 'kb-btn kb-add';
      add.textContent = '＋';
      add.title = I18N.t('kbAdd');
      add.onclick = () => this._beginKeyCapture(act);
      const reset = document.createElement('button');
      reset.className = 'kb-btn kb-reset';
      reset.textContent = '↺';
      reset.title = I18N.t('kbReset');
      reset.onclick = () => {
        const next = normalizeKeyMap(this.settings.keyMap);
        next[act] = DEFAULT_KEYMAP[act].slice();
        this.setSetting('keyMap', next);
      };
      row.append(label, keys, add, reset);
      host.appendChild(row);
    }
    if (this._keyCapture) {
      const row = host.querySelector(`.kb-row[data-act="${this._keyCapture.act}"] .kb-add`);
      if (row) { row.textContent = I18N.t('kbCapture'); row.parentElement.classList.add('capturing'); }
    }
  }
  /** 进入「记录按键」状态：下一次按键写入该动作（Esc 取消） */
  _beginKeyCapture(act) {
    this._keyCapture = { act };
    this._renderKeyBindings();
  }

  /* ---------- 书库 ---------- */
  async refreshBooks() {
    const books = await this.data.listBooks();
    this._books = books;
    this._renderBookList();
  }

  _renderBookList() {
    const ul = $('#book-list');
    const term = this._searchTerm.trim().toLowerCase();
    ul.innerHTML = '';
    for (const b of this._books) {
      if (term && !(b.title || '').toLowerCase().includes(term) && !(b.author || '').toLowerCase().includes(term)) continue;
      const li = document.createElement('li');
      li.className = 'book-item' + (b.id === this._activeBookId ? ' active' : '');
      li.dataset.id = b.id;
      const pct = Math.round((b.percent || 0) * 100);
      const first = (b.title || I18N.t('bookCover')).trim().charAt(0) || I18N.t('bookCover');
      const meta = [
        b.chapterCount ? I18N.t('metaChap', { n: b.chapterCount }) : '',
        I18N.t('metaChars', { n: fmtNum(b.totalChars) }),
        pct > 0 ? I18N.t('metaRead', { p: pct }) : I18N.t('metaUnread'),
        b.lastReadAt ? App._timeAgo(b.lastReadAt) : '',
      ].filter(Boolean).join(' · ');
      li.innerHTML = `
        <div class="cover">${escapeHtml(first)}</div>
        <div class="info">
          <div class="b-title">${escapeHtml(b.title || I18N.t('untitled'))}</div>
          <div class="b-meta">${escapeHtml(meta)}</div>
          <div class="b-progress"><i style="width:${Math.min(100, Math.max(0, pct))}%"></i></div>
        </div>
        <button class="b-del" title="${I18N.t('delBookTitle')}">✕</button>
      `;
      li.onclick = (e) => {
        if (e.target.closest('.b-del')) return;
        this.openBook(b.id);
      };
      li.querySelector('.b-del').onclick = (e) => {
        e.stopPropagation();
        this._deleteBook(b);
      };
      ul.appendChild(li);
    }
    if (!ul.children.length) {
      ul.innerHTML = '<li style="padding:18px 12px;color:var(--muted);font-size:12.5px;line-height:1.8">'
        + (this._searchTerm ? I18N.t('listEmptySearch') : I18N.t('listEmptyHtml'))
        + '</li>';
    }
  }
  static _timeAgo(ts) {
    const diff = Date.now() - ts;
    if (diff < 60000) return I18N.t('timeAgoJust');
    if (diff < 3600000) return I18N.t('timeAgoMin', { n: Math.floor(diff / 60000) });
    if (diff < 86400000) return I18N.t('timeAgoHour', { n: Math.floor(diff / 3600000) });
    return I18N.t('timeAgoDay', { n: Math.floor(diff / 86400000) });
  }

  async openBook(id) {
    const book = await this.data.getBook(id);
    if (!book) { toast(I18N.t('bookMissing'), true); return; }
    this._activeBookId = id;
    this.data.setSetting('lastBookId', id).catch(() => {});
    this._renderBookList();
    await this.reader.openBook(book);
    // 打开书籍后收起书库面板（移动端抽屉）
    $('#sidebar').classList.remove('open');
    $('#st-book').textContent = book.title;
    this.bus.emit('app:book-open', book);
  }

  async _deleteBook(book) {
    const ok = await confirmDialog({
      title: I18N.t('deleteTitle'),
      message: I18N.t('deleteMsgHtml', { title: escapeHtml(book.title) }),
      okText: I18N.t('deleteOk'), danger: true,
    });
    if (!ok) return;
    await this.data.deleteBook(book.id);
    if (this._activeBookId === book.id) {
      this._activeBookId = null;
      this.reader.closeBook();
      $('#st-book').textContent = I18N.t('noBook');
    }
    await this.refreshBooks();
    toast(I18N.t('deletedMsg', { title: book.title }));
  }

  /* ---------- 导入小说 ---------- */
  async importFiles(files) {
    let lastBook = null;
    const list = [...files].filter(f => /\.(txt|md|text)$/i.test(f.name) || f.type.startsWith('text/'));
    if (!list.length) { toast(I18N.t('noTxtFiles'), true); return; }
    const prog = progressUI();
    for (let i = 0; i < list.length; i++) {
      const f = list[i];
      prog.show(I18N.t('importing', { a: i + 1, b: list.length }));
      prog.setSub(f.name);
      prog.set((i) / Math.max(1, list.length));
      try {
        const buf = await f.arrayBuffer();
        const { text, encoding } = decodeTextBytes(buf);
        const title = f.name.replace(/\.(txt|md|text)$/i, '').trim() || I18N.t('untitled');
        const book = await this._importText({ title, sourceName: f.name, text, encoding });
        if (book) lastBook = book;
      } catch (e) {
        console.error(e);
        toast(I18N.t('importFail', { name: f.name, msg: e.message }), true);
      }
    }
    prog.set(1); prog.done();
    await this.refreshBooks();
    if (lastBook) await this.openBook(lastBook.id);
  }

  async _importText({ title, sourceName, text, encoding }) {
    const { duplicate, book } = await this.data.importText({ title, sourceName, text });
    if (duplicate) {
      // 进度层 z-index(95) 高于确认框(90)，不先收起会挡住弹窗导致「卡住」
      progressUI().done();
      const ok = await confirmDialog({
        title: I18N.t('dupTitle'),
        message: I18N.t('dupMsgHtml', { title: escapeHtml(book.title) }),
        okText: I18N.t('dupOk'), danger: true,
      });
      if (!ok) return null;
      await this.data.replaceBook({ id: book.id, title, sourceName, text });
      toast(I18N.t('reimported', { title }));
      return { id: book.id, title };
    }
    toast(I18N.t('imported', { title }));
    return { id: book.id, title };
  }

  /* ---------- 划词操作 ---------- */
  _handleSelection(text, type) {
    switch (type) {
      case 'speak':
        this._speakSelection(text);
        break;
      case 'copy': {
        // 桌面与移动端行为一致：不弹窗。优先异步 Clipboard API；失败（file:// / 旧浏览器）
        // 降级为隐藏 textarea + execCommand('copy')，移动端也不会弹任何提示框
        const done = () => toast(I18N.t('copied'));
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(text).then(done).catch(() => this._fallbackCopy(text, done));
        } else {
          this._fallbackCopy(text, done);
        }
        break;
      }
    }
  }
  /** 剪贴板降级复制：隐藏 textarea + execCommand('copy')（file:// / 移动端旧浏览器），不弹任何提示框 */
  _fallbackCopy(text, done) {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed; top:-9999px; left:-9999px; opacity:0; width:1px; height:1px';
    document.body.appendChild(ta);
    ta.select();
    ta.setSelectionRange(0, text.length);
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
    document.body.removeChild(ta);
    if (ok) done();
    else toast(I18N.t('copyFail'), true);
  }
  _speakSelection(text) {
    if (!this.reader.tts.supported) { toast(I18N.t('noTts'), true); return; }
    this.reader.stopReading();
    this.reader.tts.speakOnce(text, this.settings.ttsRate, this.settings.ttsVoice, () => {});
    toast(I18N.t('speakingSel'));
  }

  /** 界面语言切换（中 / EN） */
  async _switchLang() {
    const next = I18N.lang === 'zh' ? 'en' : 'zh';
    I18N.lang = next;
    this.settings.lang = next;
    try { await this.data.setSetting('lang', next); } catch (e) { /* 设置项保底失败不阻塞切换 */ }
    I18N.applyStatic();
    this._applyDocTitle();             // 标签页自定义标题（语言切换后保持）
    this._syncPinUI();                 // 固定按钮提示语
    this._renderKeyBindings();         // 快捷键动作名随语言更新
    this._syncStatusHint();            // 状态栏快捷键提示
    this._buildFontPicker();           // 字体分组名 / 自定义项文案
    this._renderBookList();            // 书库空状态 / 元信息文案
    this._fillVoiceSelect(this._voices || []); // 默认发音人
    this._fillAwakeSelect();            // 常亮时长（选项文案随语言重填）
    $('#st-book').textContent = this.reader.book ? this.reader.book.title : I18N.t('noBook');
    $('#st-tts').textContent = this.reader.reading ? I18N.t('stReading') : '';
    if ($('#dlg-chapters').style.display !== 'none') this._openToc();
  }

  /** 「更多功能」面板的低频动作（对应按钮 data-action） */
  _moreAction(action) {
    if (action === 'help') { $('#dlg-help').style.display = 'flex'; }
    else if (action === 'export') { this.exportBackup(); }
    else if (action === 'import-backup') { $('#backup-input').click(); }
    else if (action === 'paste') { $('#dlg-paste').style.display = 'flex'; }
    else if (action === 'import') { $('#file-input').click(); }
    else if (action === 'lang') { this._switchLang(); }
  }

  async exportBackup() {
    try {
      const { name, counts } = await this.backup.export();
      toast(I18N.t('exportedMsg', { name, books: counts.books, chapters: counts.chapters, chars: fmtNum(counts.totalChars) }));
    } catch (e) {
      console.error(e);
      toast(I18N.t('exportFail', { msg: e.message }), true);
    }
  }

  async importBackupFile(file) {
    try {
      const text = await file.text();
      const payload = this.backup.parse(text);
      const sum = BackupManager.summarize(payload.data);
      const counts = payload.counts;

      const mode = await App._threeWay({
        title: I18N.t('importTitle'),
        message:
          I18N.t('bkFileHtml', { name: escapeHtml(file.name) }) +
          I18N.t('bkTimeHtml', { t: escapeHtml(payload.exportedAt || '—') }) +
          I18N.t('bkContainsHtml', { books: sum.books, chapters: sum.chapters, positions: sum.positions }) +
          (counts ? I18N.t('bkCharsHtml', { chars: fmtNum(counts.totalChars) }) : '') +
          I18N.t('bkMergeHtml') +
          I18N.t('bkOverwriteHtml'),
        okText: I18N.t('mergeOk'),
        extraText: I18N.t('overwriteExtra'),
      });
      if (!mode) return;
      if (mode === 'extra') {
        const c = await confirmDialog({
          title: I18N.t('confirmOverwriteTitle'),
          message: I18N.t('confirmOverwriteMsgHtml'),
          okText: I18N.t('confirmOverwriteOk'), danger: true,
        });
        if (!c) return;
      }
      const report = await this.backup.import(payload, mode === 'extra' ? 'overwrite' : 'merge');
      // 重新加载
      this._books = null;
      this.reader.closeBook();
      this._activeBookId = null;
      await this.refreshBooks();
      const lastId = await this.data.getSetting('lastBookId', null);
      if (lastId) {
        const book = await this.data.getBook(lastId);
        if (book) await this.openBook(book.id);
      }
      toast(I18N.t('importDone', { books: report.books, chapters: report.chapters, positions: report.positions, skipped: report.skipped }));
    } catch (e) {
      console.error(e);
      toast(I18N.t('importFail', { msg: e.message }), true);
    }
  }

  /** 三按钮选择框：resolve('ok' | 'extra' | false) */
  static _threeWay({ title, message, okText, extraText }) {
    return new Promise(resolve => {
      const dlg = $('#dlg-confirm');
      $('#cf-title').textContent = title;
      $('#cf-message').innerHTML = message;
      $('#cf-ok').textContent = okText;
      $('#cf-ok').className = 'btn primary';
      let extraBtn = $('#cf-extra');
      if (!extraBtn) {
        extraBtn = document.createElement('button');
        extraBtn.id = 'cf-extra';
        $('#cf-cancel').after(extraBtn);
      }
      extraBtn.textContent = extraText;
      extraBtn.className = 'btn danger';
      extraBtn.style.display = '';
      const close = v => {
        dlg.style.display = 'none';
        $('#cf-ok').onclick = $('#cf-cancel').onclick = extraBtn.onclick = null;
        resolve(v);
      };
      $('#cf-ok').onclick = () => close('ok');
      $('#cf-cancel').onclick = () => close(false);
      extraBtn.onclick = () => close('extra');
      dlg.style.display = 'flex';
    });
  }

  /* ---------- 目录 ---------- */
  _openToc() {
    if (!this.reader.book) return;
    const book = this.reader.book;
    const ul = $('#toc-list');
    ul.innerHTML = '';
    const titles = book.chapterTitles || this.reader.chapters.map(c => c.title);
    $('#toc-title').textContent = I18N.t('tocTitle') + ' · ' + book.title + ' (' + titles.length + ')';

    // 卷 → 章节下标范围；无卷书籍保持原扁平列表
    const vols = Array.isArray(book.volumes) ? book.volumes.slice() : [];
    const volStartOf = new Array(titles.length).fill(-1);   // 每一章所属卷的起始下标（-1 = 卷前 / 无卷）
    vols.forEach((v, vi) => {
      const end = vi + 1 < vols.length ? vols[vi + 1].start : titles.length;
      for (let i = Math.max(0, v.start); i < end && i < titles.length; i++) volStartOf[i] = v.start;
    });
    const volByStart = new Map(vols.map(v => [v.start, v]));
    const curVolStart = this.reader.chapterIndex >= 0 ? volStartOf[this.reader.chapterIndex] : -1;
    if (curVolStart >= 0) this._tocCollapsed.delete(curVolStart);   // 当前卷总是展开
    const collapsed = this._tocCollapsed;

    let lastVol = -2;   // -2 与「无卷」的 -1 区分
    let volList = null; // 当前卷的章节容器（卷外章节直接挂在 ul 上）
    titles.forEach((t, i) => {
      const vs = volStartOf[i];
      if (vs >= 0 && vs !== lastVol) {
        const v = volByStart.get(vs);
        const vi = vols.findIndex(x => x.start === vs);
        const count = (vi + 1 < vols.length ? vols[vi + 1].start : titles.length) - vs;
        // 每个卷包一层容器：卷标题只在自己的卷内吸顶，滚到卷末会被顶走，
        // 多个卷标题就不会同时叠在顶部
        const grp = document.createElement('li');
        grp.className = 'toc-group';
        const hd = document.createElement('div');
        hd.className = 'toc-vol';
        hd.dataset.vol = String(vs);
        if (collapsed.has(vs)) { hd.classList.add('collapsed'); grp.classList.add('collapsed'); }
        hd.innerHTML = `<span class="tv-arrow">▾</span><span class="tv-title">${escapeHtml(v ? v.title : '')}</span>`
          + `<span class="tv-count">${I18N.t('metaChap', { n: count })}</span>`;
        hd.onclick = () => {
          const nowCollapsed = !collapsed.has(vs);
          if (nowCollapsed) collapsed.add(vs); else collapsed.delete(vs);
          hd.classList.toggle('collapsed', nowCollapsed);
          grp.classList.toggle('collapsed', nowCollapsed);
        };
        volList = document.createElement('ul');
        volList.className = 'toc-chapters';
        grp.appendChild(hd);
        grp.appendChild(volList);
        ul.appendChild(grp);
        lastVol = vs;
      }
      const li = document.createElement('li');
      li.className = 'toc-ch' + (vs >= 0 ? ' under-vol' : '');
      li.innerHTML = `<span class="ci">${i + 1}</span>${escapeHtml(normChapterTitle(t))}`;
      if (i === this.reader.chapterIndex) li.classList.add('current');
      li.onclick = () => {
        $('#dlg-chapters').style.display = 'none';
        this.reader.gotoChapter(i, 0);
      };
      (volList && vs >= 0 ? volList : ul).appendChild(li);
    });
    $('#dlg-chapters').style.display = 'flex';
    // 打开目录时定位到当前章节（居中显示），而不是从第一章开始。
    // 立刻滚一次，下一帧再滚一次：弹窗刚显示时布局可能还没稳定。
    const curLi = ul.querySelector('li.current');
    if (curLi) {
      const centerOnCurrent = () => {
        if (!ul.clientHeight) return;
        // 用 offsetTop/offsetHeight（布局值）而不是 getBoundingClientRect：
        // 弹窗有缩放进入动画，rect 会带上 transform，算出来会偏
        ul.scrollTop = Math.max(0, curLi.offsetTop - (ul.clientHeight - curLi.offsetHeight) / 2);
      };
      centerOnCurrent();
      requestAnimationFrame(centerOnCurrent);
    }
  }

  /* ---------- 事件总线 ---------- */
  _wireBus() {
    this.bus.on('books:changed', () => this.refreshBooks());
    this.bus.on('reader:page', (info) => {
      $('#st-chapter').textContent = (info.title || '').slice(0, 30);
    });
    this.bus.on('reader:toc-open', () => this._openToc());
    this.bus.on('tts:state', (s) => {
      $('#st-tts').textContent = s.reading ? I18N.t('stReading') : '';
    });
    this.bus.on('settings:changed', () => { /* 已经即时应用 */ });
  }

  /* ---------- UI 事件绑定 ---------- */
  _bindUI() {
    // 书库图标 = 原 ☰ 的开关书库功能；菜单按钮已移除
    $('#tb-logo').onclick = () => $('#sidebar').classList.toggle('open');
    $('#btn-import').onclick = () => $('#file-input').click();
    // 粘贴导入 / 帮助弹窗：打开入口已移到「更多功能」面板（data-action），此处仅绑定关闭与点遮罩关闭
    bindModal($('#dlg-paste'));
    bindModal($('#dlg-help'));
    $('#paste-ok').onclick = async () => {
      const title = $('#paste-title').value.trim();
      const text = $('#paste-text').value;
      if (!title) { toast(I18N.t('needTitle')); return; }
      if (!text.trim()) { toast(I18N.t('needText')); return; }
      $('#dlg-paste').style.display = 'none';
      const book = await this._importText({ title, sourceName: I18N.t('pasteSource'), text });
      $('#paste-title').value = ''; $('#paste-text').value = '';
      await this.refreshBooks();
      if (book) await this.openBook(book.id);
    };
    // 导出备份 / 导入备份：入口已移到「更多功能」面板（data-action）
    $('#backup-input').onchange = (e) => {
      const f = e.target.files && e.target.files[0];
      if (f) this.importBackupFile(f);
      e.target.value = '';
    };
    $('#file-input').onchange = (e) => {
      if (e.target.files && e.target.files.length) this.importFiles(e.target.files);
      e.target.value = '';
    };
    $('#book-search').oninput = debounce((e) => {
      this._searchTerm = e.target.value;
      this._renderBookList();
    }, 180);

    // 设置对话框
    bindModal($('#dlg-settings'), $('#btn-settings'));
    const bindSelect = (id, key) => {
      $(id).onchange = (e) => { this.setSetting(key, e.target.value); };
    };
    bindSelect('#set-theme', 'theme');
    bindSelect('#set-fontsize', 'fontSize');
    bindSelect('#set-fontweight', 'fontWeight');
    $('#set-fontweight').oninput = e => this._previewFontWeight(e.target.value);
    bindSelect('#set-lineheight', 'lineHeight');
    // 字体：内置候选（仅列出本机已安装的）+ 自定义输入
    $('#set-fontfamily').onchange = (e) => {
      const v = e.target.value;
      if (v === App.CUSTOM_FONT) {
        const box = $('#set-customfont');
        box.style.display = '';
        box.focus();
        if (box.value.trim()) this.setSetting('fontFamily', box.value.trim());
        return;
      }
      this.setSetting('fontFamily', v);   // 空字符串 = 自动
    };
    $('#set-customfont').oninput = debounce((e) => {
      const name = e.target.value.trim();
      const sample = $('#font-sample');
      if (sample) sample.style.fontFamily = fontStackOf(name, 'serif');
      this.setSetting('fontFamily', name);
    }, 350);
    bindSelect('#set-pagewidth', 'pageWidth');
    $('#set-hitzone').onchange = e => this.setSetting('hitZone', e.target.checked);
    $('#set-indent').onchange = e => this.setSetting('indent', e.target.checked);

    // 自定义浏览器标签页标题（输入即生效，防抖写入数据库）
    $('#set-pagetitle').oninput = debounce((e) => {
      this.setSetting('pageTitle', e.target.value.trim());
    }, 350);

    // 顶栏固定按钮：📌 常驻 / 📍 悬停顶部才显示
    $('#btn-pin').onclick = async () => {
      const pinned = !(this.settings.toolbarPinned !== false);
      await this.setSetting('toolbarPinned', pinned);
      toast(I18N.t(pinned ? 'pinOnToast' : 'pinOffToast'));
    };

    // 顶栏自动隐藏：鼠标靠近页面顶部 / 聚焦到工具栏内控件时滑出
    const readerRoot = $('#reader');
    const showBar = () => {
      if (!readerRoot.classList.contains('auto-hide')) return;
      clearTimeout(this.__barHideTimer);
      readerRoot.classList.add('bar-show');
    };
    const hideBarSoon = (ms = 520) => {
      if (!readerRoot.classList.contains('auto-hide')) return;
      const bar = readerRoot.querySelector('.rtoolbar');
      // 下拉框展开时保持顶栏可见，避免选项还在选、栏却收起
      if (bar && bar.contains(document.activeElement) && document.activeElement.tagName === 'SELECT') return;
      clearTimeout(this.__barHideTimer);
      this.__barHideTimer = setTimeout(() => {
        const b = readerRoot.querySelector('.rtoolbar');
        if (b && b.contains(document.activeElement)) { try { document.activeElement.blur(); } catch (e) { /* noop */ } }
        readerRoot.classList.remove('bar-show');
      }, ms);
    };
    document.addEventListener('mousemove', (e) => {
      if (!readerRoot.classList.contains('auto-hide')) return;
      const main = $('#main').getBoundingClientRect();
      const bar = readerRoot.querySelector('.rtoolbar');
      const br = bar ? bar.getBoundingClientRect() : null;
      const nearTop = e.clientY - main.top <= 26;
      const overBar = readerRoot.classList.contains('bar-show') && br
        && e.clientY >= br.top && e.clientY <= br.bottom && e.clientX >= br.left && e.clientX <= br.right;
      if (nearTop || overBar) showBar(); else hideBarSoon();
    });
    readerRoot.addEventListener('focusin', (e) => {
      if (e.target.closest && e.target.closest('.rtoolbar')) showBar();
    });
    // 点击工具栏以外的阅读区：立即收起（桌面 mousemove 之外的兜底，触屏也适用）
    document.addEventListener('pointerdown', (e) => {
      if (!readerRoot.classList.contains('bar-show')) return;
      const bar = readerRoot.querySelector('.rtoolbar');
      if (bar && !bar.contains(e.target)) {
        if (bar.contains(document.activeElement)) { try { document.activeElement.blur(); } catch (err) { /* noop */ } }
        readerRoot.classList.remove('bar-show');
      }
    }, { passive: true });
    // 顶部感应带：鼠标移入即滑出；触屏点顶部延时滑出（避免同一击误触工具栏按钮）
    const hot = $('#bar-hotzone');
    hot.addEventListener('pointerenter', showBar);
    hot.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      if (e.pointerType === 'touch') setTimeout(showBar, 260);
      else showBar();
    });

    // 快捷键录制：捕获阶段截获下一次按键（不触发翻页）；Esc 取消
    window.addEventListener('keydown', (e) => {
      if (!this._keyCapture) return;
      // 设置弹窗已关闭：录制状态作废，避免之后误吞阅读按键
      if ($('#dlg-settings').style.display === 'none') { this._keyCapture = null; return; }
      e.preventDefault(); e.stopPropagation();
      if (e.key === 'Escape') { this._keyCapture = null; this._renderKeyBindings(); return; }
      if (['Shift', 'Control', 'Alt', 'Meta', 'CapsLock', 'Tab'].includes(e.key)) return;
      const act = this._keyCapture.act;
      const next = normalizeKeyMap(this.settings.keyMap);
      // 同一个键只归属一个动作，避免冲突
      for (const a of KEY_ACTIONS) next[a] = next[a].filter(k => k !== e.key);
      next[act].push(e.key);
      this._keyCapture = null;
      this.setSetting('keyMap', next);
    }, true);

    // 工具栏语速 / 发音人
    $('#tts-rate').onchange = e => this.setSetting('ttsRate', parseFloat(e.target.value));
    $('#tts-voice').onchange = e => {
      this.setSetting('ttsVoice', e.target.value);
      this.reader.tts.setVoice(e.target.value);
    };

    // 帮助：入口已移到「更多功能」面板（data-action="help"）
    // 目录弹窗
    $('#dlg-chapters').querySelectorAll('[data-close]').forEach(b => {
      b.onclick = () => $('#dlg-chapters').style.display = 'none';
    });
    $('#dlg-chapters').addEventListener('mousedown', e => {
      if (e.target === $('#dlg-chapters')) $('#dlg-chapters').style.display = 'none';
    });

    // 隐藏状态时保存进度（移动端切后台）
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) this.reader._persistPosition();
    });
    window.addEventListener('beforeunload', () => {
      try { this.reader._persistPosition(); } catch (e) { /* noop */ }
    });

    // ---------- 「更多」浮层 ----------
    $('#btn-more').onclick = (e) => {
      e.stopPropagation();
      // 每次打开复位为底部贴边（若上次被拖动过）
      const sheet = $('#more-overlay .more-sheet');
      if (sheet) { sheet.style.position = ''; sheet.style.left = ''; sheet.style.top = ''; sheet.style.margin = ''; }
      $('#more-overlay').classList.add('show');
    };
    $('#more-close').onclick = () => $('#more-overlay').classList.remove('show');
    // 遮罩点击关闭统一在下方 document 级 pointerdown 处理（与侧栏同路径，并抑制点击翻页）
    // 阅读类按钮：转发到工具栏/阅读器对应控件
    $('#more-overlay').querySelectorAll('[data-for]').forEach(b => {
      b.onclick = (ev) => {
        ev.stopPropagation();
        $('#more-overlay').classList.remove('show');
        const t = document.querySelector(b.dataset.for);
        if (t && typeof t.click === 'function') t.click();
      };
    });
    // 低频功能按钮：顶栏按钮已移除，直接执行动作
    $('#more-overlay').querySelectorAll('[data-action]').forEach(b => {
      b.onclick = (ev) => {
        ev.stopPropagation();
        $('#more-overlay').classList.remove('show');
        this._moreAction(b.dataset.action);
      };
    });
    $('#more-rate').onchange = e => {
      this.setSetting('ttsRate', parseFloat(e.target.value));
      const t = $('#tts-rate'); if (t) t.value = e.target.value;
    };
    $('#more-voice').onchange = e => {
      this.setSetting('ttsVoice', e.target.value);
      this.reader.tts.setVoice(e.target.value);
      const t = $('#tts-voice'); if (t) t.value = e.target.value;
    };
    $('#more-awake').onchange = e => {
      this.setSetting('awakeDur', parseInt(e.target.value, 10) || 0);
      this._applyWakeLock();   // 立即生效：选择时长即请求常亮，回到「默认」即释放
    };

    // 常亮设置：启动时若已持久化非默认值则自动请求；页面进入后台会被系统强制释放，
    // 回到可见时若仍在常亮窗口内自动续期（剩余时长）
    this._applyWakeLock();
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && (this.settings && this.settings.awakeDur > 0)) {
        if (this._wakeUntil && Date.now() < this._wakeUntil && !this._wakeSentinel) this._applyWakeLock();
      }
    });
    // 全屏状态变化：非全屏下常亮无法保持——用户 Esc/手势退出全屏（或系统退出）时释放常亮并提示
    document.addEventListener('fullscreenchange', () => {
      if (!document.fullscreenElement) {
        if (this._wakeSentinel) { try { this._wakeSentinel.release(); } catch (e) { /* 忽略 */ } this._wakeSentinel = null; }
        if (this._wakeTimer) { clearTimeout(this._wakeTimer); this._wakeTimer = null; }
        if (this._wakeFs) {
          this._wakeFs = false;
          if (this.settings && this.settings.awakeDur > 0) toast(I18N.t('awakeExitFs'));
        }
      } else {
        this._wakeFs = true;   // 进入全屏（含为常亮自动进入）
      }
    });

    // ---------- 点击面板以外任意位置自动关闭（侧栏 / 更多浮层） ----------
    document.addEventListener('pointerdown', e => {
      let closedAny = false;
      const sb = $('#sidebar');
      if (sb.classList.contains('open') && !sb.contains(e.target) && !e.target.closest('.tb-logo')) {
        sb.classList.remove('open'); closedAny = true;
      }
      const mo = $('#more-overlay');
      // 点在弹窗面板以外的页面区域（含遮罩自身）→ 关闭，且不触发上一页/下一页
      if (mo.classList.contains('show') && (e.target === mo || !mo.contains(e.target))) {
        mo.classList.remove('show'); closedAny = true;
      }
      // 本次点击用于「关闭弹窗」：置抑制标记——随后同一击的 click 若落到正文阅读区，
      // 只关弹窗、不翻页；700ms 后自动复位，避免触屏滑动残留吞掉后续真实翻页
      if (closedAny && this.reader) {
        this.reader._suppressPageTurn = true;
        clearTimeout(this.__supTurnTimer);
        this.__supTurnTimer = setTimeout(() => { this.reader._suppressPageTurn = false; }, 700);
      }
    }, { passive: true });
    // 兜底：关闭弹窗的那一击若 click 到达正文（浏览器合成 click 的目标差异），在捕获阶段拦下，绝不翻页
    document.addEventListener('click', e => {
      if (this.reader && this.reader._suppressPageTurn
        && e.target && e.target.closest && e.target.closest('#page-content')) {
        this.reader._suppressPageTurn = false;
        e.stopPropagation();
      }
    }, true);

    // ---------- 设置等弹窗可拖动（拖标题栏）；「更多功能」面板同样可拖标题栏 ----------
    for (const m of document.querySelectorAll('.modal-backdrop > .modal')) this._makeDraggable(m);
    this._makeDraggable($('#more-overlay .more-sheet'));
  }

  /** 让弹窗可拖动：按住标题栏拖动（modal-head / more-head 均可作拖动柄） */
  _makeDraggable(modal) {
    if (!modal) return;
    const head = modal.querySelector('.modal-head, .more-head');
    if (!head) return;
    let dragging = false, sx = 0, sy = 0, ox = 0, oy = 0;
    head.addEventListener('pointerdown', e => {
      // 关闭按钮（右上角 ✕ 等）不进入拖动：pointer capture 会吞掉它的 click，导致关闭不灵敏
      if (e.target.closest('[data-close]')) return;
      if (e.button !== undefined && e.button !== 0) return;
      dragging = true;
      const r = modal.getBoundingClientRect();
      modal.style.position = 'fixed';
      modal.style.margin = '0';
      modal.style.left = r.left + 'px';
      modal.style.top = r.top + 'px';
      ox = r.left; oy = r.top; sx = e.clientX; sy = e.clientY;
      if (head.setPointerCapture) { try { head.setPointerCapture(e.pointerId); } catch (err) { /* noop */ } }
      try { e.preventDefault(); } catch (err) { /* noop */ }
    });
    head.addEventListener('pointermove', e => {
      if (!dragging) return;
      const w = modal.offsetWidth, h = modal.offsetHeight;
      const x = clampNum(ox + (e.clientX - sx), 12 - w + 96, Math.max(12, window.innerWidth - 12));
      const y = clampNum(oy + (e.clientY - sy), 8, Math.max(8, window.innerHeight - 56));
      modal.style.left = x + 'px';
      modal.style.top = y + 'px';
    });
    const stopDrag = () => {
      dragging = false;
      if (head.releasePointerCapture) { try { head.releasePointerCapture(head.pointerId); } catch (err) { /* noop */ } }
    };
    head.addEventListener('pointerup', stopDrag);
    head.addEventListener('pointercancel', stopDrag);
  }

  _fillRateSelect(idSel) {
    // 桌面工具栏 + 移动端「更多」浮层里的语速下拉同源填充
    for (const id of [idSel, '#more-rate']) {
      const sel = $(id);
      if (!sel) continue;
      sel.innerHTML = '';
      for (const r of ['0.5', '0.75', '1', '1.25', '1.5', '1.75', '2']) {
        const o = document.createElement('option');
        o.value = r; o.textContent = r + 'x';
        sel.appendChild(o);
      }
      sel.value = String(this.settings.ttsRate);
    }
  }
  /** 填充设置里的数值型下拉：字号 / 行距 / 页宽 */
  _fillSettingSelects() {
    this._fillNumSelect('#set-fontsize', [14, 16, 18, 20, 22, 24, 26, 28, 30], String(this.settings.fontSize));
    this._fillNumSelect('#set-lineheight', [1.4, 1.6, 1.8, 1.9, 2.0, 2.2, 2.4], String(this.settings.lineHeight));
    this._fillNumSelect('#set-pagewidth', [60, 70, 80, 84, 90, 100], String(this.settings.pageWidth), '%');
  }
  _fillNumSelect(idSel, values, current, suffix = '') {
    const sel = $(idSel);
    if (!sel) return;
    sel.innerHTML = '';
    for (const v of values) {
      const o = document.createElement('option');
      o.value = String(v); o.textContent = String(v) + suffix;
      sel.appendChild(o);
    }
    // 若当前值不在预设内（如从备份迁移而来），补一项避免下拉空白
    if (!values.map(String).includes(String(current))) {
      const o = document.createElement('option');
      o.value = String(current); o.textContent = String(current) + suffix;
      sel.appendChild(o);
    }
    sel.value = String(current);
  }
  _fillVoiceSelect(voices) {
    // 桌面工具栏 + 移动端「更多」浮层里的发音人下拉同源填充
    const render = (sel) => {
      sel.innerHTML = '<option value="">' + I18N.t('defaultVoice') + '</option>';
      const zh = voices.filter(v => v.lang && v.lang.toLowerCase().startsWith('zh'));
      const rest = voices.filter(v => !(v.lang && v.lang.toLowerCase().startsWith('zh')));
      const add = (sel, v) => {
        const o = document.createElement('option');
        o.value = v.voiceURI;
        o.textContent = `${v.name} (${v.lang})`;
        sel.appendChild(o);
      };
      zh.forEach(v => add(sel, v)); rest.forEach(v => add(sel, v));
      sel.value = this.settings.ttsVoice || '';
    };
    const a = $('#tts-voice'), b = $('#more-voice');
    if (a) render(a);
    if (b) render(b);
  }
  /** 常亮时长下拉（更多面板，发音人下方）：默认 / 5 分钟 / 30 分钟 / 1 小时 / 2 小时 / 5 小时 */
  _fillAwakeSelect() {
    const sel = $('#more-awake');
    if (!sel) return;
    sel.innerHTML = '';
    const opts = [['0', 'awakeNone'], ['5', 'awakeM5'], ['30', 'awakeM30'], ['60', 'awakeH1'], ['120', 'awakeH2'], ['300', 'awakeH5']];
    for (const [v, key] of opts) {
      const o = document.createElement('option');
      o.value = v;
      o.textContent = I18N.t(key);
      sel.appendChild(o);
    }
    sel.value = String(this.settings.awakeDur || 0);
  }
}

/* ---------- 14. 启动 ---------- */
(function boot() {
  window.addEventListener('error', (e) => {
    console.error('[NovelReader] 全局错误:', e.message, e.filename, e.lineno);
    const db = $('#st-db');
    if (db) db.textContent = I18N.t('runtimeError');
    toast(I18N.t('errToast', { msg: e.message }), true, 4000);
  });
  window.addEventListener('unhandledrejection', (e) => {
    console.error('[NovelReader] 未处理拒绝:', e.reason);
  });

  const app = new App();
  app.init()
    .then(() => {
      window.__app = app; // 便于控制台调试
    })
    .catch(err => {
      console.error(err);
      toast(I18N.t('initFail', { msg: err.message }), true, 8000);
      document.body.dataset.ready = 'error';
    });
})();

