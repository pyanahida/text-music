/* audio.js —— v2.4 支持平滑力度渐变
 * 新增：getPosition() / pause() / resume()
 *   - 用 AudioContext.currentTime 作为高亮时钟，和振荡器调度同一基准
 *   - pause 用 ctx.suspend() 冻结声音与时钟；resume 时重新校准 playOrigin，
 *     即使某些内核在 suspend 期间仍推进 currentTime 也不会跳拍
 */
(function (global) {
  'use strict';

  let audioCtx = null;
  let activeNodes = [];
  let endTimer = null;
  let endCb = null;

  let playOrigin = 0;      // ctx.currentTime 对应的"谱子第 0 秒"
  let totalDur = 0;
  let paused = false;
  let pausedPos = 0;
  let remaining = 0;
  let suspendP = null;

  function isPlaying() { return audioCtx !== null; }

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

    for (const ev of events) {
      if (ev.freq === null) continue;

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
    getPosition: getPosition, pause: pause, resume: resume
  };
})(window);
