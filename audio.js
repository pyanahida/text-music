/* audio.js —— v2.4 支持平滑力度渐变
 * 新增：getPosition() / pause() / resume()
 *   - 用 AudioContext.currentTime 作为高亮时钟，和振荡器调度同一基准
 *   - pause 用 ctx.suspend() 冻结声音与时钟；resume 时重新校准 playOrigin，
 *     即使某些内核在 suspend 期间仍推进 currentTime 也不会跳拍
 * 新增：X 采样音
 *   - strike.mp3 解码成 AudioBuffer，用 BufferSourceNode 按 ev.time 精确调度，
 *     与普通正弦波共用同一个 AudioContext → 暂停/继续/停止自动同步
 *   - fetch 受限（如 file:// 直接打开）时置为 failed，由 main.js 回退到
 *     HTMLAudioElement 驱动，保证双击 index.html 也能响
 */
(function (global) {
  'use strict';

  let audioCtx = null;
  let activeNodes = [];
  let endTimer = null;
  let endCb = null;

  // ===== X 采样音 =====
  let sampleBuffer = null;
  let sampleStatus = 'idle';   // idle | loading | ready | failed
  let samplePromise = null;
  let sampleUrl = 'strike.mp3';

  let playOrigin = 0;      // ctx.currentTime 对应的"谱子第 0 秒"
  let totalDur = 0;
  let paused = false;
  let pausedPos = 0;
  let remaining = 0;
  let suspendP = null;

  function isPlaying() { return audioCtx !== null; }

  function sampleState() { return sampleStatus; }
  function hasSample() { return sampleStatus === 'ready' && !!sampleBuffer; }
  function getSampleUrl() { return sampleUrl; }

  // 预加载 strike.mp3。幂等：成功/失败都缓存结论，不会反复请求。
  // 用临时 AudioContext 解码，解完立刻 close，不占用播放用的 ctx。
  function loadSample(url) {
    if (url) sampleUrl = url;
    if (sampleStatus === 'ready' || sampleStatus === 'failed') {
      return samplePromise || Promise.resolve(hasSample());
    }
    if (sampleStatus === 'loading') return samplePromise;

    sampleStatus = 'loading';
    samplePromise = (async function () {
      let tmp = null;
      try {
        if (typeof global.fetch !== 'function') throw new Error('fetch unavailable');
        const resp = await global.fetch(sampleUrl);
        if (!resp || !resp.ok) throw new Error('HTTP ' + (resp && resp.status));
        const arr = await resp.arrayBuffer();
        const AC = global.AudioContext || global.webkitAudioContext;
        if (!AC) throw new Error('AudioContext unavailable');
        tmp = new AC();
        const buf = await new Promise(function (resolve, reject) {
          let p;
          try { p = tmp.decodeAudioData(arr, resolve, reject); }
          catch (e) { reject(e); return; }
          if (p && typeof p.then === 'function') p.then(resolve, reject);
        });
        sampleBuffer = buf;
        sampleStatus = 'ready';
        return true;
      } catch (e) {
        sampleBuffer = null;
        sampleStatus = 'failed';
        return false;
      } finally {
        if (tmp) { try { tmp.close(); } catch (e) {} }
      }
    })();
    return samplePromise;
  }

  // 当前播放位置（秒）；未播放返回 -1；暂停时返回冻结的位置
  function getPosition() {
    if (!audioCtx) return -1;
    if (paused) return pausedPos;
    return audioCtx.currentTime - playOrigin;
  }

  function stop(silent, onStop) {
    if (endTimer) { clearTimeout(endTimer); endTimer = null; }
    if (audioCtx) {
      for (const node of activeNodes) { try { node.stop(); } catch (e) {} }
      activeNodes = [];
      try { audioCtx.close(); } catch (e) {}
      audioCtx = null;
    }
    paused = false;
    pausedPos = 0;
    remaining = 0;
    suspendP = null;
    endCb = null;
    playOrigin = 0;
    totalDur = 0;
    if (!silent && typeof onStop === 'function') onStop();
  }

  function pause() {
    if (!audioCtx || paused) return false;
    pausedPos = Math.max(0, audioCtx.currentTime - playOrigin);
    remaining = Math.max(0, (totalDur + 0.45) - pausedPos);
    if (endTimer) { clearTimeout(endTimer); endTimer = null; }
    try {
      suspendP = audioCtx.suspend();
      if (!suspendP || typeof suspendP.then !== 'function') suspendP = null;
      paused = true;
      return true;
    } catch (e) {
      // 个别内核不支持 suspend：交给调用方按"停止"处理，不留下半死状态
      stop(true);
      return false;
    }
  }

  function resume() {
    if (!audioCtx || !paused) return false;
    const ctx = audioCtx;
    const pos = pausedPos;
    const rem = remaining;
    const cb = endCb;

    const done = function () {
      // 关键：以冻结位置重新对齐时间原点
      playOrigin = ctx.currentTime - pos;
      paused = false;
      pausedPos = 0;
      suspendP = null;
      if (rem > 0) {
        endTimer = setTimeout(function () {
          endTimer = null;
          stop(true);
          if (typeof cb === 'function') cb();
        }, rem * 1000);
      } else {
        stop(true);
        if (typeof cb === 'function') cb();
      }
    };

    const doResume = function () {
      let p;
      try { p = ctx.resume(); } catch (e) { p = null; }
      if (p && typeof p.then === 'function') p.then(done, done);
      else done();
    };

    if (suspendP && typeof suspendP.then === 'function') {
      suspendP.then(doResume, doResume);
    } else {
      doResume();
    }
    return true;
  }

  function start(events, total, callbacks) {
    const cb = callbacks || {};
    stop(true);

    const AC = global.AudioContext || global.webkitAudioContext;
    if (!AC) return false;

    const ctx = new AC();
    audioCtx = ctx;
    if (ctx.state === 'suspended') ctx.resume();

    // 1. 主音量
    const master = ctx.createGain();
    master.gain.value = 0.15;

    // 2. 削波保护器
    const shaper = ctx.createWaveShaper();
    const n = 4096;
    const curve = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const x = (i * 2) / n - 1;
      curve[i] = Math.tanh(x * 2.0);
    }
    shaper.curve = curve;

    master.connect(shaper);
    shaper.connect(ctx.destination);

    const t0 = ctx.currentTime + 0.12;
    playOrigin = t0;
    totalDur = total;
    paused = false;
    pausedPos = 0;
    endCb = (typeof cb.onEnd === 'function') ? cb.onEnd : null;

    // ===== X 采样音：精确调度 =====
    // 每个 isSample 事件只触发一次（连音线合并后的长音也只在起点敲一下），
    // 不影响 dur —— dur 仍用于黄色高亮的持续时间。
    const sampleEvents = events.filter(function (e) { return !!e.isSample; });
    const scheduleSamples = function (list) {
      if (!sampleBuffer) return;
      for (const ev of list) {
        const startAt = t0 + ev.time;
        let src;
        try { src = ctx.createBufferSource(); } catch (e) { continue; }
        src.buffer = sampleBuffer;
        const g = ctx.createGain();
        g.gain.value = (ev.gain !== undefined ? ev.gain : 0.75) * 0.9;
        src.connect(g);
        g.connect(master);
        try { src.start(startAt); } catch (e) { continue; }
        activeNodes.push(src);
      }
    };
    scheduleSamples(sampleEvents);

    // 首次点击时 MP3 可能还在解码：就绪后把"尚未到达"的采样补排进去，
    // 已过去的那些交给上层（此时 sampleState 已非 loading，回退不会重复触发）
    if (sampleStatus === 'loading' && samplePromise && typeof samplePromise.then === 'function') {
      samplePromise.then(function (ok) {
        if (!ok || audioCtx !== ctx) return;
        const pos = Math.max(0, ctx.currentTime - playOrigin);
        scheduleSamples(sampleEvents.filter(function (e) { return e.time > pos + 0.005; }));
      });
    }

    for (const ev of events) {
      if (ev.isSample) continue;      // 采样音不走振荡器
      if (ev.freq === null) continue; // 休止符

      const startAt = t0 + ev.time;
      const endAt   = startAt + ev.dur;

      const osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(ev.freq, startAt);

      const g = ctx.createGain();
      const atk = Math.min(0.012, ev.dur * 0.30);
      const rel = Math.min(0.070, ev.dur * 0.50);
      const holdEnd = Math.max(startAt + atk, endAt - rel);

      const maxGain = (ev.gain !== undefined ? ev.gain : 0.75) * 0.8;

      g.gain.setValueAtTime(0, startAt);
      g.gain.linearRampToValueAtTime(maxGain, startAt + atk);
      g.gain.setValueAtTime(maxGain, holdEnd);
      g.gain.linearRampToValueAtTime(0, endAt);

      osc.connect(g);
      g.connect(master);
      osc.start(startAt);
      osc.stop(endAt + 0.02);

      activeNodes.push(osc);
    }

    endTimer = setTimeout(function () {
      endTimer = null;
      stop(true);
      if (typeof endCb === 'function') endCb();
    }, (total + 0.45) * 1000);

    return true;
  }

  global.MusicPlayer = {
    start: start, stop: stop, isPlaying: isPlaying,
    getPosition: getPosition, pause: pause, resume: resume,
    loadSample: loadSample, sampleState: sampleState,
    hasSample: hasSample, getSampleUrl: getSampleUrl
  };
})(window);
