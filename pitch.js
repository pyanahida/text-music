/* pitch.js —— v2.3 支持 {u} 八度叠加 */
(function (global) {
  'use strict';

  const { NOTE_BASE, WHITE_KEYS } = global.MusicTheory;

  function parseBasePitch(pitchStr, keySig) {
    if (pitchStr.toUpperCase() === 'N') return { midi: null, isRest: true };

    // ===== X 记号（鼓谱 x 音符头）=====
    // 约定：X 等价于 B4 —— 4X 与 4B4 完全同音，不写八度时默认第 4 八度。
    // 可选带八度 / 临时记号：4X5 = B5、4X# = B#4、4X% = 还原 B4。
    // 在这里做一次字符串规范化再走原有全部逻辑，因此自动继承：
    // 调号、附点、连音线（同音高合并）、和弦、装饰音、力度、高亮定位。
    const xMatch = pitchStr.match(/^([Xx])(-?\d+)?([%#b♯♭×x]*)$/);
    if (xMatch) {
      const oct = (xMatch[2] === undefined) ? '4' : xMatch[2];
      pitchStr = 'B' + oct + (xMatch[3] || '');
    }

    let letter = null;
    let octave = null;
    let rest = pitchStr;
    let hasAccidental = false;
    let isNatural = false;

    const letterMatch = rest.match(/[A-Ga-g]/);
    if (letterMatch) {
      letter = letterMatch[0].toLowerCase();
      rest = rest.replace(/[A-Ga-g]/, ' ');
    } else { return null; }

    const octMatch = rest.match(/(-?\d+)/);
    if (octMatch) {
      octave = parseInt(octMatch[1], 10);
      rest = rest.replace(/-?\d+/, ' ');
    } else { return null; }

    let acc = 0;
    const accStr = rest.replace(/\s/g, '');
    for (const ch of accStr) {
      if (ch === '#' || ch === '♯') { acc += 1; hasAccidental = true; }
      else if (ch === 'b' || ch === '♭') { acc -= 1; hasAccidental = true; }
      else if (ch === '×' || ch === 'x') { acc += 2; hasAccidental = true; }
      else if (ch === '%') { isNatural = true; hasAccidental = true; }
      else return null;
    }

    if (isNatural) acc = 0;
    else if (!hasAccidental && keySig && keySig[letter] !== undefined) acc = keySig[letter];

    const midi = (octave + 1) * 12 + NOTE_BASE[letter] + acc;
    return { midi, isRest: false, letter, octave, acc };
  }

  function stepWhiteKey(pitchObj, steps) {
    if (pitchObj.isRest || pitchObj.midi === null) return pitchObj;
    let { letter, octave } = pitchObj;
    let idx = WHITE_KEYS.indexOf(letter);
    if (idx === -1) return pitchObj;

    if (steps > 0) {
      for (let s = 0; s < steps; s++) {
        idx++; if (idx >= 7) { idx = 0; octave++; }
      }
    } else {
      for (let s = 0; s < -steps; s++) {
        idx--; if (idx < 0) { idx = 6; octave--; }
      }
    }
    const newLetter = WHITE_KEYS[idx];
    const newMidi = (octave + 1) * 12 + NOTE_BASE[newLetter];
    return { midi: newMidi, isRest: false };
  }

  function parsePitchUnit(str, keySig) {
    let dots = 0;
    while (str.endsWith('.')) { dots++; str = str.slice(0, -1); }

    let basePitchStr = str;
    let modType = '';
    const modMatch = str.match(/^(.*?)\{(.*?)\}$/);
    if (modMatch) {
      basePitchStr = modMatch[1];
      modType = modMatch[2].trim().toLowerCase();
    }

    const basePitch = parseBasePitch(basePitchStr, keySig);
    if (!basePitch) return null;

    // 1. 处理 {u} 八度叠加
    if (modType === 'u') {
      const expanded = [];
      // 主音
      expanded.push({ midi: basePitch.midi, dots: dots, mul: 1 });
      // 向上一个八度 (+12 半音)
      if (basePitch.midi !== null) {
        expanded.push({ midi: basePitch.midi + 12, dots: dots, mul: 1 });
      } else {
        expanded.push({ midi: null, dots: dots, mul: 1 });
      }
      return { isPod: true, expanded: expanded };
    }

    // 2. 处理 {tr} 颤音
    if (modType === 'tr') {
      const upPitch = stepWhiteKey(basePitch, 1);
      const expanded = [];
      for (let i = 0; i < 8; i++) {
        expanded.push({
          midi: i % 2 === 0 ? basePitch.midi : upPitch.midi,
          dots: 0,
          mul: 8
        });
      }
      return { isPod: true, expanded: expanded };
    }

    // 3. 处理普通装饰音 {pod}
    if (modType) {
      const expanded = [];
      expanded.push({ midi: basePitch.midi, dots: dots, mul: 4 });

      let stepDir = 0;
      let auxAcc = 0;
      if (modType.startsWith('pod|')) stepDir = -1;
      else if (modType.startsWith('pod')) stepDir = 1;
      
      if (modType.endsWith('#')) auxAcc = 1;
      else if (modType.endsWith('b')) auxAcc = -1;

      if (stepDir !== 0 && !basePitch.isRest) {
        const neighborPitch = stepWhiteKey(basePitch, stepDir);
        if (neighborPitch.midi !== null) neighborPitch.midi += auxAcc;
        expanded.push({ midi: neighborPitch.midi, dots: dots, mul: 4 });
      } else {
        expanded.push({ midi: null, dots: dots, mul: 4 });
      }

      expanded.push({ midi: basePitch.midi, dots: dots, mul: 2 });
      return { isPod: true, expanded: expanded };
    }

    // 普通音
    return { isPod: false, midi: basePitch.midi, dots: dots };
  }

  function parseNoteToken(tok, keySig) {
    if (tok === '-') return { isTie: true };

    const openParenIdx = tok.indexOf('(');
    
    if (openParenIdx > 0) {
      const denom = parseInt(tok.slice(0, openParenIdx), 10);
      if (!Number.isFinite(denom) || denom <= 0) return null;

      let rest = tok.slice(openParenIdx + 1);
      let outerModType = '';
      let outerDots = 0;

      while (rest.endsWith('.')) { outerDots++; rest = rest.slice(0, -1); }

      const closeParenIdx = rest.lastIndexOf(')');
      if (closeParenIdx === -1) return null;

      const afterParen = rest.slice(closeParenIdx + 1).trim();
      if (afterParen.startsWith('{') && afterParen.endsWith('}')) {
        outerModType = afterParen.slice(1, -1).trim().toLowerCase();
      }
      
      const innerStr = rest.slice(0, closeParenIdx);
      const parts = innerStr.split(/[\s,]+/).filter(Boolean);
      const pitches = [];
      
      for (const p of parts) {
        let parsed;
        if (outerModType) {
          parsed = parsePitchUnit(p + '{' + outerModType + '}', keySig);
        } else {
          parsed = parsePitchUnit(p, keySig);
        }
        if (!parsed) return null; 
        
        if (parsed.isPod) {
          for (const exp of parsed.expanded) exp.dots += outerDots;
        } else {
          parsed.dots += outerDots;
        }
        
        pitches.push(parsed);
      }
      return { isChord: true, denom, pitches };
    }

    const match = tok.match(/^(\d+)(.*)$/);
    if (!match) return null;
    const denom = parseInt(match[1], 10);
    if (!Number.isFinite(denom) || denom <= 0) return null;

    const restStr = match[2];
    const parsed = parsePitchUnit(restStr, keySig);
    if (!parsed) return null;

    if (parsed.isPod) {
      return { isPod: true, denom, expanded: parsed.expanded };
    } else {
      return { denom, midi: parsed.midi, dots: parsed.dots };
    }
  }

  global.MusicPitch = { parseNoteToken };
})(window);