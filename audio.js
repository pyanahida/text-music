/* audio.js —— v2.4 支持平滑力度渐变 */
(function (global) {
  'use strict';

  let audioCtx = null;
  let activeNodes = [];
  let endTimer = null;

  function isPlaying() { return audioCtx !== null; }

  function stop(silent, onStop) {
    if (endTimer) { clearTimeout(endTimer); endTimer = null; }
    if (audioCtx) {
      for (const node of activeNodes) { try { node.stop(); } catch (e) {} }
      activeNodes = [];
      try { audioCtx.close(); } catch (e) {}
      audioCtx = null;
    }
    if (!silent && typeof onStop === 'function') onStop();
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

      // 使用事件自带的音量增益（动态映射）
      const maxGain = (ev.gain !== undefined ? ev.gain : 0.75) * 0.8; // 统一乘个系数防止破音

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
      if (typeof cb.onEnd === 'function') cb.onEnd();
    }, (total + 0.45) * 1000);

    return true;
  }

  global.MusicPlayer = { start: start, stop: stop, isPlaying: isPlaying };
})(window);