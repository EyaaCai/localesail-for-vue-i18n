const Puid = require('puid');
const { createScriptCommentScanner } = require('./scriptComments');
const { getRange, getVueScriptRangeAtLine, isLineInRange } = require('.');
const {
  scriptRegexp,
  propertyRegexp,
  angleBracketSpaceRegexp,
  quotationRegexp,
  spaceRegexp,
  commentRegexp,
  disableNextLineCommentRegexp,
  warnRegexp,
  attributeQuotationRegexp,
} = require('./regex');
const {
  createVueTemplateTagScanner,
  getI18nText,
  getTemplateInterpolationLiteralTexts,
  getVueTemplateDynamicAttributeLineState,
  getVueTemplateInterpolationLineState,
  getVueTemplateLiteralTexts,
  hasTemplateInterpolation,
  hasVueTemplateInterpolation,
  unescapeStringLiteral,
} = require('./interpolation');

const cnRegexp = /[\u4e00-\u9fa5]/;
const defaultHashLength = 8;
const minHashLength = 6;
const maxHashLength = 24;

const normalizeHashLength = (hashLength) => {
  const parsed = Number(hashLength);
  if (!Number.isFinite(parsed)) return null;
  return Math.min(maxHashLength, Math.max(minHashLength, Math.floor(parsed)));
};

const getLineCnWord = ({ lineText, reg, resoloveReg, initWordArr = [] }) => {
  let word = lineText.match(reg);
  if (!word) return initWordArr;
  if (Array.isArray(word) && word.length > 0) {
    word = word
      .reduce((result, v) => {
        //过滤特殊字符的匹配
        if (
          v.match(warnRegexp) &&
          !hasTemplateInterpolation(v) &&
          !(reg === angleBracketSpaceRegexp && hasVueTemplateInterpolation(v))
        ) {
          return result;
        }

        if (reg === angleBracketSpaceRegexp && hasVueTemplateInterpolation(v)) {
          result.push(...getVueTemplateLiteralTexts(v).map(unescapeStringLiteral));
          return result;
        }

        const i18nText =
          reg === propertyRegexp
            ? v.split('=')[1].replace(attributeQuotationRegexp, '')
            : getI18nText(v, resoloveReg, {
                vueTemplate: reg === angleBracketSpaceRegexp,
              });
        const finalText = unescapeStringLiteral(i18nText);

        if (cnRegexp.test(finalText)) {
          result.push(finalText);
        }

        if (hasTemplateInterpolation(v)) {
          result.push(...getTemplateInterpolationLiteralTexts(v));
        }

        return result;
      }, [])
      .concat(initWordArr);
  }
  return word;
};

const generateHash = (puid, hashLength, exists) => {
  let id = puid.generate();
  const length = normalizeHashLength(hashLength);
  if (length) {
    id = id.slice(-length);
  }
  while (exists(id)) {
    id = puid.generate();
    if (length) {
      id = id.slice(-length);
    }
  }
  return id;
};

const getlinesObj = (arr, puid, hashLength, existingKeys = []) => {
  const existingKeySet = new Set(existingKeys);
  return arr.reduce((p, c) => {
    const id = generateHash(
      puid,
      hashLength,
      (key) =>
        existingKeySet.has(key) || Object.prototype.hasOwnProperty.call(p, key),
    );
    existingKeySet.add(id);
    p[id] = c;
    return p;
  }, {});
};

//return linesObj
module.exports = (currentEditor, options = {}) => {
  if (!currentEditor || !currentEditor.document) return {};
  const {
    hashLength = defaultHashLength,
    existingKeys = [],
  } = options || {};
  const { lineCount, languageId, lineAt } = currentEditor.document;
  const isJavascript =
    languageId === 'javascript' || languageId === 'javascriptreact';
  const isTypescript =
    languageId === 'typescript' || languageId === 'typescriptreact';
  const isVue = languageId === 'vue';

  const { template, script, scripts } = getRange(currentEditor);
  const lines = [];
  let inVueTemplateInterpolation = false;
  let vueTemplateDynamicAttributeQuote = null;
  let skipNextLine = false;
  const scanScriptComments = createScriptCommentScanner();
  const scanVueTemplateTag = createVueTemplateTagScanner();
  for (let i = 0; i < lineCount; i++) {
    const sourceLine = lineAt(i).text;
    const inVueTemplate = isVue && isLineInRange(i, template);
    const templateTextStart = inVueTemplate ? scanVueTemplateTag(sourceLine) : 0;
    const inScript =
      isJavascript || isTypescript ||
      (isVue && !!getVueScriptRangeAtLine({ script, scripts }, i));
    const scriptParts = inScript ? scanScriptComments(sourceLine) : null;
    const lineText = scriptParts
      ? scriptParts
          .map(({ text, isComment }) => isComment ? ' '.repeat(text.length) : text)
          .join('')
      : sourceLine;
    let cnWordArr = [];

    if (skipNextLine) {
      skipNextLine = false;
      continue;
    }
    const disableNextLine = scriptParts
      ? scriptParts.some(({ text, isComment }) =>
          isComment && disableNextLineCommentRegexp.test(text))
      : lineText.match(disableNextLineCommentRegexp);
    if (disableNextLine) {
      skipNextLine = true;
      continue;
    }

    // 模板注释沿用现有过滤；脚本注释已单独屏蔽。
    if (!inScript && lineText.match(commentRegexp)) {
      continue;
    }
    //js文件(诸如mixin.js等)
    if (isJavascript || isTypescript) {
      cnWordArr = getLineCnWord({
        lineText,
        reg: scriptRegexp,
        resoloveReg: quotationRegexp,
        initWordArr: cnWordArr,
      });
    }

    //vue文件
    if (isVue) {
      const inVueScript = !!getVueScriptRangeAtLine({ script, scripts }, i);
      if (inVueTemplate) {
        const vueTemplateInterpolationState =
          getVueTemplateInterpolationLineState(
            lineText,
            inVueTemplateInterpolation,
          );
        const vueTemplateDynamicAttributeState =
          getVueTemplateDynamicAttributeLineState(
            lineText,
            vueTemplateDynamicAttributeQuote,
          );
        /*
				vue template 三种位置
				1. 标签,空行之间
				2.标签属性
				3.{{""}}之间
				*/
        const inProperty = lineText.match(propertyRegexp);
        const inTemplateScript = lineText.match(scriptRegexp);
        if (
          !vueTemplateInterpolationState.inInterpolationLine &&
          !vueTemplateDynamicAttributeState.suppressTemplateText
        ) {
          cnWordArr = getLineCnWord({
            lineText: lineText.slice(templateTextStart),
            reg: angleBracketSpaceRegexp,
            resoloveReg: spaceRegexp,
            initWordArr: cnWordArr,
          });
        }
        if (inProperty) {
          cnWordArr = getLineCnWord({
            lineText,
            reg: propertyRegexp,
            resoloveReg: quotationRegexp,
            initWordArr: cnWordArr,
          });
        }
        if (inTemplateScript) {
          cnWordArr = getLineCnWord({
            lineText,
            reg: scriptRegexp,
            resoloveReg: quotationRegexp,
            initWordArr: cnWordArr,
          });
        }
        inVueTemplateInterpolation =
          vueTemplateInterpolationState.nextInInterpolation;
        vueTemplateDynamicAttributeQuote =
          vueTemplateDynamicAttributeState.nextActiveQuote;
      }
      if (inVueScript) {
        cnWordArr = getLineCnWord({
          lineText,
          reg: scriptRegexp,
          resoloveReg: quotationRegexp,
          initWordArr: cnWordArr,
        });
      }
    }
    if (cnWordArr.length > 0) {
      lines.push(...cnWordArr);
    }
  }
  const puid = new Puid(true);
  const result = getlinesObj(
    Array.from(new Set(lines)),
    puid,
    hashLength,
    existingKeys,
  );
  return result;
};
