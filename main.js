/* main.js —— v2.4 示例完全合规（力度写在音符后方） */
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
  const statusEl = $('#status');
  const errorsEl = $('#errors');

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => (
      { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
    ));
  }

  function setStatus(text, cls) {
    statusEl.textContent = text;
    statusEl.className = 'status' + (cls ? ' ' + cls : '');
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

  function handlePlay() {
    const res = MusicParser.parseScore(textarea.value);
    renderErrors(res.errors);

    if (res.errors.length) {
      setStatus('❌ 有 ' + res.errors.length + ' 处错误，无法播放', 'bad');
      return;
    }
    if (!res.events.length) {
      setStatus('❌ 没有可播放的内容', 'bad');
      return;
    }

    const noteCount = res.events.filter((e) => e.freq !== null).length;

    const ok = MusicPlayer.start(res.events, res.total, {
      onEnd: function () {
        setStatus('✅ 播放结束', 'ok');
      }
    });

    if (!ok) {
      setStatus('❌ 当前浏览器不支持 Web Audio', 'bad');
      return;
    }

    setStatus(
      '▶ 播放中… ' + noteCount + ' 个音符，约 ' + res.total.toFixed(2) + ' 秒',
      'playing'
    );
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

  playBtn.addEventListener('click', handlePlay);

  stopBtn.addEventListener('click', function () {
    MusicPlayer.stop(false, function () {
      setStatus('■ 已停止');
    });
  });

  resetBtn.addEventListener('click', function () {
    MusicPlayer.stop(true);
    textarea.value = SAMPLE;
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
      handlePlay();
    }
  });

  textarea.value = SAMPLE;
  setStatus('就绪');

})();