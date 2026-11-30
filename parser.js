/* parser.js —— v2.4 终极版（力度修饰前一个音符） */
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

    const events = [];
    let absoluteTime = 0;
    const allMeasures = [];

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
        if (!tieStates[pIdx]) tieStates[pIdx] = { pending: false, midi: null, noteRef: null };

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
              // 核心逻辑：力度修饰前一个音符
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

          // [FIX] 延音线 "-": parseNoteToken 返回 { isTie: true }，没有 denom/dots。
          // 旧代码没拦它，直接掉进 else 分支算 calcBeats(undefined, ...) => NaN，
          // 污染 partBeats -> measureMaxBeats -> absoluteTime -> total = NaN 秒。
          if (n.isTie) {
            const tie = tieStates[pIdx];
            if (!lastNoteInPart) {
              errors.push({ line: pLine.lineNo, msg: '延音线 “-” 前面没有音符' });
            } else {
              tie.pending = true;
              tie.midi = lastNoteInPart.midi;
              tie.noteRef = lastNoteInPart;
            }
            continue;
          }

          const processNote = (midi, durBeats, bpm) => {
            // [FIX] 消费上一条延音线：把后一个音的时值并入前一个音，合并成一个长音。
            // 只有前一个音还在本小节（尚未转成 events）时才能合并；
            // 跨小节的 "-" 退化为两个独立音，保证时间轴与音数都不丢。
            const tie = tieStates[pIdx];
            if (tie.pending) {
              tie.pending = false;
              if (midi === tie.midi && measureNotes.indexOf(tie.noteRef) !== -1) {
                tie.noteRef.durBeats += durBeats;
                lastNoteInPart = tie.noteRef;
                return; // 不新增音符；外层仍会执行 partBeats += groupBeats
              }
              // 跨小节 / 音高不一致：按普通音符继续发声
            }

            let finalGain = lastNoteInPart ? lastNoteInPart.gain : (DYNAMICS['mf'] || 0.75);
            
            // 如果处于渐变状态，计算当前音的插值
            if (isCresc) {
              const currentBeatAbs = absoluteStartBeat + partBeats;
              const elapsed = currentBeatAbs - crescStartBeat;
              const totalCrescBeats = measureState.beats; 
              const t = Math.min(1, elapsed / totalCrescBeats);
              // 暂时设定渐强到 ffff，渐弱到 pppp
              const targetGain = DYNAMICS[tok.includes('dim') ? 'pppppp' : 'ffffff'];
              finalGain = crescStartGain + (targetGain - crescStartGain) * t;
            }
            
            const noteObj = { startBeat: partBeats, durBeats, midi, bpm, gain: finalGain };
            measureNotes.push(noteObj);
            lastNoteInPart = noteObj; // 更新最后一个音符引用
          };

          let groupBeats = 0;
          if (n.isChord) {
            groupBeats = calcBeats(n.denom, measureState.beatUnit, 0);
            for (const p of n.pitches) {
              if (p.isPod) for (const exp of p.expanded) processNote(exp.midi, calcBeats(n.denom * exp.mul, measureState.beatUnit, exp.dots), measureState.bpm);
              else processNote(p.midi, calcBeats(n.denom, measureState.beatUnit, p.dots), measureState.bpm);
            }
          } else if (n.isPod) {
            groupBeats = calcBeats(n.denom, measureState.beatUnit, 0);
            for (const exp of n.expanded) processNote(exp.midi, calcBeats(n.denom * exp.mul, measureState.beatUnit, exp.dots), measureState.bpm);
          } else {
            groupBeats = calcBeats(n.denom, measureState.beatUnit, n.dots);
            processNote(n.midi, groupBeats, measureState.bpm);
          }
          partBeats += groupBeats;
        }
        measureMaxBeats = Math.max(measureMaxBeats, partBeats);
      }

      for (const nt of measureNotes) {
        const secPerBeat = 60 / nt.bpm;
        events.push({
          time: absoluteTime + nt.startBeat * secPerBeat,
          midi: nt.midi,
          freq: nt.midi === null ? null : midiToFreq(nt.midi),
          dur: nt.durBeats * secPerBeat,
          gain: nt.gain
        });
      }

      const measureSecPerBeat = 60 / measureState.bpm;
      absoluteTime += measureMaxBeats * measureSecPerBeat;
      allMeasures.push({ lineNo: chunk[0].lineNo });
    }

    events.sort((a, b) => a.time - b.time);
    return { events, errors, total: absoluteTime, bpm: state.bpm, beats: state.beats, beatUnit: state.beatUnit, measures: allMeasures };
  }

  global.MusicParser = { parseScore, midiToFreq, fmtBeats };
})(window);