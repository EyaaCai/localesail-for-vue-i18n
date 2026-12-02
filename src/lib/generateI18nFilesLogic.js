const fs = require('fs');
const path = require('path');
const mkdirp = require('mkdirp');
const {
  getCustomSetting,
  getLocales,
  getFormatOptions,
  showMessage,
  getEditor,
} = require('../utils/index');
const {
  file,
  Position,
  Range,
  WorkspaceEdit,
  workspace,
} = require('../utils/vs');
const safeEval = require('safe-eval');
const { assertOwnedPath, captureDocument, assertVersion, markDocument, guardCommand } = require('../mcp/workspaceGuard');
const { formatDocument, getFormatEdits } = require('../utils/formatDocument');

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const formatRetryDelays = [100, 250, 500, 1000];

const toJsSingleQuotedString = (value = '') =>
  `'${String(value)
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')}'`;

const isJsIdentifier = (value = '') =>
  /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(String(value));

const toJsObjectKey = (value = '') =>
  isJsIdentifier(value) ? String(value) : toJsSingleQuotedString(value);

const formatLocaleModuleEntry = (key, value, indent = '  ') =>
  `${indent}${toJsObjectKey(key)}: ${toJsSingleQuotedString(value)},`;

const getIndentString = (targetFilePath) => {
  const { tabSize, insertSpaces } = getFormatOptions(file(targetFilePath));
  return insertSpaces ? ' '.repeat(tabSize) : '\t';
};

const insertLocaleModuleEntries = (
  oldContent,
  braceIndex,
  exportDefaultEndIndex,
  items,
) => {
  const body = oldContent.substring(braceIndex + 1, exportDefaultEndIndex);
  const bodyWithoutTrailingWhitespace = body.replace(/\s+$/, '');
  const trailingWhitespace = body.slice(bodyWithoutTrailingWhitespace.length);
  const hasExistingEntries = bodyWithoutTrailingWhitespace.trim().length > 0;
  const needsComma =
    hasExistingEntries && !bodyWithoutTrailingWhitespace.trimEnd().endsWith(',');
  const separator = hasExistingEntries
    ? `${needsComma ? ',' : ''}\n`
    : '';
  const nextBody =
    bodyWithoutTrailingWhitespace +
    separator +
    items.join('\n') +
    (trailingWhitespace || '\n');

  return (
    oldContent.substring(0, braceIndex + 1) +
    nextBody +
    oldContent.substring(exportDefaultEndIndex)
  );
};

const syncDocumentWithFile = async (uri, document) => {
  captureDocument(document);
  const diskContent = fs.readFileSync(uri.fsPath, 'utf8');
  if (document.getText() === diskContent) return;

  const edit = new WorkspaceEdit();
  edit.replace(
    uri,
    new Range(new Position(0, 0), document.positionAt(document.getText().length)),
    diskContent,
  );
  const applied = await workspace.applyEdit(edit);
  if (!applied) {
    throw new Error(`Failed to refresh generated document: ${uri.fsPath}`);
  }
  markDocument(document, diskContent);
};

const saveDocument = async (
  uri,
  {
    openTextDocument = workspace.openTextDocument,
    wait = delay,
  } = {},
) => {
  let lastError;
  for (let attempt = 0; attempt <= formatRetryDelays.length; attempt++) {
    if (attempt > 0) await wait(formatRetryDelays[attempt - 1]);

    try {
      const document = await openTextDocument(uri);
      assertVersion(document);
      if (await document.save()) { markDocument(document, undefined, true); return true; }
    } catch (error) {
      lastError = error;
    }
  }

  if (lastError) {
    console.error(`Failed to save formatted file: ${uri.fsPath}`, lastError);
  }
  return false;
};

const formatFiles = async (filePaths, { headless = false } = {}) => {
  const failedFiles = [];
  let firstError;
  for (const filePath of filePaths) {
    try {
      const uri = file(filePath);
      const sourceDocument = await workspace.openTextDocument(uri);
      await syncDocumentWithFile(uri, sourceDocument);
      if (!(await formatDocument(sourceDocument, { headless, save: () => saveDocument(uri) }))) throw new Error(`Failed to apply formatting edits: ${filePath}`);
    } catch (error) {
      if (!firstError) firstError = error;
      failedFiles.push(filePath);
      console.error(`Failed to format generated file: ${filePath}`, error);
    }
  }
  if (failedFiles.length > 0) {
    throw Object.assign(new Error(`Failed to format generated files: ${failedFiles.join(', ')}. ${firstError.message}`), {
      code: firstError.code || 'format-failed',
      details: { failedFiles },
    });
  }
};

module.exports = ({ context, uri, headless = false, dryRun = false }) => {
  let finishHeadless = null;
  const headlessResult = new Promise((resolve) => {
    finishHeadless = resolve;
  });
  const finish = (payload) => {
    if (finishHeadless) finishHeadless(payload);
  };
  const finishError = (error, extra) =>
    finish(Object.assign({ ok: false, error }, extra || {}));

  let fileFsPath;
  if (uri && uri.fsPath) {
    fileFsPath = uri.fsPath;
  } else if (uri && uri.path) {
    fileFsPath = uri.path;
  } else {
    const currentEditor = getEditor();
    if (currentEditor) {
      fileFsPath = currentEditor.document.uri.fsPath;
    }
  }

  if (!fileFsPath) {
    if (!headless) {
      showMessage({
        type: 'error',
        message: 'Can not resolve workspace folder without opening a file.',
        needOpen: false
      });
    }
    finishError('no-file-path');
    return headlessResult;
  }

  const {
    useCompactPathMode = true,
    useHashKeyOnly = false,
    generateI18nFilesOutputDir = 'src/i18n/lang/zh-cn',
    generateI18nFilesExt = 'auto',
    defaultLocalesPath = 'src/locales',
  } = getCustomSetting(fileFsPath, {
    useCompactPathMode: 'useCompactPathMode',
    useHashKeyOnly: 'useHashKeyOnly',
    generateI18nFilesOutputDir: 'generateI18nFilesOutputDir',
    generateI18nFilesExt: 'generateI18nFilesExt',
    defaultLocalesPath: 'defaultLocalesPath'
  });

  if (!useCompactPathMode) {
    if (!headless) {
      showMessage({
        type: 'error',
        message: 'This feature only works when "useCompactPathMode" is enabled.',
        needOpen: false
      });
    }
    finishError('compact-mode-required');
    return headlessResult;
  }

  const { localesPath, exist } = getLocales({
    fsPath: fileFsPath,
    defaultLocalesPath,
    showError: !headless,
    showInfo: false,
  });

  if (!exist) {
    if (!localesPath) {
      finishError('no-project-root', {
        hint: '向上找不到 package.json，无法定位语言包；请将文件所在项目加入工作区或确认路径'
      });
      return headlessResult;
    }
    finishError('locale-source-not-found', { localesPath });
    return headlessResult;
  }

  const filesToFormat = [];
  (async () => {
    assertOwnedPath(localesPath);
    const sourceDocument = await workspace.openTextDocument(localesPath);
    captureDocument(sourceDocument);
    const data = sourceDocument.getText();

    let _data = {};
    try {
      _data = JSON.parse(data);
    } catch (e) {
      if (!headless) {
        showMessage({ type: 'error', message: 'Failed to parse JSON string of locales.' });
      }
      finishError('locales-json-invalid', { localesPath });
      return;
    }

    const rootPath = getLocales({ fsPath: fileFsPath, isGetRootPath: true, defaultLocalesPath });
    if (!rootPath || typeof rootPath !== 'string') {
      if (!headless) {
        showMessage({ type: 'error', message: 'Could not resolve workspace root path.' });
      }
      finishError('no-project-root', {
        hint: '向上找不到 package.json，无法确定输出目录；请将文件所在项目加入工作区或确认路径'
      });
      return;
    }

    let targetExt = generateI18nFilesExt;
    if (targetExt === 'auto') {
      const tsConfigPath = path.join(rootPath, 'tsconfig.json');
      targetExt = fs.existsSync(tsConfigPath) ? 'ts' : 'js';
    }

    const outputBaseDir = path.isAbsolute(generateI18nFilesOutputDir)
      ? generateI18nFilesOutputDir
      : path.join(rootPath, generateI18nFilesOutputDir);
    assertOwnedPath(outputBaseDir);
    Object.keys(_data).forEach((key) => {
      const parts = key.split('.');
      const fileName = parts.pop();
      const targetFile = path.join(outputBaseDir, ...parts, `${fileName}.${targetExt}`);
      assertOwnedPath(targetFile);
      if (!dryRun && typeof _data[key] === 'object' && !Array.isArray(_data[key])) {
        require('../utils/backgroundFormatting').assertBackgroundFormatting({
          uri: file(targetFile), languageId: targetExt === 'ts' ? 'typescript' : 'javascript',
        });
      }
    });

    const modules = [];
    const writeFailures = [];
    let totalEntries = 0;
    for (const key of Object.keys(_data)) {
      if (typeof _data[key] !== 'object' || Array.isArray(_data[key])) continue;

      const obj = _data[key];

      const parts = key.split('.');
      const fileName = parts.pop();
      const relativeDirPath = parts.join(path.sep);
      const targetDir = path.join(outputBaseDir, relativeDirPath);
      const targetFilePath = path.join(targetDir, `${fileName}.${targetExt}`);
      const indent = getIndentString(targetFilePath);

      const items = Object.keys(obj).map(k => {
        const finalKey = useHashKeyOnly ? k : `${key}.${k}`;
        return formatLocaleModuleEntry(finalKey, obj[k] || '', indent);
      });
      if (items.length === 0) continue;

      if (fs.existsSync(targetFilePath)) {
        let oldContent = '';
        let targetDocument = null;
        try {
          targetDocument = await workspace.openTextDocument(targetFilePath);
          captureDocument(targetDocument);
          oldContent = targetDocument.getText();
        } catch (e) {
          console.error(`Failed to read existing file: ${targetFilePath}`, e);
          writeFailures.push(targetFilePath);
          continue;
        }

        let existingObj = {};
        let startIndex = oldContent.indexOf('export default');
        let exportDefaultEndIndex = -1;
        let braceIndex = -1;

        if (startIndex !== -1) {
          braceIndex = oldContent.indexOf('{', startIndex);
          if (braceIndex !== -1) {
            let braceCount = 0;
            for (let i = braceIndex; i < oldContent.length; i++) {
              if (oldContent[i] === '{') braceCount++;
              else if (oldContent[i] === '}') {
                braceCount--;
                if (braceCount === 0) {
                  exportDefaultEndIndex = i;
                  break;
                }
              }
            }
            if (exportDefaultEndIndex !== -1) {
              const objStr = oldContent.substring(braceIndex, exportDefaultEndIndex + 1);
              try {
                existingObj = safeEval('(' + objStr + ')') || {};
              } catch (e) {
                console.error(`Failed to parse existing file object: ${targetFilePath}`, e);
                writeFailures.push(targetFilePath);
                continue;
              }
            }
          }
        }

        if (startIndex === -1 || braceIndex === -1 || exportDefaultEndIndex === -1) {
          writeFailures.push(targetFilePath);
          continue;
        }

        // 合并现有对象与新数据，实现“存在则更新，不存在则新增”
        const mergedObj = { ...existingObj };
        let hasChange = false;
        let hasExistingValueChange = false;
        const addedItems = [];
        Object.keys(_data[key]).forEach(k => {
          const finalKey = useHashKeyOnly ? k : `${key}.${k}`;
          const newVal = String(_data[key][k] || '');
          if (mergedObj[finalKey] !== newVal) {
            if (Object.prototype.hasOwnProperty.call(mergedObj, finalKey)) {
              hasExistingValueChange = true;
            } else {
              addedItems.push(formatLocaleModuleEntry(finalKey, newVal, indent));
            }
            mergedObj[finalKey] = newVal;
            hasChange = true;
          }
        });

        if (hasChange && exportDefaultEndIndex !== -1 && braceIndex !== -1) {
          // 重新构造 export default 块的内容，保留括号前后的原始代码（如 import 等）
          const contentStr =
            !hasExistingValueChange && addedItems.length > 0
              ? insertLocaleModuleEntries(
                  oldContent,
                  braceIndex,
                  exportDefaultEndIndex,
                  addedItems,
                )
              : (() => {
                  const mergedItems = Object.keys(mergedObj).map(fk =>
                    formatLocaleModuleEntry(fk, mergedObj[fk], indent),
                  );
                  const beforeBrace = oldContent.substring(0, braceIndex + 1);
                  const afterBrace = oldContent.substring(exportDefaultEndIndex);
                  return (
                    beforeBrace +
                    '\n' +
                    mergedItems.join('\n') +
                    '\n' +
                    afterBrace
                  );
                })();

          modules.push({
            file: targetFilePath,
            exists: true,
            newEntries: addedItems.length,
          });
          totalEntries += addedItems.length;
          if (!dryRun) {
            try {
              // 已存在的模块文件走编辑器 API 全量替换，避免绕过文档模型造成保存冲突
              assertVersion(sourceDocument);
              assertVersion(targetDocument);
              const edit = new WorkspaceEdit();
              const lastLine = targetDocument.lineAt(
                Math.max(targetDocument.lineCount - 1, 0),
              );
              edit.replace(
                targetDocument.uri,
                new Range(new Position(0, 0), lastLine.range.end),
                contentStr,
              );
              const applied = await workspace.applyEdit(edit);
              if (!applied) {
                throw new Error('applyEdit returned false');
              }
              markDocument(targetDocument, contentStr);
              if (targetDocument.isDirty) {
                assertVersion(targetDocument);
                if (!(await targetDocument.save())) throw new Error('save-failed');
                markDocument(targetDocument, undefined, true);
              }
              filesToFormat.push(targetFilePath);
            } catch (e) {
              console.error(`Failed to write targeted file: ${targetFilePath}`, e);
              writeFailures.push(targetFilePath);
            }
          }
        }
      } else {
        const itemsToInsert = Object.keys(_data[key]).map(k => {
          const finalKey = useHashKeyOnly ? k : `${key}.${k}`;
          return formatLocaleModuleEntry(finalKey, _data[key][k] || '', indent);
        });
        if (itemsToInsert.length === 0) continue;
        modules.push({
          file: targetFilePath,
          exists: false,
          newEntries: itemsToInsert.length,
        });
        totalEntries += itemsToInsert.length;
        if (!dryRun) {
          mkdirp.sync(targetDir);
          const contentStr = `export default {\n${itemsToInsert.join('\n')}\n};\n`;
          try {
            assertVersion(sourceDocument);
            fs.writeFileSync(targetFilePath, contentStr, { encoding: 'utf8', flag: 'wx' });
            filesToFormat.push(targetFilePath);
          } catch (e) {
            console.error(`Failed to write new file: ${targetFilePath}`, e);
            writeFailures.push(targetFilePath);
          }
        }
      }
    }

    if (dryRun) {
      finish({
        ok: writeFailures.length === 0,
        error: writeFailures.length ? 'write-failed' : undefined,
        failedFiles: writeFailures,
        dryRun: true,
        localesPath,
        outputBaseDir,
        modules,
        totalModules: modules.length,
        totalEntries,
      });
      return;
    }

    if (writeFailures.length > 0) {
      if (!headless) {
        showMessage({
          type: 'error',
          message: `Split i18n files were partially generated (failed: ${writeFailures.join(', ')}). Source JSON has not been cleared.`,
          needOpen: false
        });
      }
      finishError('write-failed', { failedFiles: writeFailures });
      return;
    }

    if (filesToFormat.length > 0) {
      try {
        await formatFiles(filesToFormat, { headless });
      } catch (e) {
        console.error('Failed to format generated i18n files:', e);
        if (!headless) {
          showMessage({
            type: 'error',
            message: 'Split i18n files were generated, but formatting failed. Source JSON has not been cleared.',
            needOpen: false
          });
        }
        finishError(e.code || 'format-failed', { message: e.message, details: e.details });
        return;
      }
    }

    try {
      // 清空源 JSON 走编辑器 API，避免文件打开时外部直写导致保存冲突
      assertVersion(sourceDocument);
      const clearEdit = new WorkspaceEdit();
      const sourceLastLine = sourceDocument.lineAt(
        Math.max(sourceDocument.lineCount - 1, 0),
      );
      clearEdit.replace(
        sourceDocument.uri,
        new Range(new Position(0, 0), sourceLastLine.range.end),
        '{}\n',
      );
      const cleared = await workspace.applyEdit(clearEdit);
      if (!cleared) {
        throw new Error('applyEdit returned false');
      }
      markDocument(sourceDocument, '{}\n');
      if (sourceDocument.isDirty) {
        assertVersion(sourceDocument);
        if (!(await sourceDocument.save())) throw new Error('save-failed');
        markDocument(sourceDocument, undefined, true);
      }
    } catch (e) {
      console.error(`Failed to clear locales file: ${localesPath}`, e);
      if (!headless) {
        showMessage({
          type: 'error',
          message: `Split i18n files were generated, but failed to clear source JSON: ${localesPath}`,
          needOpen: false
        });
      }
      finishError('clear-source-failed', { localesPath });
      return;
    }

    if (!headless) {
      showMessage({
        type: 'info',
        message: `Split i18n files have been generated to ${generateI18nFilesOutputDir} successfully.`,
        needOpen: false
      });
    }
    finish({
      ok: true,
      localesPath,
      outputBaseDir,
      modules,
      totalModules: modules.length,
      totalEntries,
      cleared: true,
    });
  })().catch((error) => {
    if (!headless) showMessage({ type: 'error', message: error.message, needOpen: false });
    finishError(error.code || 'operation-failed', { message: error.message, details: error.details });
  });

  return headlessResult;
};

module.exports = guardCommand(module.exports);
module.exports._private = {
  formatLocaleModuleEntry,
  formatFiles,
  getFormatEdits,
  getIndentString,
  saveDocument,
  isJsIdentifier,
  insertLocaleModuleEntries,
  getFormatOptions,
  toJsObjectKey,
  toJsSingleQuotedString,
};
