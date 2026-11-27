// Keep comment text separate so extraction and replacement share the same boundaries.
const createScriptCommentScanner = () => {
  let inBlockComment = false;
  let quote = null;

  return (lineText = '') => {
    const parts = [];
    let start = 0;
    let index = 0;
    const push = (end, isComment = false) => {
      if (end > start) parts.push({ text: lineText.slice(start, end), isComment });
      start = end;
    };

    while (index < lineText.length) {
      if (inBlockComment) {
        const end = lineText.indexOf('*/', index);
        index = end < 0 ? lineText.length : end + 2;
        push(index, true);
        inBlockComment = end < 0;
        continue;
      }

      const char = lineText[index];
      if (quote) {
        if (char === '\\') {
          index += 2;
          continue;
        }
        if (char === quote) quote = null;
      } else if (char === '"' || char === "'" || char === '`') {
        quote = char;
      } else if (lineText.startsWith('//', index)) {
        push(index);
        push(lineText.length, true);
        return parts;
      } else if (lineText.startsWith('/*', index)) {
        push(index);
        inBlockComment = true;
        index += 2;
        continue;
      } else if (char === '/') {
        // Skip regex literals, including escaped slashes and character classes.
        const before = lineText.slice(0, index).trimEnd();
        if (
          !before ||
          /[([{=,:;!&|?+*%~^<>-]$/.test(before) ||
          /\b(?:return|throw|case|delete|void|typeof|yield|await|in|of|instanceof)\s*$/.test(before)
        ) {
          let inClass = false;
          for (let end = index + 1; end < lineText.length; end++) {
            const next = lineText[end];
            if (next === '\\') {
              end++;
            } else if (next === '[') {
              inClass = true;
            } else if (next === ']') {
              inClass = false;
            } else if (next === '/' && !inClass) {
              index = end;
              break;
            }
          }
        }
      }
      index++;
    }
    push(lineText.length, inBlockComment);
    return parts;
  };
};

module.exports = { createScriptCommentScanner };
