/* commands.js —— v2.4 完整版 */
(function (global) {
  'use strict';

  const { KEY_SIGNATURES, SCALE_ALIASES } = global.MusicTheory;

  function parseGlobalCommand(key, args, state, errors, lineNo) {
    key = key.toUpperCase();
    if (key === 'BPM') {
      const v = parseFloat(args[0]);
      if (Number.isFinite(v) && v > 0) state.bpm = v;
      else errors.push({ line: lineNo, msg: '#BPM 需要一个正数' });
    } else if (key === 'BEAT') {
      const b = parseInt(args[0], 10);
      const u = parseInt(args[1], 10);
      if (Number.isFinite(b) && b > 0 && Number.isFinite(u) && u > 0) {
        state.beats = b; state.beatUnit = u;
      } else {
        errors.push({ line: lineNo, msg: '#BEAT 需要两个正整数' });
      }
    } else if (key === 'SCALE') {
      let k = args[0];
      if (!k) errors.push({ line: lineNo, msg: '#SCALE 需要一个调名' });
      else {
        k = k.charAt(0).toUpperCase() + k.slice(1);
        if (SCALE_ALIASES[k]) k = SCALE_ALIASES[k];
        if (KEY_SIGNATURES[k]) state.scale = k;
        else errors.push({ line: lineNo, msg: '未知的调号 “' + args[0] + '”' });
      }
    } else if (key === 'PART') {
      const p = parseInt(args[0], 10);
      if (Number.isFinite(p) && p > 0) state.parts = p;
      else errors.push({ line: lineNo, msg: '#PART 需要一个正整数' });
    }
  }

  function tokenize(rawLine) {
    const rawTokens = [];
    const matcher = /<[^>]+>|\{[a-zA-Z.]+\}|\([^)]+\)|\.+|[^\s(){}]+/g;
    let match;
    while ((match = matcher.exec(rawLine)) !== null) {
      rawTokens.push(match[0]);
    }

    const tokens = [];
    for (let j = 0; j < rawTokens.length; j++) {
      let current = rawTokens[j];
      
      if (/^\d+$/.test(current) && j + 1 < rawTokens.length && rawTokens[j+1].startsWith('(')) {
        current += rawTokens[j+1]; j++;
      }
      if (current.includes(')') && current.endsWith(')')) {
        while (j + 1 < rawTokens.length) {
          const next = rawTokens[j+1];
          if (next.startsWith('{') || /^\.+$/.test(next)) { current += next; j++; } 
          else break;
        }
      }
      if (!current.includes('(') && j + 1 < rawTokens.length && rawTokens[j+1].startsWith('{')) {
        current += rawTokens[j+1]; j++;
      }
      tokens.push(current);
    }
    return tokens;
  }

  global.MusicCommands = { parseGlobalCommand, tokenize };
})(window);