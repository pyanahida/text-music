/* main.js —— v2.4 示例完全合规（力度写在音符后方）
 * 新增：播放时把 textarea 换成只读 <pre>，黄色高亮当前正在发声的音
 *   - 播放中：textarea 移出 DOM（天然不可编辑），逐帧按 AudioContext 时钟高亮
 *   - 暂停  ：换回 textarea，可继续编辑；再点"继续"时
 *             文本没变 → 从暂停点续播；文本变了 → 从头重播
 *   - 停止 / 播放结束 / 载入示例 / 导入：一律换回可编辑 textarea
 */
(function () {
  'use strict';

  const SAMPLE = [
    '#BPM 100',
    '#BEAT 4 4',
    '#SCALE C',
    '4C5{tr} {pp} 4D5 {mf} 4E5 {f} 4F5 {ffff}',
    '2(C4 E4 G4 C5){u} {cresc.} 2N {cresc.end}'
  ].join('\n');

  const $ = (sel) => document.querySelector(sel);

  const textarea = $('#score');
  const playBtn  = $('#play');
  const stopBtn  = $('#stop');
  const resetBtn = $('#reset');
  const importBtn = $('#import');
  const exportBtn = $('#export');
  const fileInput = $('#fileInput');
  // 兼容旧版 index.html：没写 #wrap 时就地补一个，覆盖文件时按钮不会丢
  let wrapBtn = $('#wrap');
  if (!wrapBtn) {
    wrapBtn = document.createElement('button');
    wrapBtn.id = 'wrap';
    wrapBtn.className = 'secondary';
    wrapBtn.type = 'button';
    const controls = document.querySelector('.controls');
    if (controls) controls.appendChild(wrapBtn);
  }
  const statusEl = $('#status');
  const errorsEl = $('#errors');

  // 只读层：div + 无边框 table（行号列 / 正文列两列天生对齐）
  // 不再用 pre —— pre 里塞 table 属于无效 HTML，且折行时行号会跟丢
  const view = document.createElement('div');
  view.id = 'scoreView';
  view.className = 'score-view';
  view.setAttribute('aria-label', '乐谱（播放中只读）');
  view.setAttribute('role', 'img');

  let mode = 'idle';            // idle | playing | paused
  let wrapOn = false;           // false = 不换行横向滑动 / true = 自动换行
  let cached = null;            // { res, text, noteCount }
  let raf = 0;
  let savedScroll = 0;
  let lastSig = '';
  let activeEls = [];
  const spanMap = new Map();    // "line:start" -> <span class="tk">

  // X 采样音：strike.mp3 与 index.html 同目录。用 baseURI 解析，
  // 这样站点放在子目录 / 直接用 file:// 打开都能定位到正确位置。
  const SAMPLE_URL = (function () {
    try {
      if (typeof document !== 'undefined' && document.baseURI && typeof URL === 'function') {
        return new URL('strike.mp3', document.baseURI).href;
      }
    } catch (e) {}
    return 'strike.mp3';
  })();

  // 回退：fetch 被 file:// 的 CORS 挡住时，改用 HTMLAudioElement 按播放时钟触发
  const fallbackPool = [];
  let poolIdx = 0;
  let sampleQueue = [];        // [{ time, fired }]，每次从头播放时重建

  function ensureFallbackPool() {
    if (fallbackPool.length) return;
    const A = (typeof globalThis !== 'undefined' && globalThis.Audio) ||
              (typeof window !== 'undefined' && window.Audio);
    if (typeof A !== 'function') return;
    for (let i = 0; i < 10; i++) {
      try {
        const a = new A(SAMPLE_URL);
        a.preload = 'auto';
        fallbackPool.push(a);
      } catch (e) { break; }
    }
  }

  function strikeFallback() {
    ensureFallbackPool();
    if (!fallbackPool.length) return;
    const a = fallbackPool[poolIdx++ % fallbackPool.length];
    try {
      a.pause();
      a.currentTime = 0;
      const p = a.play();
      if (p && typeof p.catch === 'function') p.catch(function () {});
    } catch (e) {}
  }

  function stopFallback() {
    for (const a of fallbackPool) {
      try { a.pause(); a.currentTime = 0; } catch (e) {}
    }
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => (
      { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
    ));
  }

  function setStatus(text, cls) {
    statusEl.textContent = text;
    statusEl.className = 'status' + (cls ? ' ' + cls : '');
  }

  // 自动换行 / 出屏横向滑动：同时作用于编辑态 textarea 与播放态只读 pre
  // wrap 属性与 CSS 类双保险，避免某些内核只认 HTML 属性而不吃 white-space
  function applyWrap() {
    const active = view.parentNode ? view : textarea;
    const top = active.scrollTop;
    const left = active.scrollLeft;

    textarea.setAttribute('wrap', wrapOn ? 'soft' : 'off');
    textarea.classList.toggle('wrap-on', wrapOn);
    view.classList.toggle('wrap-on', wrapOn);

    wrapBtn.textContent = wrapOn ? '↔ 出屏滑动' : '↩ 自动换行';
    wrapBtn.setAttribute('aria-pressed', String(wrapOn));
    wrapBtn.title = wrapOn
      ? '当前：自动换行。点击切回不换行、出屏可横向滑动'
      : '当前：不换行（出屏横向滑动）。点击切到自动换行';

    active.scrollTop = top;
    active.scrollLeft = left;
  }

  function toggleWrap() {
    wrapOn = !wrapOn;
    applyWrap();
    reflowPosition();   // 行高变了，原来的滚动位置会偏，重新定位一次
  }

  function renderErrors(errors) {
    if (!errors.length) {
      errorsEl.innerHTML = '';
      return;
    }
    errorsEl.innerHTML = errors.map((e) =>
      '<div class="err"><span class="ln">第 ' + e.line + ' 行</span>' + escapeHtml(e.msg) + '</div>'
    ).join('');
  }

  // 按 parser 给出的 token 列区间，把整份乐谱切成可高亮的 span
  // 额外加"代码块式行号"：只给音乐行编号，# / ## 指令行与空行留等量空格占位
  // 行号用真实空格文本 + 数字，纯文本去掉标签后仍与源码逐字符对齐（不怕空白丢失）
  function buildView(res, text) {
    const lines = text.split(/\r?\n/);
    const byLine = new Map();
    for (const s of (res.spans || [])) {
      if (!byLine.has(s.line)) byLine.set(s.line, []);
      byLine.get(s.line).push(s);
    }
    for (const arr of byLine.values()) arr.sort((a, b) => a.start - b.start);

    const isBlankRow = (line) => {
      const t = line.trim();
      return t === '' || t.startsWith('#');
    };
    const musicCount = lines.filter((l) => !isBlankRow(l)).length;
    const w = Math.max(1, String(musicCount).length);   // 动态列宽，跟最大编号位数走

    let musicNo = 0;
    // 每行一个 <tr>：td.ln-num 是 gutter，td.code 是正文。
    // 行间用 \n 文本节点连接 —— 去掉所有标签后仍与源码逐字符一致，
    // 空白不靠 CSS 撑，也就不存在"空白丢失"这回事。
    const rows = lines.map((line, i) => {
      const ln = i + 1;
      const arr = byLine.get(ln) || [];
      let out = '';
      let cur = 0;
      for (const s of arr) {
        if (s.start < cur || s.start > line.length) continue;
        out += escapeHtml(line.slice(cur, s.start));
        out += '<span class="tk" data-key="' + ln + ':' + s.start + '">'
             + escapeHtml(line.slice(s.start, Math.min(s.end, line.length))) + '</span>';
        cur = Math.min(s.end, line.length);
      }
      out += escapeHtml(line.slice(cur));

      const label = isBlankRow(line)
        ? ' '.repeat(w)
        : String(++musicNo).padStart(w, ' ');
      // 分隔空格放进 code 单元格的首字符，gutter 只负责编号/占位
      return '<tr><td class="ln-num">' + escapeHtml(label)
           + '</td><td class="code"> ' + out + '</td></tr>';
    });

    const html = '<table class="score-table"><tbody>'
               + rows.join('\n')
               + '</tbody></table>';
    return { html: html, lnw: w };
  }

  function indexSpans() {
    spanMap.clear();
    const els = view.querySelectorAll('.tk');
    for (let i = 0; i < els.length; i++) {
      spanMap.set(els[i].getAttribute('data-key'), els[i]);
    }
  }

  function mountView(res, text) {
    if (!view.parentNode) {
      savedScroll = textarea.scrollTop;
      const built = buildView(res, text);
      view.style.setProperty('--lnw', built.lnw + 'ch');
      view.innerHTML = built.html;
      textarea.parentNode.replaceChild(view, textarea);
      view.scrollTop = 0;
      indexSpans();
    }
  }

  function restoreTextarea() {
    if (view.parentNode) view.parentNode.replaceChild(textarea, view);
    textarea.scrollTop = savedScroll || 0;
  }

  // 自动定位：把当前高亮滚到可视区中央。
  // 不能用 offsetTop —— 只读层改成 table 后，span 的 offsetParent 变成 <td>，
  // offsetTop 只表示"在本行单元格内的位置"（恒为 0 左右），于是
  // target = 0 - clientHeight/2 < 0 → Math.max(0, …) 永远是 0，全屏时表现为"钉在顶部"。
  // getBoundingClientRect 相对视口，与 offsetParent 结构无关，横屏 / F11 全屏都成立。
  function scrollToActive(force) {
    if (mode !== 'playing' || !view.parentNode || !activeEls.length) return;

    const vr = view.getBoundingClientRect();
    let top = Infinity, bottom = -Infinity;
    for (let i = 0; i < activeEls.length; i++) {
      const r = activeEls[i].getBoundingClientRect();
      if (r.top < top) top = r.top;
      if (r.bottom > bottom) bottom = r.bottom;   // 连音线合并的长音取整段包围盒
    }
    if (!Number.isFinite(top)) return;

    // 元素相对"滚动容器 padding 顶"的位置，已隐含当前 scrollTop
    const relTop = top - vr.top - (view.clientTop || 0);
    const relBottom = bottom - vr.top - (view.clientTop || 0);
    const center = (relTop + relBottom) / 2;
    const h = view.clientHeight || 0;
    if (h <= 0) return;

    // 死区：已在中间 40% 就不动，避免 68ms 一个音的全屏连打把页面抖成筛子
    if (!force && center >= h * 0.30 && center <= h * 0.70) return;

    const maxScroll = Math.max(0, (view.scrollHeight || 0) - h);
    const target = view.scrollTop + center - h / 2;
    view.scrollTop = Math.min(maxScroll, Math.max(0, target));
  }

  // 横屏 / F11 全屏 / 旋转 / 切换换行后布局会变，等两帧稳定再重定位
  function reflowPosition() {
    if (mode !== 'playing' || !view.parentNode) return;
    requestAnimationFrame(function () {
      requestAnimationFrame(function () {
        if (mode === 'playing' && view.parentNode) scrollToActive(true);
      });
    });
  }

  // 逐帧根据播放时钟高亮"正在响"的音；连音线合并的长音整段一起亮
  function tick() {
    if (mode !== 'playing' || !cached) return;
    const t = MusicPlayer.getPosition();
    if (t >= 0) {
      // 采样音回退：仅在 MP3 无法用 AudioBuffer 精确调度时启用。
      // loading 期间不触发，避免解码完成后补调度造成双响；暂停时 t 冻结，天然不重播。
      if (sampleQueue.length &&
          typeof MusicPlayer.sampleState === 'function' &&
          MusicPlayer.sampleState() === 'failed') {
        for (let i = 0; i < sampleQueue.length; i++) {
          const s = sampleQueue[i];
          if (!s.fired && s.time <= t) { s.fired = true; strikeFallback(); }
        }
      }

      const keys = [];
      const seen = new Set();
      const evs = cached.res.events;
      for (let i = 0; i < evs.length; i++) {
        const ev = evs[i];
        if (ev.freq === null && !ev.isSample) continue;  // 休止符不算"正在播放的音"
        if (ev.time <= t && t < ev.time + ev.dur) {
          const list = ev.srcList || (ev.src ? [ev.src] : []);
          for (let j = 0; j < list.length; j++) {
            const k = list[j].line + ':' + list[j].start;
            if (!seen.has(k)) { seen.add(k); keys.push(k); }
          }
        }
      }
      const sig = keys.join('|');
      if (sig !== lastSig) {
        for (let i = 0; i < activeEls.length; i++) activeEls[i].classList.remove('on');
        activeEls = [];
        for (let i = 0; i < keys.length; i++) {
          const el = spanMap.get(keys[i]);
          if (el) { el.classList.add('on'); activeEls.push(el); }
        }
        lastSig = sig;
        scrollToActive(false);
      }
    }
    raf = requestAnimationFrame(tick);
  }

  function startTicker() {
    if (raf) cancelAnimationFrame(raf);
    lastSig = '##init##';
    activeEls = [];
    raf = requestAnimationFrame(tick);
  }

  function stopTicker() {
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
  }

  function clearHighlight() {
    for (let i = 0; i < activeEls.length; i++) activeEls[i].classList.remove('on');
    activeEls = [];
    lastSig = '';
  }

  // 收尾：停止音频、换回可编辑框、按钮复位
  function finish(statusText, cls) {
    stopTicker();
    MusicPlayer.stop(true);
    stopFallback();
    sampleQueue = [];
    clearHighlight();
    restoreTextarea();
    mode = 'idle';
    cached = null;
    playBtn.textContent = '▶ 播放';
    if (statusText) setStatus(statusText, cls);
  }

  function handlePlay() {
    const text = textarea.value;
    const res = MusicParser.parseScore(text);
    renderErrors(res.errors);

    if (res.errors.length) {
      setStatus('❌ 有 ' + res.errors.length + ' 处错误，无法播放', 'bad');
      return;
    }
    if (!res.events.length) {
      setStatus('❌ 没有可播放的内容', 'bad');
      return;
    }

    // X 采样音 freq=null 但仍是"一个音"，要计入音数、参与高亮
    const noteCount = res.events.filter((e) => e.freq !== null || e.isSample).length;
    sampleQueue = res.events.filter((e) => e.isSample)
                            .map((e) => ({ time: e.time, fired: false }));

    const ok = MusicPlayer.start(res.events, res.total, {
      onEnd: function () { finish('✅ 播放结束', 'ok'); }
    });

    if (!ok) {
      setStatus('❌ 当前浏览器不支持 Web Audio', 'bad');
      return;
    }

    cached = { res: res, text: text, noteCount: noteCount };
    mountView(res, text);
    mode = 'playing';
    playBtn.textContent = '⏸ 暂停';
    setStatus(
      '▶ 播放中… ' + noteCount + ' 个音符，约 ' + res.total.toFixed(2) + ' 秒',
      'playing'
    );
    startTicker();
  }

  function pausePlayback() {
    if (!MusicPlayer.pause()) {
      // 内核不支持 suspend：按停止处理，不留半死状态
      finish('■ 已停止');
      return;
    }
    stopTicker();
    stopFallback();          // one-shot 采样无法续播，暂停即停；fired 标记保留，继续时不重敲
    clearHighlight();
    restoreTextarea();
    mode = 'paused';
    playBtn.textContent = '▶ 继续';
    setStatus('⏸ 已暂停 · 可继续编辑', '');
  }

  function resumePlayback() {
    if (textarea.value !== cached.text) {
      // 暂停期间改过谱子 → 从头播，避免旧声音对新文本
      MusicPlayer.stop(true);
      cached = null;
      mode = 'idle';
      handlePlay();
      return;
    }
    mountView(cached.res, cached.text);
    MusicPlayer.resume();
    mode = 'playing';
    playBtn.textContent = '⏸ 暂停';
    setStatus(
      '▶ 播放中… ' + cached.noteCount + ' 个音符，约 ' + cached.res.total.toFixed(2) + ' 秒',
      'playing'
    );
    startTicker();
  }

  function onPlayClick() {
    if (mode === 'idle') handlePlay();
    else if (mode === 'playing') pausePlayback();
    else resumePlayback();
  }

  function handleImportClick() {
    fileInput.value = '';
    fileInput.click();
  }

  function handleFileChange(e) {
    const file = e.target.files[0];
    if (!file) return;

    const nameLower = file.name.toLowerCase();
    if (!nameLower.endsWith('.txt') && !nameLower.endsWith('.tms')) {
       setStatus('❌ 只能导入 .txt 或 .tms 文件', 'bad');
       return;
    }

    if (mode !== 'idle') finish('');

    setStatus('⏳ 正在读取文件...', '');
    const reader = new FileReader();

    reader.onload = function (evt) {
      let content = evt.target.result;
      if (content.charCodeAt(0) === 0xFEFF) content = content.slice(1);

      textarea.value = content;
      textarea.dispatchEvent(new Event('input'));
      setStatus('⬆ 已导入 ' + file.name, 'ok');
    };

    reader.onerror = function () {
      setStatus('❌ 文件读取失败', 'bad');
    };

    reader.readAsText(file);
  }

  function handleExport() {
    const content = textarea.value;

    if (!content.trim()) {
      setStatus('❌ 内容为空，没有可导出的乐谱', 'bad');
      return;
    }

    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const stamp =
      now.getFullYear() + '-' + pad(now.getMonth() + 1) + '-' + pad(now.getDate()) +
      '_' + pad(now.getHours()) + pad(now.getMinutes()) + pad(now.getSeconds());

    const filename = 'score_' + stamp + '.tms';

    const blob = new Blob(['\uFEFF' + content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);

    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);

    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
    setStatus('⬇ 已导出 ' + filename, 'ok');
  }

  let validateTimer = null;
  function validateLater() {
    clearTimeout(validateTimer);
    validateTimer = setTimeout(function () {
      if (MusicPlayer.isPlaying()) return;

      const res = MusicParser.parseScore(textarea.value);
      renderErrors(res.errors);

      if (!textarea.value.trim()) {
        setStatus('就绪');
        return;
      }
      if (res.errors.length) {
        setStatus('❌ ' + res.errors.length + ' 处问题', 'bad');
        return;
      }

      const noteCount = res.events.filter((e) => e.freq !== null).length;
      setStatus(
        '✔ 格式正确 · ' + res.measures.length + ' 小节 · '
        + noteCount + ' 音 · 约 ' + res.total.toFixed(2) + ' 秒',
        'ok'
      );
    }, 260);
  }

  playBtn.addEventListener('click', onPlayClick);
  wrapBtn.addEventListener('click', toggleWrap);

  // 横屏 / F11 全屏 / 窗口尺寸变化：布局稳定后重新定位当前音
  // F11 属于浏览器 UI 全屏，不一定触发 fullscreenchange，但一定会触发 resize
  const win = (typeof window !== 'undefined') ? window : null;
  const doc = (typeof document !== 'undefined') ? document : null;
  if (win && typeof win.addEventListener === 'function') {
    win.addEventListener('resize', reflowPosition);
    win.addEventListener('orientationchange', reflowPosition);
  }
  if (doc && typeof doc.addEventListener === 'function') {
    doc.addEventListener('fullscreenchange', reflowPosition);
    doc.addEventListener('webkitfullscreenchange', reflowPosition);
  }

  stopBtn.addEventListener('click', function () {
    finish('■ 已停止');
  });

  resetBtn.addEventListener('click', function () {
    finish('');
    textarea.value = SAMPLE;
    textarea.scrollTop = 0;
    renderErrors(MusicParser.parseScore(textarea.value).errors);
    setStatus('已载入示例 · 点击播放', 'ok');
  });

  importBtn.addEventListener('click', handleImportClick);
  fileInput.addEventListener('change', handleFileChange);
  exportBtn.addEventListener('click', handleExport);

  textarea.addEventListener('input', validateLater);

  textarea.addEventListener('keydown', function (e) {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      onPlayClick();
    }
  });

  textarea.value = SAMPLE;
  applyWrap();          // 同步按钮文案、aria-pressed 与 textarea 的 wrap 属性
  // 预加载 X 采样音：页面一打开就开始解码，点播放时通常已就绪；
  // 失败（file:// / 文件未放置）也不阻塞，播放时自动走 HTMLAudioElement 回退
  if (MusicPlayer && typeof MusicPlayer.loadSample === 'function') {
    MusicPlayer.loadSample(SAMPLE_URL);
  }
  setStatus('就绪');

})();
