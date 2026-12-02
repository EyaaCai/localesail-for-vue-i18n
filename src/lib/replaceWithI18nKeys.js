const {
  msg,
  Position,
  Range,
  WorkspaceEdit,
  executeCommand,
  workspace,
} = require('../utils/vs');
const {
  getRange,
  getLocales,
  getPrefix,
  getProjectRoot,
  getEditor,
  changeObjeValueKey,
  getCustomSetting,
  getFormatOptions,
  getValueFromDotString,
  getVueScriptRangeAtLine,
  showMessage,
  isLineInRange,
  isMixinFile,
  isVueSetupLine,
} = require('../utils');
const {
  scriptRegexp,
  propertyRegexp,
  angleBracketSpaceRegexp,
  quotationRegexp,
  spaceRegexp,
  commentRegexp,
  disableNextLineCommentRegexp,
} = require('../utils/regex');
const { operation } = require('../utils/constant');
const {
  buildI18nCall,
  createVueTemplateTagScanner,
  getI18nText,
  getTemplateInterpolationArgs,
  getVueTemplateDynamicAttributeLineState,
  getVueTemplateInterpolationLineState,
  getVueTemplateInterpolationArgs,
  hasVueTemplateInterpolation,
  resolveTemplateInterpolationArg,
  unescapeStringLiteral,
} = require('../utils/interpolation');
const {
  escapeRegExpSource,
  getScopedTranslateScopes,
  getUseI18nTranslateCallers,
} = require('../utils/inlineTranslationResolver');
const flatten = require('flat');
const { createScriptCommentScanner } = require('../utils/scriptComments');
const { assertOwnedPath, captureDocument, assertVersion, markDocument, guardCommand } = require('../mcp/workspaceGuard');
const { formatDocument: formatProjectDocument } = require('../utils/formatDocument');

const cnRegexp = /[\u4e00-\u9fa5]/;
const vueTemplateInterpolationRegexp = /\{\{\s*([^]*?)\s*\}\}/g;
const saveRetryDelays = [100, 250, 500];

const formatDocument = async (
  document,
  options,
) => {
  try {
    return await formatProjectDocument(document, options);
  } catch (error) {
    console.error('Failed to format replaced document:', error);
    error.code = error.code || 'format-failed';
    throw error;
  }
};

const saveDocument = async (
  document,
  { wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } = {},
) => {
  let lastError;
  for (let attempt = 0; attempt <= saveRetryDelays.length; attempt++) {
    if (attempt > 0) await wait(saveRetryDelays[attempt - 1]);

    try {
      assertVersion(document);
      if (await document.save()) { markDocument(document, undefined, true); return true; }
    } catch (error) {
      lastError = error;
    }
  }

  if (lastError) {
    console.error('Failed to save replaced document:', lastError);
  }
  return false;
};

const getExistingTranslateFunc = (text = '') => {
  if (/\bthis\.\$t\s*\(/.test(text)) return 'this.$t';
  if (/\$t\s*\(/.test(text)) return '$t';
  if (/\bi18n\.t\s*\(/.test(text)) return 'i18n.t';
  if (/\bt\s*\(/.test(text)) return 't';
  return null;
};

const normalizeScopePath = (value = '') =>
  String(value)
    .trim()
    .replace(/[\\/]+/g, '.')
    .replace(/\.{2,}/g, '.')
    .replace(/^\.+|\.+$/g, '');

const getDeclaredCallName = (text, name) => {
  const escapedName = escapeRegExpSource(name);
  if (new RegExp(`${escapedName}\\s*\\(`).test(text)) return name;
  if (new RegExp(`${escapedName}\\.t\\s*\\(`).test(text)) return `${name}.t`;
  return name;
};

// 声明型复用：只有能证明绑定服务于当前文件 scope（或 useI18n 解构）时才采用
const getDeclaredTranslateFunc = ({
  text = '',
  prefix = '',
  scopedTranslateFunctionNames = [],
} = {}) => {
  const useI18nCallers = getUseI18nTranslateCallers(text);
  if (useI18nCallers.length > 0) return useI18nCallers[0];

  const normalizedPrefix = normalizeScopePath(prefix);
  if (!normalizedPrefix) return null;

  const scopedScopes = getScopedTranslateScopes(
    text,
    scopedTranslateFunctionNames,
  );
  const matchedName = Object.keys(scopedScopes).find(
    (name) =>
      !name.endsWith('.t') &&
      normalizeScopePath(scopedScopes[name]) === normalizedPrefix,
  );
  return matchedName ? getDeclaredCallName(text, matchedName) : null;
};

const getTranslateFunc = ({
  isScript,
  isTemplate,
  isSetup,
  isScriptSetup,
  isTS,
  isMixinFile,
  existingTranslateFunc,
  declaredTranslateFunc,
}) => {
  if (isTemplate) {
    if (isScriptSetup && declaredTranslateFunc) return declaredTranslateFunc;
    return isScriptSetup ? 't' : '$t';
  }
  if (isSetup) {
    if (declaredTranslateFunc) return declaredTranslateFunc;
    if (
      existingTranslateFunc &&
      existingTranslateFunc !== '$t' &&
      existingTranslateFunc !== 'this.$t'
    ) {
      return existingTranslateFunc;
    }
    return 't';
  }
  if (declaredTranslateFunc) return declaredTranslateFunc;
  if (existingTranslateFunc) return existingTranslateFunc;
  if (isTS) return 't';
  if (isScript && isMixinFile) return 'this.$t';
  return '$t';
};

const replaceVueTemplateLiteralTexts = (str = '', localeObj = {}, tFunc) => {
  let result = '';
  let lastIndex = 0;
  let match;
  vueTemplateInterpolationRegexp.lastIndex = 0;
  while ((match = vueTemplateInterpolationRegexp.exec(str))) {
    result += replaceVueTemplateLiteralSegment(
      str.slice(lastIndex, match.index),
      localeObj,
      tFunc,
    );
    result += match[0];
    lastIndex = match.index + match[0].length;
  }
  result += replaceVueTemplateLiteralSegment(
    str.slice(lastIndex),
    localeObj,
    tFunc,
  );
  vueTemplateInterpolationRegexp.lastIndex = 0;
  return result;
};

const replaceVueTemplateLiteralSegment = (
  segment = '',
  localeObj = {},
  tFunc,
) => {
  const rawText = segment.trim();
  if (!cnRegexp.test(rawText)) return segment;
  const result = localeObj[unescapeStringLiteral(rawText)];
  if (!result) return segment;
  return segment.replace(rawText, `{{${buildI18nCall(tFunc, result)}}}`);
};

const resoloveLine = ({
  lineText,
  textStart = 0,
  reg,
  resoloveReg,
  resoloveMainReg,
  localeObj,
  isScript,
  isTemplate,
  isSetup,
  isScriptSetup,
  isTS,
  isMixinFile,
  existingTranslateFunc,
  declaredTranslateFunc,
}) => {
  const text = lineText.slice(textStart).replace(reg, (str) => {
    let temp = str;
    const tFunc = getTranslateFunc({
      isScript,
      isTemplate,
      isSetup,
      isScriptSetup,
      isTS,
      isMixinFile,
      existingTranslateFunc,
      declaredTranslateFunc,
    });
    if (reg === propertyRegexp) {
      const attrPart = temp.split('=')[0].replace(resoloveReg, '');
      const prefix =
        attrPart.startsWith(':') ||
        attrPart.startsWith('@') ||
        attrPart.startsWith('v-')
          ? ` ${attrPart}`
          : ` :${attrPart}`;
      const mainStr = temp.split('=')[1].replace(resoloveMainReg, '');
      const result = localeObj[unescapeStringLiteral(mainStr)];
      if (result) {
        //$t("xx")   template下 属性替换
        return `${prefix}="${tFunc}('${result}')"`;
      }
    } else {
      if (reg === angleBracketSpaceRegexp && hasVueTemplateInterpolation(str)) {
        return replaceVueTemplateLiteralTexts(str, localeObj, tFunc);
      }

      const rawStr = getI18nText(str, resoloveReg, {
        vueTemplate: reg === angleBracketSpaceRegexp,
      });
      const resultStr = unescapeStringLiteral(rawStr);
      const result = localeObj[resultStr];
      if (result) {
        //{{$t("xx")}}   template下 html替换
        if (reg === angleBracketSpaceRegexp) {
          const args = getVueTemplateInterpolationArgs(str).map((arg) =>
            resolveTemplateInterpolationArg(arg, localeObj, tFunc),
          );
          return `{{${buildI18nCall(tFunc, result, args)}}}`;
        }

        if (reg === scriptRegexp) {
          const args = getTemplateInterpolationArgs(str).map((arg) =>
            resolveTemplateInterpolationArg(arg, localeObj, tFunc),
          );
          //this.$t("xx")   script下 替换
          if (isScript) {
            return buildI18nCall(tFunc, result, args);
          }

          //$t("xx")   template下 {{ "汉字" }}替换
          if (isTemplate) {
            return buildI18nCall(tFunc, result, args);
          }
        }
      }
    }
    return str;
  });
  return {
    lineText: lineText.slice(0, textStart) + text,
  };
};

const replaceWithI18nKeys = ({ editor, context, headless = false }) => {
  let finishHeadless = null;
  const headlessResult = new Promise((resolve) => {
    finishHeadless = resolve;
  });
  const failHeadless = (error) => {
    if (finishHeadless) finishHeadless({ ok: false, error });
  };

  let currentEditor = getEditor(editor);
  if (!currentEditor) {
    failHeadless('unsupported-document');
    return headlessResult;
  }

  if (headless) {
    const { useCompactPathMode } = getCustomSetting(
      currentEditor.document.uri.fsPath,
      ['useCompactPathMode'],
    );
    if (
      useCompactPathMode &&
      !getProjectRoot(
        currentEditor.document.uri.fsPath,
        currentEditor.document.uri,
      )
    ) {
      // 不静默降级：前缀算不出完整路径时明确报错，避免查询不到完整 key
      failHeadless('no-project-root');
      return headlessResult;
    }
  }

  const { languageId } = currentEditor.document;
  const isVue = languageId === 'vue';
  const isTS = languageId === 'typescript' || languageId === 'typescriptreact';
  const lineCount = currentEditor.document.lineCount;
  const defaultLocalesPath = getCustomSetting(
    currentEditor.document.uri.fsPath,
    'defaultLocalesPath',
  );
  const range = getRange(currentEditor);
  const prefix = getPrefix(currentEditor);
  const documentText = currentEditor.document.getText();
  captureDocument(currentEditor.document);
  const {
    useCompactPathMode,
    useHashKeyOnly,
    scopedTranslateFunctionNames,
  } = getCustomSetting(currentEditor.document.uri.fsPath, [
    'useCompactPathMode',
    'useHashKeyOnly',
    'scopedTranslateFunctionNames',
  ]);
  const declaredTranslateFunc = getDeclaredTranslateFunc({
    text: documentText,
    prefix,
    scopedTranslateFunctionNames,
  });
  const existingTranslateFunc = getExistingTranslateFunc(documentText);
  const isMixinFileContext = isMixinFile({
    fsPath: currentEditor.document.uri.fsPath,
    text: documentText,
  });
  const { localesPath, exist } = getLocales({
    fsPath: currentEditor.document.uri.fsPath,
    defaultLocalesPath,
    showError: !headless,
    showInfo: false,
  });
  if (!exist) {
    failHeadless('locale-source-not-found');
    return headlessResult;
  }

  assertOwnedPath(localesPath);
  (async () => {
    const localeDocument = await workspace.openTextDocument(localesPath);
    captureDocument(localeDocument);
    const _data = JSON.parse(localeDocument.getText());
    const localeObj = changeObjeValueKey(
      _data[prefix] ||
        (useCompactPathMode ? null : getValueFromDotString(_data, prefix)),
      prefix,
      useHashKeyOnly,
    );
    // flatten(JSON.parse(data.toString()))[prefix] || {}
    if (!localeObj || Object.keys(localeObj).length === 0) {
      if (!headless) {
        msg.error(localesPath + ` not contains property '${prefix}'`);
      }
      failHeadless('locale-entries-not-found');
      return;
    }
    const lines = [];
    let inVueTemplateInterpolation = false;
    let vueTemplateDynamicAttributeQuote = null;
    let skipNextLine = false;
    const scanScriptComments = createScriptCommentScanner();
    const scanVueTemplateTag = createVueTemplateTagScanner();
    const isScriptSetup =
      isVue &&
      (range.scripts || []).some((scriptRange) => scriptRange.isSetup);
    const hasTemplateBegin = typeof range.template.begin === 'number';
    const hasTemplateEnd = typeof range.template.end === 'number';
    const hasIncompleteTemplate = hasTemplateBegin !== hasTemplateEnd;
    const hasIncompleteScript = (range.scripts || []).some(
      (scriptRange) =>
        typeof scriptRange.begin === 'number' &&
        typeof scriptRange.end !== 'number',
    );
    if (hasIncompleteTemplate) {
      if (!headless) {
        msg.error('当前vue文件template标签不完整');
      }
      failHeadless('incomplete-template');
      return;
    }
    if (hasIncompleteScript) {
      if (!headless) {
        msg.error('当前vue文件script标签不完整');
      }
      failHeadless('incomplete-script');
      return;
    }
    for (let i = 0; i < lineCount; i++) {
      //使用text替换,getWordRangeAtPosition无法替换全部
      const line = currentEditor.document.lineAt(i);
      let lineData = {
        lineText: line.text || '',
      };
      const vueScriptRange = getVueScriptRangeAtLine(range, i);
      const isTemplate = isVue && isLineInRange(i, range.template);
      const templateTextStart = isTemplate
        ? scanVueTemplateTag(lineData.lineText)
        : 0;
      const isScript = isVue ? !!vueScriptRange : true;
      const isSetup = isVue ? isVueSetupLine(range, i) : false;
      const scriptParts = isScript ? scanScriptComments(lineData.lineText) : null;

      if (skipNextLine) {
        skipNextLine = false;
        lines.push(lineData.lineText);
        continue;
      }
      const disableNextLine = scriptParts
        ? scriptParts.some(({ text, isComment }) =>
            isComment && disableNextLineCommentRegexp.test(text))
        : lineData.lineText.match(disableNextLineCommentRegexp);
      if (disableNextLine) {
        skipNextLine = true;
        lines.push(lineData.lineText);
        continue;
      }

      if (scriptParts) {
        lines.push(scriptParts.map(({ text, isComment }) => {
          if (isComment) return text;
          return resoloveLine({
            lineText: text,
            reg: scriptRegexp,
            resoloveReg: quotationRegexp,
            resoloveMainReg: quotationRegexp,
            localeObj,
            isScript,
            isTemplate,
            isSetup,
            isScriptSetup,
            isTS,
            isMixinFile: isMixinFileContext,
            existingTranslateFunc,
            declaredTranslateFunc,
          }).lineText;
        }).join(''));
        continue;
      }

      //过滤单行注释，多行注释不考虑
      if (!lineData.lineText.match(commentRegexp)) {
        const vueTemplateInterpolationState = isTemplate
          ? getVueTemplateInterpolationLineState(
              lineData.lineText,
              inVueTemplateInterpolation,
            )
          : {
              inInterpolationLine: false,
              nextInInterpolation: false,
            };
        const vueTemplateDynamicAttributeState = isTemplate
          ? getVueTemplateDynamicAttributeLineState(
              lineData.lineText,
              vueTemplateDynamicAttributeQuote,
            )
          : {
              inDynamicAttributeLine: false,
              nextActiveQuote: null,
              suppressTemplateText: false,
            };
        //匹配 template ><下的汉字
        if (
          isTemplate &&
          !vueTemplateInterpolationState.inInterpolationLine &&
          !vueTemplateDynamicAttributeState.suppressTemplateText
        ) {
          lineData = resoloveLine({
            lineText: lineData.lineText,
            textStart: templateTextStart,
            reg: angleBracketSpaceRegexp,
            resoloveReg: spaceRegexp,
            resoloveMainReg: quotationRegexp,
            localeObj,
            isScript,
            isTemplate,
            isSetup,
            isScriptSetup,
            isTS,
            isMixinFile: isMixinFileContext,
            existingTranslateFunc,
            declaredTranslateFunc,
          });
        }

        //匹配属性中的汉字
        if (lineData.lineText.match(propertyRegexp)) {
          lineData = resoloveLine({
            lineText: lineData.lineText,
            reg: propertyRegexp,
            resoloveReg: spaceRegexp,
            resoloveMainReg: quotationRegexp,
            localeObj,
            isScript,
            isTemplate,
            isSetup,
            isScriptSetup,
            isTS,
            isMixinFile: isMixinFileContext,
            existingTranslateFunc,
            declaredTranslateFunc,
          });
        }

        //匹配script中的汉字
        if (lineData.lineText.match(scriptRegexp)) {
          lineData = resoloveLine({
            lineText: lineData.lineText,
            reg: scriptRegexp,
            resoloveReg: quotationRegexp,
            resoloveMainReg: quotationRegexp,
            localeObj,
            isScript,
            isTemplate,
            isSetup,
            isScriptSetup,
            isTS,
            isMixinFile: isMixinFileContext,
            existingTranslateFunc,
            declaredTranslateFunc,
          });
        }
        inVueTemplateInterpolation =
          vueTemplateInterpolationState.nextInInterpolation;
        vueTemplateDynamicAttributeQuote =
          vueTemplateDynamicAttributeState.nextActiveQuote;
      }
      lines.push(lineData.lineText);
    }
    const editText = lines.join('\n');
    const document = currentEditor.document;
    const originalLines = documentText.split(/\r?\n/);
    let changedLines = 0;
    lines.forEach((lineText, index) => {
      if (lineText !== originalLines[index]) changedLines += 1;
    });
    const edit = new WorkspaceEdit();
    const lastLine = document.lineAt(Math.max(document.lineCount - 1, 0));
    require('../utils/backgroundFormatting').assertBackgroundFormatting(document);
    assertVersion(document);
    assertVersion(localeDocument);
    edit.replace(
      document.uri,
      new Range(new Position(0, 0), lastLine.range.end),
      editText,
    );
    const success = await workspace.applyEdit(edit);
    if (success) {
      markDocument(document, editText);
      if (!(await formatDocument(document, { headless, save: () => saveDocument(document) }))) { failHeadless('format-failed'); return; }
      if (finishHeadless) {
        finishHeadless({
          ok: true,
          prefix,
          localesPath,
          replaced: changedLines > 0,
          changedLines,
          documentPath: document.uri.fsPath,
        });
      }
      if (!headless) {
        showMessage({
          message: `${operation.replaceWithI18nKeys.title} success with \'${prefix}\' in ${localesPath}!`,
          needOpen: false,
          callback: {
            func: () => executeCommand(operation.showI18n.cmd),
            name: operation.showI18n.title,
          },
        });
      }
    } else {
      failHeadless('apply-edit-failed');
    }
  })().catch((error) => {
    if (!headless) showMessage({ type: 'error', message: error.message, needOpen: false });
    if (finishHeadless) finishHeadless({ ok: false, error: error.code || 'operation-failed', message: error.message, details: error.details });
  });

  return headlessResult;
};

module.exports = guardCommand(replaceWithI18nKeys);
module.exports._private = {
  formatDocument,
  getFormatOptions,
  saveDocument,
  getExistingTranslateFunc,
  getDeclaredTranslateFunc,
  getTranslateFunc,
  resoloveLine,
};
