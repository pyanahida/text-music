/* parser.js —— v2.4 终极版（力度修饰前一个音符）
 * 补丁：完整支持行内 / 跨行连音线 "-"
 *   - "-" 不占时值、不生成音符，只把"前一个音"标记成待延长
 *   - 下一个同音高音符到来时，把它的时值并入前一个音（合成一个长音）
 *   - 跨行时前一个音已经变成 event，直接给 event.dur 加秒数
 *   - 末尾悬空的延音线、两端音高不一致、和弦/装饰音，都会明确报错
 *   - 出口处做 Number.isFinite 兜底，界面不再出现 NaN 秒
 */
(function (global) {
  'use strict';

  const { MIDI_MIN, MIDI_MAX, EPS, KEY_SIGNATURES, DYNAMICS } = global.MusicTheory;
  const { parseNoteToken } = global.MusicPitch;
  const { parseGlobalCommand, tokenize } = global.MusicCommands;

  function midiToFreq(m) { return 440 * Math.pow(2, (m - 69) / 12); }
  function fmtBeats(x) { return String(Math.round(x * 1000) / 1000); }
  function calcBeats(denom, beatUnit, dots) {
    let base = beatUnit / denom; let total = base;
    for (let i = 0; i < dots; i++) { base /= 2; total += base; }
    return total;
  }

  function parseScore(text) {
    const errors = [];
    const state = { bpm: 120, beats: 4, beatUnit: 4, scale: 'C', parts: 1 };
    const lines = text.split(/\r?\n/);

    const rawValidLines = [];
    for (let i = 0; i < lines.length; i++) {
      let rawLine = lines[i].trim();
      if (!rawLine) continue;
      rawValidLines.push({ text: rawLine, lineNo: i + 1 });
    }

    const labels = {};
    for (let i = 0; i < rawValidLines.length; i++) {
      const match = rawValidLines[i].text.match(/^##?\s*LABEL\s+(\S+)/i);
      if (match) {
        labels[match[1].toUpperCase()] = i;
        rawValidLines[i].text = '';
      }
    }

    let events = [];
    let absoluteTime = 0;
    const allMeasures = [];

    // 每个声部一条连音线状态，跨行、跨 ##GOTO 跳转都保留
    const tieStates = [];
    let pc = 0;
    const gotoCounts = {};

    while (pc < rawValidLines.length) {
      const lineObj = rawValidLines[pc];
      let currentLineText = lineObj.text;

      if (!currentLineText) { pc++; continue; }

      if (currentLineText.startsWith('#')) {
        if (currentLineText.toUpperCase().startsWith('##GOTO')) {
          const m = currentLineText.match(/^##\s*GOTO\s+<?(\S+?)>?\s+(\d+)/i);
          if (m) {
            const target = m[1].toUpperCase();
            const maxTimes = parseInt(m[2], 10);
            if (labels[target] === undefined) {
              errors.push({ line: lineObj.lineNo, msg: '未知的标签 “' + m[1] + '”' });
              pc++; continue;
            }
            const gotoKey = lineObj.lineNo;
            gotoCounts[gotoKey] = (gotoCounts[gotoKey] || 0) + 1;
            if (gotoCounts[gotoKey] > maxTimes) { pc++; } else { pc = labels[target]; }
            continue;
          } else { errors.push({ line: lineObj.lineNo, msg: '##GOTO 语法错误' }); pc++; continue; }
        }
        else if (currentLineText.toUpperCase().startsWith('##BEAT')) {
          const m = currentLineText.match(/^##\s*BEAT\s+(\d+)\s+(\d+)/i);
          if (m) { state.beats = parseInt(m[1], 10); state.beatUnit = parseInt(m[2], 10); }
          else { errors.push({ line: lineObj.lineNo, msg: '##BEAT 语法错误' }); }
          pc++; continue;
        }
        else if (currentLineText.toUpperCase().startsWith('##PART')) {
          const m = currentLineText.match(/^##\s*PART\s+(\d+)/i);
          if (m) { state.parts = parseInt(m[1], 10); }
          else { errors.push({ line: lineObj.lineNo, msg: '##PART 语法错误' }); }
          pc++; continue;
        }
        else {
          const m = currentLineText.match(/^##?\s*(\S+)\s*(.*)$/);
          if (m) {
            parseGlobalCommand(m[1], m[2].trim().split(/\s+/).filter(Boolean), state, errors, lineObj.lineNo);
          }
          pc++; continue;
        }
      }

      const chunk = [{ text: currentLineText, lineNo: lineObj.lineNo }];
      pc++;
      while (chunk.length < state.parts && pc < rawValidLines.length) {
        let curText = rawValidLines[pc].text;
        if (curText.startsWith('#')) break;
        chunk.push({ text: curText, lineNo: rawValidLines[pc].lineNo });
        pc++;
      }
      while (chunk.length < state.parts) chunk.push({ text: '', lineNo: chunk[0].lineNo });

      const measureState = { bpm: state.bpm, beats: state.beats, beatUnit: state.beatUnit, scale: state.scale };
      const measureNotes = [];
      let measureMaxBeats = 0;
      let absoluteStartBeat = absoluteTime * (measureState.bpm / 60);

      for (let pIdx = 0; pIdx < chunk.length; pIdx++) {
        const pLine = chunk[pIdx];
        if (!pLine.text) continue;
        if (!tieStates[pIdx]) tieStates[pIdx] = { active: false, target: null, midi: null, srcLine: null };
        const tie = tieStates[pIdx];

        const tokens = tokenize(pLine.text);
        let partBeats = 0;

        // 记录当前声部最后一个生成的音符，用于被力度修饰
        let lastNoteInPart = null;
        let isCresc = false;
        let crescStartBeat = 0;
        let crescStartGain = 0;

        for (const tok of tokens) {
          // 1. 拦截修饰符
          if (tok.startsWith('{') && tok.endsWith('}')) {
            const cmd = tok.slice(1, -1).toLowerCase();

            if (DYNAMICS[cmd]) {
              if (!lastNoteInPart) {
                errors.push({ line: pLine.lineNo, msg: '力度记号 “{' + cmd + '}” 前面没有任何音符，毫无用处' });
              } else {
                lastNoteInPart.gain = DYNAMICS[cmd];
              }
            } else if (cmd === 'dim.') {
              if (!lastNoteInPart) {
                errors.push({ line: pLine.lineNo, msg: '{dim.} 前面没有任何音符' });
              } else {
                isCresc = true;
                crescStartBeat = absoluteStartBeat + partBeats;
                crescStartGain = lastNoteInPart.gain;
              }
            } else if (cmd === 'cresc.') {
              if (!lastNoteInPart) {
                errors.push({ line: pLine.lineNo, msg: '{cresc.} 前面没有任何音符' });
              } else {
                isCresc = true;
                crescStartBeat = absoluteStartBeat + partBeats;
                crescStartGain = lastNoteInPart.gain;
              }
            } else if (cmd === 'dim.end' || cmd === 'cresc.end') {
              isCresc = false;
            } else {
              errors.push({ line: pLine.lineNo, msg: '未知修饰符 “{' + cmd + '}”' });
            }
            continue;
          }

          // 2. 解析音符
          const n = parseNoteToken(tok, KEY_SIGNATURES[measureState.scale]);
          if (!n) { errors.push({ line: pLine.lineNo, msg: '无法识别 “' + tok + '”' }); continue; }

          // 2a. 延音线：只做标记，绝不参与 calcBeats（原版会在这里算出 NaN）
          if (n.isTie) {
            const t = lastNoteInPart || tie.target;
            if (!t) {
              errors.push({ line: pLine.lineNo, msg: '延音线 “-” 前面没有任何音符' });
            } else {
              tie.active = true;
              tie.target = t;
              tie.midi = t.midi;
              tie.srcLine = pLine.lineNo;
            }
            continue;   // 不占时值
          }

          const processNote = (midi, durBeats, bpm) => {
            let finalGain = lastNoteInPart ? lastNoteInPart.gain : (DYNAMICS['mf'] || 0.75);

            if (isCresc) {
              const currentBeatAbs = absoluteStartBeat + partBeats;
              const elapsed = currentBeatAbs - crescStartBeat;
              const totalCrescBeats = measureState.beats;
              const t = Math.min(1, elapsed / totalCrescBeats);
              const targetGain = DYNAMICS[tok.includes('dim') ? 'pppppp' : 'ffffff'];
              finalGain = crescStartGain + (targetGain - crescStartGain) * t;
            }

            const noteObj = { startBeat: partBeats, durBeats, midi, bpm, gain: finalGain };
            measureNotes.push(noteObj);
            lastNoteInPart = noteObj;
          };

          // 先算出这一个 token 的总时值（和弦/装饰音按原逻辑不计附点）
          const groupBeats = calcBeats(
            n.denom,
            measureState.beatUnit,
            (n.isChord || n.isPod) ? 0 : n.dots
          );

          // 2b. 连音线消费：把当前音的时值并入"被延长的那个音"
          let mergedByTie = false;
          if (tie.active) {
            const repMidi = (!n.isChord && !n.isPod) ? n.midi : null;
            if (repMidi !== null && repMidi === tie.midi && tie.target) {
              // target 还在本行 measureNotes 里 → 改拍数；否则已跨行变成 event → 改秒数
              if (measureNotes.indexOf(tie.target) !== -1) {
                tie.target.durBeats += groupBeats;
              } else {
                tie.target.dur += groupBeats * (60 / measureState.bpm);
              }
              lastNoteInPart = tie.target;   // 后面再跟 "-" 时继续延长同一个音
              tie.active = false;
              mergedByTie = true;
            } else {
              errors.push({
                line: pLine.lineNo,
                msg: repMidi === null
                  ? '延音线只能连接单音，和弦/装饰音无法延续，已按独立音符处理'
                  : '延音线两端音高不一致（' + tie.midi + ' → ' + repMidi + '），已按独立音符处理'
              });
              tie.active = false;
            }
          }

          if (!mergedByTie) {
            if (n.isChord) {
              for (const p of n.pitches) {
                if (p.isPod) for (const exp of p.expanded) processNote(exp.midi, calcBeats(n.denom * exp.mul, measureState.beatUnit, exp.dots), measureState.bpm);
                else processNote(p.midi, calcBeats(n.denom, measureState.beatUnit, p.dots), measureState.bpm);
              }
            } else if (n.isPod) {
              for (const exp of n.expanded) processNote(exp.midi, calcBeats(n.denom * exp.mul, measureState.beatUnit, exp.dots), measureState.bpm);
            } else {
              processNote(n.midi, groupBeats, measureState.bpm);
            }
          }
          partBeats += groupBeats;   // 被合并的音不发声，但时间轴照常前进
        }
        measureMaxBeats = Math.max(measureMaxBeats, partBeats);
      }

      // 3. 落盘 events；顺手把"本行待延长的 noteObj"升级成 event 引用，供下一行跨行合并
      const noteToEvent = new Map();
      for (const nt of measureNotes) {
        const secPerBeat = 60 / nt.bpm;
        const ev = {
          time: absoluteTime + nt.startBeat * secPerBeat,
          midi: nt.midi,
          freq: nt.midi === null ? null : midiToFreq(nt.midi),
          dur: nt.durBeats * secPerBeat,
          gain: nt.gain
        };
        events.push(ev);
        noteToEvent.set(nt, ev);
      }
      for (const tie of tieStates) {
        if (tie && tie.active && tie.target && noteToEvent.has(tie.target)) {
          tie.target = noteToEvent.get(tie.target);
        }
      }

      const measureSecPerBeat = 60 / measureState.bpm;
      absoluteTime += measureMaxBeats * measureSecPerBeat;
      allMeasures.push({ lineNo: chunk[0].lineNo });
    }

    // 4. 全谱结束仍未被消费的延音线 = 悬空
    for (const tie of tieStates) {
      if (tie && tie.active) {
        errors.push({ line: tie.srcLine || 0, msg: '延音线悬空：后面没有可连接的音符' });
      }
    }

    // 5. 数值兜底：任何 NaN / Infinity 都不允许流到界面
    const clean = events.filter(e => Number.isFinite(e.time) && Number.isFinite(e.dur));
    if (clean.length !== events.length) {
      errors.push({ line: 0, msg: '检测到无效时间戳或时值，已丢弃 ' + (events.length - clean.length) + ' 个事件' });
    }
    events = clean;
    if (!Number.isFinite(absoluteTime)) {
      absoluteTime = clean.length ? Math.max.apply(null, clean.map(e => e.time + e.dur)) : 0;
      errors.push({ line: 0, msg: '总时长计算异常，已按最后一个有效事件修正' });
    }

    events.sort((a, b) => a.time - b.time);
    return { events, errors, total: absoluteTime, bpm: state.bpm, beats: state.beats, beatUnit: state.beatUnit, measures: allMeasures };
  }

  global.MusicParser = { parseScore, midiToFreq, fmtBeats };
})(window);
