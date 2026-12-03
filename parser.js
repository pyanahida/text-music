/* parser.js —— v2.4 终极版（力度修饰前一个音符）
 * 补丁 1：完整支持行内 / 跨行连音线 "-"
 * 补丁 2：为每个事件附带源文本位置 src / srcList，供播放时高亮
 *   - src     = { line, start, end, text }，对应原始行内的字符区间
 *   - srcList = 同一个发声事件覆盖的所有 token（连音线合并时会变长）
 *   - spans   = 全谱 token 位置清单（去重），供只读层精确切分
 * 补丁 3：Number.isFinite 兜底，界面不再出现 NaN 秒
 */
(function (global) {
  'use strict';

  const { MIDI_MIN, MIDI_MAX, EPS, KEY_SIGNATURES, DYNAMICS } = global.MusicTheory;
  const { parseNoteToken } = global.MusicPitch;
  const { parseGlobalCommand } = global.MusicCommands;

  function midiToFreq(m) { return 440 * Math.pow(2, (m - 69) / 12); }
  function fmtBeats(x) { return String(Math.round(x * 1000) / 1000); }
  function calcBeats(denom, beatUnit, dots) {
    let base = beatUnit / denom; let total = base;
    for (let i = 0; i < dots; i++) { base /= 2; total += base; }
    return total;
  }

  // 与 commands.js 的 tokenize 完全同构，但额外保留每个 token 在行内的列区间
  function tokenizeWithPos(line) {
    const matcher = /<[^>]+>|\{[a-zA-Z.]+\}|\([^)]+\)|\.+|[^\s(){}]+/g;
    const raw = [];
    let m;
    while ((m = matcher.exec(line)) !== null) {
      raw.push({ text: m[0], start: m.index, end: m.index + m[0].length });
    }
    const out = [];
    for (let j = 0; j < raw.length; j++) {
      let cur = { text: raw[j].text, start: raw[j].start, end: raw[j].end };
      if (/^\d+$/.test(cur.text) && j + 1 < raw.length && raw[j + 1].text.startsWith('(')) {
        cur.text += raw[j + 1].text; cur.end = raw[j + 1].end; j++;
      }
      if (cur.text.includes(')') && cur.text.endsWith(')')) {
        while (j + 1 < raw.length) {
          const nx = raw[j + 1];
          if (nx.text.startsWith('{') || /^\.+$/.test(nx.text)) {
            cur.text += nx.text; cur.end = nx.end; j++;
          } else break;
        }
      }
      if (!cur.text.includes('(') && j + 1 < raw.length && raw[j + 1].text.startsWith('{')) {
        cur.text += raw[j + 1].text; cur.end = raw[j + 1].end; j++;
      }
      out.push(cur);
    }
    return out;
  }

  function parseScore(text) {
    const errors = [];
    const state = { bpm: 120, beats: 4, beatUnit: 4, scale: 'C', parts: 1 };
    const lines = text.split(/\r?\n/);

    const rawValidLines = [];
    for (let i = 0; i < lines.length; i++) {
      const original = lines[i];
      const trimmed = original.trim();
      if (!trimmed) continue;
      // pad = 行首被 trim 掉的空白数，用来把列号还原到原始行
      const pad = original.indexOf(trimmed);
      rawValidLines.push({ text: trimmed, lineNo: i + 1, pad: pad < 0 ? 0 : pad });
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
    const spanMap = new Map();   // "line:start" -> { line, start, end, text }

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

      const chunk = [{ text: currentLineText, lineNo: lineObj.lineNo, pad: lineObj.pad }];
      pc++;
      while (chunk.length < state.parts && pc < rawValidLines.length) {
        let curText = rawValidLines[pc].text;
        if (curText.startsWith('#')) break;
        chunk.push({ text: curText, lineNo: rawValidLines[pc].lineNo, pad: rawValidLines[pc].pad });
        pc++;
      }
      while (chunk.length < state.parts) chunk.push({ text: '', lineNo: chunk[0].lineNo, pad: 0 });

      const measureState = { bpm: state.bpm, beats: state.beats, beatUnit: state.beatUnit, scale: state.scale };
      const measureNotes = [];
      let measureMaxBeats = 0;
      let absoluteStartBeat = absoluteTime * (measureState.bpm / 60);

      for (let pIdx = 0; pIdx < chunk.length; pIdx++) {
        const pLine = chunk[pIdx];
        if (!pLine.text) continue;
        if (!tieStates[pIdx]) tieStates[pIdx] = { active: false, target: null, midi: null, srcLine: null };
        const tie = tieStates[pIdx];

        const posTokens = tokenizeWithPos(pLine.text);
        const tokens = posTokens.map((p) => p.text);
        let partBeats = 0;

        let lastNoteInPart = null;
        let isCresc = false;
        let crescStartBeat = 0;
        let crescStartGain = 0;

        for (let ti = 0; ti < tokens.length; ti++) {
          const tok = tokens[ti];
          const pos = posTokens[ti];
          const src = {
            line: pLine.lineNo,
            start: (pLine.pad || 0) + pos.start,
            end: (pLine.pad || 0) + pos.end,
            text: tok
          };
          const srcKey = src.line + ':' + src.start;
          if (!spanMap.has(srcKey)) spanMap.set(srcKey, src);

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

          const processNote = (midi, durBeats, bpm, isSample) => {
            let finalGain = lastNoteInPart ? lastNoteInPart.gain : (DYNAMICS['mf'] || 0.75);

            if (isCresc) {
              const currentBeatAbs = absoluteStartBeat + partBeats;
              const elapsed = currentBeatAbs - crescStartBeat;
              const totalCrescBeats = measureState.beats;
              const t = Math.min(1, elapsed / totalCrescBeats);
              const targetGain = DYNAMICS[tok.includes('dim') ? 'pppppp' : 'ffffff'];
              finalGain = crescStartGain + (targetGain - crescStartGain) * t;
            }

            const noteObj = { startBeat: partBeats, durBeats, midi, bpm, gain: finalGain, src, srcList: [src], isSample: !!isSample };
            measureNotes.push(noteObj);
            lastNoteInPart = noteObj;
          };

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
              if (measureNotes.indexOf(tie.target) !== -1) {
                tie.target.durBeats += groupBeats;
              } else {
                tie.target.dur += groupBeats * (60 / measureState.bpm);
              }
              // 长音覆盖的整段文本一起高亮
              if (!tie.target.srcList) tie.target.srcList = tie.target.src ? [tie.target.src] : [];
              tie.target.srcList.push(src);
              lastNoteInPart = tie.target;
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
                if (p.isPod) for (const exp of p.expanded) processNote(exp.midi, calcBeats(n.denom * exp.mul, measureState.beatUnit, exp.dots), measureState.bpm, exp.isSample);
                else processNote(p.midi, calcBeats(n.denom, measureState.beatUnit, p.dots), measureState.bpm, p.isSample);
              }
            } else if (n.isPod) {
              for (const exp of n.expanded) processNote(exp.midi, calcBeats(n.denom * exp.mul, measureState.beatUnit, exp.dots), measureState.bpm, exp.isSample);
            } else {
              processNote(n.midi, groupBeats, measureState.bpm, n.isSample);
            }
          }
          partBeats += groupBeats;   // 被合并的音不发声，但时间轴照常前进
        }
        measureMaxBeats = Math.max(measureMaxBeats, partBeats);
      }

      // 3. 落盘 events；把"本行待延长的 noteObj"升级成 event 引用，供下一行跨行合并
      const noteToEvent = new Map();
      for (const nt of measureNotes) {
        const secPerBeat = 60 / nt.bpm;
        const ev = {
          time: absoluteTime + nt.startBeat * secPerBeat,
          midi: nt.midi,
          freq: nt.isSample ? null : (nt.midi === null ? null : midiToFreq(nt.midi)),
          dur: nt.durBeats * secPerBeat,
          gain: nt.gain,
          src: nt.src,
          srcList: nt.srcList ? nt.srcList.slice() : (nt.src ? [nt.src] : []),
          isSample: !!nt.isSample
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

    // 5. 数值兜底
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

    // 6. token 位置清单（GOTO 重复行已去重），按行号 / 列号排序
    const spans = Array.from(spanMap.values()).sort((a, b) => (a.line - b.line) || (a.start - b.start));

    return {
      events, errors, spans,
      total: absoluteTime, bpm: state.bpm, beats: state.beats,
      beatUnit: state.beatUnit, measures: allMeasures
    };
  }

  global.MusicParser = { parseScore, midiToFreq, fmtBeats };
})(window);
