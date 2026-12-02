const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { before } = require('mocha');

// You can import and use all API from the 'vscode' module
// as well as import your extension to test it
const vscode = require('vscode');
const {
	scriptRegexp,
	propertyRegexp,
	angleBracketSpaceRegexp,
	spaceRegexp,
	quotationRegexp,
	getI18nKeyAtPosition,
	getI18nKeyMatches
} = require('../../src/utils/regex');
const {
	buildI18nCall,
	createVueTemplateTagScanner,
	getI18nText,
	getTemplateInterpolationArgs,
	getTemplateInterpolationLiteralTexts,
	getVueTemplateDynamicAttributeLineState,
	getVueTemplateInterpolationLineState,
	getVueTemplateLiteralTexts,
	resolveTemplateInterpolationArg,
	unescapeStringLiteral,
	getVueTemplateInterpolationArgs
} = require('../../src/utils/interpolation');
const retrieveCN = require('../../src/utils/retrieveCN');
const {
	formatDocument,
	getFormatOptions,
	saveDocument: saveReplacedDocument,
	getExistingTranslateFunc,
	getDeclaredTranslateFunc,
	getTranslateFunc,
	resoloveLine,
} = require('../../src/lib/replaceWithI18nKeys')._private;
const {
	formatLocaleModuleEntry,
	getFormatEdits,
	getIndentString,
	saveDocument,
	isJsIdentifier,
	insertLocaleModuleEntries,
	toJsObjectKey,
	toJsSingleQuotedString
} =
	require('../../src/lib/generateI18nFilesLogic')._private;
const { isMixinFile } = require('../../src/utils');
const {
	mergeExtractedEntries
} = require('../../src/lib/updateJson')._private;
const {
	getLocaleValueByKey,
	getRange,
	isVueSetupLine
} = require('../../src/utils');
const { defaultConfig } = require('../../src/utils/constant');
const {
	extractExportDefaultObject,
	getSplitFileCandidates,
	normalizeSplitLocalePathAliases,
	getScopedTranslateScopes,
	getUseLocaleScopes,
	getUseI18nTranslateCallers,
	readSplitLocaleFile
} = require('../../src/utils/inlineTranslationResolver');
const {
	createLocaleResolver,
	clearLocaleFileCache,
	formatPreviewText,
	getAvailableLocales,
	getCandidateKeys,
	getPreviewLocaleName,
	getPreviewKeysSignature,
	getSourcePathPrefix,
	isDefaultLocalesPathFallback,
	readCachedLocaleFile,
	resolveLocaleValues,
	updateDecorations
} = require('../../src/lib/inlineTranslationPreview')._private;
const {
	getJsonKeyLocation,
	getLocaleKeyLocation,
	findJavaScriptKeyLocation
} = require('../../src/lib/localeKeyLocation');
const { provideDefinition } =
	require('../../src/lib/provideDefinition');
const { createToolSet, TOOL_DEFINITIONS } = require('../../src/mcp/tools');
const { withWorkspaceGuard } = require('../../src/mcp/workspaceGuard');
const {
	mapLimit,
	resolveBatchTargets
} = require('../../src/mcp/tools')._private;
const packageJson = require('../../package.json');
// const myExtension = require('../extension');
const createEditor = (text, languageId) => {
	const lines = text.split('\n');
	return {
		document: {
			languageId,
			lineCount: lines.length,
			lineAt: (line) => ({ text: lines[line] }),
			getWordRangeAtPosition: (position, regex) => {
				regex.lastIndex = 0;
				const matched = regex.test(lines[position.line]);
				regex.lastIndex = 0;
				if (!matched) return undefined;
				return { start: { line: position.line } };
			}
		}
	};
};

suite('Extension Test Suite', () => {
	before(() => {
		vscode.window.showInformationMessage('Start all tests.');
	});

	test('Sample test', () => {
		assert.equal(-1, [1, 2, 3].indexOf(5));
		assert.equal(-1, [1, 2, 3].indexOf(0));
	});

	test('CJK extraction does not require CJK as the first character', () => {
		const cn = '\u4e2d\u6587\u4e2d\u6587\u4e2d\u6587';
		const mixed = 'english \u4e2d\u6587 text';
		assert.deepStrictEqual(
			`const label = '1. ${cn}...';`.match(scriptRegexp),
			[`'1. ${cn}...'`]
		);
		assert.deepStrictEqual(
			`const label = "${mixed}";`.match(scriptRegexp),
			[`"${mixed}"`]
		);
		assert.deepStrictEqual(
			`<span title="1. ${cn}..."></span>`.match(propertyRegexp),
			[` title="1. ${cn}..."`]
		);
		assert.deepStrictEqual(
			`<span title="${mixed}"></span>`.match(propertyRegexp),
			[` title="${mixed}"`]
		);
		assert.deepStrictEqual(
			`<span>1. ${cn}...</span>`.match(angleBracketSpaceRegexp),
			[`1. ${cn}...`]
		);
		assert.deepStrictEqual(
			`<span>${mixed}</span>`.match(angleBracketSpaceRegexp),
			[mixed]
		);
	});

	test('Extraction and replacement preserve complete copy containing greater-than signs', () => {
		const copy = '若适用对象中卖家类型重复，将按照【指定客户>指定等级客户>指定标签客户>指定分组客户>全部客户】的顺序收费。';
		const key = 'views.demo.ab12cd34';
		const cases = [
			{
				languageId: 'typescript',
				reg: scriptRegexp,
				line: `const tip = '${copy}';`,
				expected: `const tip = t('${key}');`,
			},
			{
				languageId: 'vue',
				reg: propertyRegexp,
				line: `<span title="${copy}" />`,
				expected: `<span :title="$t('${key}')" />`,
			},
			{
				languageId: 'vue',
				reg: angleBracketSpaceRegexp,
				line: `<span v-if="count > 1">${copy}</span><br />`,
				expected: `<span v-if="count > 1">{{$t('${key}')}}</span><br />`,
			},
			{
				languageId: 'vue',
				reg: angleBracketSpaceRegexp,
				line: copy,
				expected: `{{$t('${key}')}}`,
			},
		];
		for (const { languageId, reg, line, expected } of cases) {
			const isTemplate = languageId === 'vue';
			const source = isTemplate ? `<template>\n${line}\n</template>` : line;
			const values = Object.values(retrieveCN(createEditor(source, languageId)));
			assert.deepStrictEqual(values, [copy], line);
			const { lineText } = resoloveLine({
				lineText: line,
				reg,
				resoloveReg: isTemplate ? spaceRegexp : quotationRegexp,
				resoloveMainReg: quotationRegexp,
				localeObj: { [values[0]]: key },
				isTemplate,
				isScript: !isTemplate,
				isTS: languageId === 'typescript',
			});
			assert.strictEqual(lineText, expected, line);
		}
	});

	test('Multiline tag endings keep attributes separate from copy containing greater-than signs', () => {
		const openingLine = '  <el-button v-if="count > 0"';
		const closingLine = '    plain>确认</el-button>';
		const textLine = '    VIP>普通客户';
		const leadingSignLine = '    >其他客户';
		const source = [
			'<template>',
			openingLine,
			closingLine,
			'  <p>',
			textLine,
			leadingSignLine,
			'  </p>',
			'</template>',
		].join('\n');
		assert.deepStrictEqual(Object.values(retrieveCN(createEditor(source, 'vue'))), [
			'确认',
			'VIP>普通客户',
			'>其他客户',
		]);

		const scanTag = createVueTemplateTagScanner();
		scanTag(openingLine);
		const { lineText } = resoloveLine({
			lineText: closingLine,
			textStart: scanTag(closingLine),
			reg: angleBracketSpaceRegexp,
			resoloveReg: spaceRegexp,
			localeObj: { '确认': 'views.demo.ab12cd34' },
			isTemplate: true,
		});
		assert.strictEqual(lineText, "    plain>{{$t('views.demo.ab12cd34')}}</el-button>");
	});

	test('Standalone attribute lines are excluded from template text extraction', () => {
		const line = '          label="\u5df2\u9000\u6b3e"';
		assert.strictEqual(line.match(angleBracketSpaceRegexp), null);
		assert.deepStrictEqual(line.match(propertyRegexp), [
			' label="\u5df2\u9000\u6b3e"',
		]);
		const editor = createEditor(
			[
				'<template>',
				'  <ServiceFeeLine',
				'    v-if="row.alibbTotalRefundAmount"',
				'    label="\u5df2\u9000\u6b3e"',
				'    :value="row.alibbTotalRefundAmount"',
				'  />',
				'</template>',
			].join('\n'),
			'vue'
		);
		assert.deepStrictEqual(Object.values(retrieveCN(editor)), [
			'\u5df2\u9000\u6b3e',
		]);
	});

	test('Disable next line comments skip extraction for the following line', () => {
		const editor = createEditor(
			[
				'<template>',
				'  <!-- localesail-disable-next-line -->',
				'  <div>\u8df3\u8fc7\u6211</div>',
				'  <div>\u4fdd\u7559\u6211</div>',
				'</template>',
			].join('\n'),
			'vue'
		);
		assert.deepStrictEqual(Object.values(retrieveCN(editor)), [
			'\u4fdd\u7559\u6211',
		]);
	});

	['javascript', 'typescript', 'vue'].forEach((languageId) => {
		test(`Extraction keeps code before trailing comments in ${languageId}`, () => {
			const lines = [
				"const a = '哈哈'; // 注释" + '\\',
				"const b = '下一行'; // '不提取注释里的字符串'",
				"// const ignored = '整行注释';",
			];
			const source = languageId === 'vue'
				? ['<script setup>', ...lines, '</script>'].join('\n')
				: lines.join('\n');
			assert.deepStrictEqual(
				Object.values(retrieveCN(createEditor(source, languageId))),
				['哈哈', '下一行']
			);
		});
	});

	test('Extraction preserves comment markers inside script strings', () => {
		const source = [
			"const url = 'https://example.com/中文'; // '不提取'",
			'const text = "中文 // 不是注释";',
			'const template = `中文 /* 不是注释 */`;',
		].join('\n');
		assert.deepStrictEqual(
			Object.values(retrieveCN(createEditor(source, 'javascript'))),
			['https://example.com/中文', '中文 // 不是注释', '中文 /* 不是注释 */']
		);
	});

	test('Extraction and replacement preserve trailing script comments', async function () {
		this.timeout(15000);
		const root = fs.mkdtempSync(path.join(os.tmpdir(), 'localesail-comments-'));
		try {
			fs.mkdirSync(path.join(root, 'src'), { recursive: true });
			fs.mkdirSync(path.join(root, 'locales'));
			fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'comments-test' }));
			fs.writeFileSync(path.join(root, 'localesailrc.json'), JSON.stringify({
				defaultLocalesPath: 'locales', langFile: 'zh-cn.json',
				useCompactPathMode: true, useCompactModeBasePath: 'src', useHashKeyOnly: false,
			}));
			fs.writeFileSync(path.join(root, 'locales/zh-cn.json'), '{}');
			const tools = createToolSet({});
			const call = async (name, args) => JSON.parse(await withWorkspaceGuard([root], true, () => tools.callTool(name, args)));
			for (const ext of ['js', 'ts']) {
				const file = path.join(root, `src/page.${ext}`);
				const comments = ["// '哈哈' 注释" + '\\', "// const ignored = '哈哈';"];
				const lines = [`const a = '哈哈'; ${comments[0]}`, comments[1], "const b = '下一行';"];
				fs.writeFileSync(file, lines.join('\n'));
				const written = await call('write_locale', { path: file });
				assert.strictEqual(written.ok, true, JSON.stringify(written));
				assert.deepStrictEqual(Object.values(written.newEntries).sort(), ['哈哈', '下一行'].sort());
				const replaced = await call('apply_i18n_keys', { path: file });
				assert.strictEqual(replaced.ok, true, JSON.stringify(replaced));
				assert.strictEqual(replaced.replaced, true);
				const result = fs.readFileSync(file, 'utf8');
				comments.forEach((comment) => assert.ok(result.includes(comment), result));
				assert.ok(!result.includes("const a = '哈哈'"), result);
				assert.ok(!result.includes("'下一行'"), result);
			}
		} finally {
			await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
		}
	});

	test('Script extraction ignores block comments and respects ignore directives', () => {
		const source = [
			'/*',
			"const ignored = '注释内文案';",
			"*/ const a = '保留'; /* '注释内字符串' */ const b = '继续';",
			'// localesail-disable-next-line',
			"const skipped = '跳过'; // 注释" + '\\',
			"const c = '// localesail-disable-next-line 中文';",
			"const d = '下一行';",
		].join('\n');
		assert.deepStrictEqual(
			Object.values(retrieveCN(createEditor(source, 'javascript'))),
			['保留', '继续', '// localesail-disable-next-line 中文', '下一行']
		);
	});

	test('Script comment scanning handles regex slashes and escaped quotes', () => {
		const { createScriptCommentScanner } = require('../../src/utils/scriptComments');
		const lines = [
			String.raw`const pattern = /['"/]/; const a = '哈哈'; // '忽略'`,
			String.raw`const url = /https?:\/\//; const b = '中文'; // '忽略'`,
			String.raw`const ratio = total / count; const c = '中文'; // '忽略'`,
			String.raw`const quote = '中文\' // 字符串'; // '忽略'`,
		];
		const scan = createScriptCommentScanner();
		lines.forEach((line) => {
			const parts = scan(line);
			assert.strictEqual(parts.map(({ text }) => text).join(''), line);
			assert.deepStrictEqual(parts.filter(({ isComment }) => isComment), [
				{ text: "// '忽略'", isComment: true },
			]);
		});
	});

	test('Generated hash key length is configurable', () => {
		const editor = createEditor(
			[
				'<template>',
				'  <div>\u4f60\u597d</div>',
				'  <div>\u4e16\u754c</div>',
				'</template>',
			].join('\n'),
			'vue'
		);
		assert.deepStrictEqual(
			Object.keys(retrieveCN(editor, { hashLength: 8 }))
				.map((key) => key.length),
			[8, 8]
		);
		assert.deepStrictEqual(
			Object.keys(retrieveCN(editor, { hashLength: 3 }))
				.map((key) => key.length),
			[6, 6]
		);
	});

	test('Bound attribute expressions are not extracted as template text', () => {
		const ternaryLine = `          :title="isAdd ? '\u6dfb\u52a0' : '\u5220\u9664'"`;
		const i18nArgsLine =
			`          :title="t('5zmpjxrt99s0', ['\u54c8\u55bd'])"`;
		assert.strictEqual(ternaryLine.match(angleBracketSpaceRegexp), null);
		assert.strictEqual(i18nArgsLine.match(angleBracketSpaceRegexp), null);
		assert.deepStrictEqual(ternaryLine.match(scriptRegexp), [
			"'\u6dfb\u52a0'",
			"'\u5220\u9664'",
		]);
		assert.deepStrictEqual(i18nArgsLine.match(scriptRegexp), [
			"'\u54c8\u55bd'",
		]);

		const editor = createEditor(
			[
				'<template>',
				'  <el-button',
				ternaryLine,
				'  />',
				'  <el-button',
				i18nArgsLine,
				'  />',
				'</template>',
			].join('\n'),
			'vue'
		);
		assert.deepStrictEqual(Object.values(retrieveCN(editor)).sort(), [
			'\u5220\u9664',
			'\u54c8\u55bd',
			'\u6dfb\u52a0',
		].sort());
	});

	test('Multiline bound attribute expressions are not extracted as template text', () => {
		const source = [
			'<template>',
			'  <el-button',
			'    :title="',
			'      a',
			"        ? '\u4f60\u597d'",
			"        : '\u4e16\u754c'",
			'    "',
			'  />',
			'</template>',
		];
		let state = getVueTemplateDynamicAttributeLineState(source[2], null);
		assert.strictEqual(state.inDynamicAttributeLine, true);
		state = getVueTemplateDynamicAttributeLineState(source[4], state.nextActiveQuote);
		assert.strictEqual(state.inDynamicAttributeLine, true);
		assert.deepStrictEqual(source[4].match(scriptRegexp), ["'\u4f60\u597d'"]);
		assert.strictEqual(state.suppressTemplateText, true);
		assert.strictEqual(
			getVueTemplateDynamicAttributeLineState(
				'          <strong v-if="!isEdit">\u901a\u884c\u8bc1{{ index + 1 }}</strong>',
				null,
			).suppressTemplateText,
			false
		);

		const editor = createEditor(source.join('\n'), 'vue');
		assert.deepStrictEqual(Object.values(retrieveCN(editor)).sort(), [
			'\u4e16\u754c',
			'\u4f60\u597d',
		].sort());
	});

	test('Template expressions with Chinese remain script matches', () => {
		const mixed = 'english \u4e2d\u6587';
		const lineText = `<span>{{ test ? "${mixed}" : "" }}</span>`;
		assert.strictEqual(lineText.match(angleBracketSpaceRegexp), null);
		assert.deepStrictEqual(lineText.match(scriptRegexp), [`"${mixed}"`]);
	});

	test('Multiline Vue interpolation expressions are not extracted as template text', () => {
		const source = [
			'<template>',
			'  <div>',
			'    {{',
			'      IS_XIONGYITONG_MODE',
			"        ? '\u4f60\u731c'",
			"        : '\u4e0d\u5bf9'",
			'    }}',
			'  </div>',
			'</template>',
		];
		let state = getVueTemplateInterpolationLineState(source[2], false);
		assert.strictEqual(state.inInterpolationLine, true);
		state = getVueTemplateInterpolationLineState(source[4], state.nextInInterpolation);
		assert.strictEqual(state.inInterpolationLine, true);
		assert.deepStrictEqual(source[4].match(scriptRegexp), ["'\u4f60\u731c'"]);

		const editor = createEditor(source.join('\n'), 'vue');
		assert.deepStrictEqual(Object.values(retrieveCN(editor)).sort(), [
			'\u4e0d\u5bf9',
			'\u4f60\u731c',
		].sort());
	});

	test('Vue template text with interpolation extracts static copy only', () => {
		const text = '\u53d1\u8fd0\u5355\u53f7\uff1a{{ detail.carriageId }}';
		assert.deepStrictEqual(
			`<div>${text}</div>`.match(angleBracketSpaceRegexp),
			[text]
		);
		assert.deepStrictEqual(
			getVueTemplateLiteralTexts(text),
			['\u53d1\u8fd0\u5355\u53f7\uff1a']
		);
		assert.deepStrictEqual(
			getVueTemplateInterpolationArgs(text),
			['detail.carriageId']
		);
		assert.strictEqual(
			buildI18nCall('$t', '6gsy9j06ouo0', getVueTemplateInterpolationArgs(text)),
			"$t('6gsy9j06ouo0', [detail.carriageId])"
		);
	});

	test('Update I18n extracts static template text around Vue interpolations', () => {
		const source = [
			'<template>',
			'  <div class="ship-order-sn">\u53d1\u8fd0\u5355\u53f7\uff1a{{ detail.carriageId }}</div>',
			'  <div class="pass-list">',
			'    <Form ref="passForm" :model="form" :label-width="110">',
			'      <div v-for="(pass, index) in form.arrivalPassList" :key="pass.localKey" class="pass-card">',
			'        <div class="pass-card-title">',
			'          <strong v-if="!isEdit">\u901a\u884c\u8bc1{{ index + 1 }}</strong>',
			'          <span',
			'            v-if="!isEdit && form.arrivalPassList.length > 1"',
			'            class="tms-text-btn delete-pass"',
			'            type="text"',
			'            @click="handleRemove(index)"',
			'          >',
			'            \u5220\u9664',
			'          </span>',
			'        </div>',
			'      </div>',
			'    </Form>',
			'  </div>',
			'  <Button v-if="!isEdit && form.arrivalPassList.length < 10" type="dashed" long @click="handleAdd">',
			'    + \u65b0\u589e\u901a\u884c\u8bc1',
			'  </Button>',
			'</template>',
		];
		const editor = createEditor(source.join('\n'), 'vue');
		const values = Object.values(retrieveCN(editor)).sort();
		assert.deepStrictEqual(values, [
			'+ \u65b0\u589e\u901a\u884c\u8bc1',
			'\u5220\u9664',
			'\u53d1\u8fd0\u5355\u53f7\uff1a',
			'\u901a\u884c\u8bc1',
		].sort());
	});

	test('Template literal interpolation is normalized and restored as i18n params', () => {
		const normalized =
			'\u672c\u6b21\u5171\u6253\u5370{0}\u4e2a\u8ba2\u5355' +
			'\uff0c\u8bf7\u786e\u8ba4\u662f\u5426\u5df2\u5168\u90e8\u6253\u5370';
		const text =
			'`\u672c\u6b21\u5171\u6253\u5370${successOrderIds.value.length}' +
			'\u4e2a\u8ba2\u5355\uff0c\u8bf7\u786e\u8ba4\u662f\u5426' +
			'\u5df2\u5168\u90e8\u6253\u5370`';
		assert.deepStrictEqual(text.match(scriptRegexp), [text]);
		assert.strictEqual(
			getI18nText(text, /["'`]/g),
			normalized
		);
		assert.deepStrictEqual(
			getTemplateInterpolationArgs(text),
			['successOrderIds.value.length']
		);
		assert.strictEqual(
			buildI18nCall('t', '6gsy9j06ouo0', getTemplateInterpolationArgs(text)),
			"t('6gsy9j06ouo0', [successOrderIds.value.length])"
		);
	});

	test('Template literal interpolation supports quotes inside expressions', () => {
		const emptyFallback = "`\u4f60\u597d${this.text ? this.text : ''}`";
		const cnFallback = "`\u4f60\u597d${this.text ? this.text : '\u4e16\u754c'}`";
		assert.deepStrictEqual(emptyFallback.match(scriptRegexp), [emptyFallback]);
		assert.deepStrictEqual(cnFallback.match(scriptRegexp), [cnFallback]);
		assert.strictEqual(getI18nText(emptyFallback, /["'`]/g), '\u4f60\u597d{0}');
		assert.strictEqual(getI18nText(cnFallback, /["'`]/g), '\u4f60\u597d{0}');
		assert.deepStrictEqual(
			getTemplateInterpolationArgs(emptyFallback),
			["this.text ? this.text : ''"]
		);
		assert.deepStrictEqual(
			getTemplateInterpolationArgs(cnFallback),
			["this.text ? this.text : '\u4e16\u754c'"]
		);
		assert.deepStrictEqual(
			getTemplateInterpolationLiteralTexts(emptyFallback),
			[]
		);
		assert.deepStrictEqual(
			getTemplateInterpolationLiteralTexts(cnFallback),
			['\u4e16\u754c']
		);
		assert.strictEqual(
			resolveTemplateInterpolationArg(
				"this.text ? this.text : '\u4e16\u754c'",
				{ '\u4e16\u754c': 'pages.home.world' },
				'this.$t'
			),
			"this.text ? this.text : this.$t('pages.home.world')"
		);
	});

	test('Update I18n extracts Chinese literals inside template interpolation expressions', () => {
		const source = "const label = `\u4f60\u597d${this.text ? this.text : '\u4e16\u754c'}`;";
		const editor = createEditor(source, 'javascript');
		const values = Object.values(retrieveCN(editor)).sort();
		assert.deepStrictEqual(values, [
			'\u4f60\u597d{0}',
			'\u4e16\u754c',
		].sort());
	});

	test('Mixin detection enables this.$t for mixins path or Vue options export', () => {
		assert.strictEqual(
			isMixinFile({ fsPath: 'D:/project/src/mixins/user.js' }),
			true
		);
		assert.strictEqual(
			isMixinFile({ fsPath: 'D:/project/src/mixin.js' }),
			true
		);
		assert.strictEqual(
			isMixinFile({
				fsPath: 'D:/project/src/helpers/user.js',
				text: 'export default { methods: { greet() { return "\u4f60\u597d"; } } }'
			}),
			true
		);
		assert.strictEqual(
			isMixinFile({
				fsPath: 'D:/project/src/utils/user.js',
				text: 'export const greet = () => "\u4f60\u597d";'
			}),
			false
		);
	});

	test('Replace I18n reuses existing translate function style', () => {
		assert.strictEqual(
			getExistingTranslateFunc("const title = $t('common.title')"),
			'$t'
		);
		assert.strictEqual(
			getDeclaredTranslateFunc({
				text: "const { t: tt } = useI18n(); tt('common.title')",
			}),
			'tt'
		);
		assert.strictEqual(
			getExistingTranslateFunc("const { t } = useI18n(); t('common.title')"),
			't'
		);
		assert.strictEqual(
			getTranslateFunc({
				isSetup: true,
				isTS: false,
				isScript: true,
				isMixinFile: false,
				existingTranslateFunc: '$t',
			}),
			't'
		);
		assert.strictEqual(
			getTranslateFunc({
				isSetup: true,
				isTS: false,
				isScript: true,
				isMixinFile: false,
				existingTranslateFunc: null,
			}),
			't'
		);
		assert.strictEqual(
			getTranslateFunc({
				isTemplate: true,
				isSetup: false,
				isScriptSetup: false,
				isTS: false,
				isScript: false,
				isMixinFile: false,
				existingTranslateFunc: 'this.$t',
			}),
			'$t'
		);
		assert.strictEqual(
			getTranslateFunc({
				isTemplate: true,
				isSetup: false,
				isScriptSetup: true,
				isTS: false,
				isScript: false,
				isMixinFile: false,
				existingTranslateFunc: 'this.$t',
			}),
			't'
		);
	});

	test('Replace I18n reuses declared scoped translate bindings', () => {
		const prefix = 'views.customer.index';
		const scopedTranslateFunctionNames = ['useLocale'];
		assert.strictEqual(
			getDeclaredTranslateFunc({
				text: "const $t = useLocale('views.customer.index'); $t('title')",
				prefix,
				scopedTranslateFunctionNames,
			}),
			'$t'
		);
		assert.strictEqual(
			getDeclaredTranslateFunc({
				text: "const originT = useLocale('views.customer.index');",
				prefix,
				scopedTranslateFunctionNames,
			}),
			'originT'
		);
		assert.strictEqual(
			getDeclaredTranslateFunc({
				text: "const globalT = useLocale('globalVar');",
				prefix,
				scopedTranslateFunctionNames,
			}),
			null
		);
		assert.strictEqual(
			getDeclaredTranslateFunc({
				text: "const { t } = useLocale('views/customer/index');",
				prefix,
				scopedTranslateFunctionNames,
			}),
			't'
		);
		assert.strictEqual(
			getDeclaredTranslateFunc({
				text: "const i18n = useLocale('views.customer.index'); i18n.t('title')",
				prefix,
				scopedTranslateFunctionNames,
			}),
			'i18n.t'
		);
		assert.strictEqual(
			getDeclaredTranslateFunc({
				text: "const tt = useScopedI18n('views.customer.index'); tt('title')",
				prefix,
				scopedTranslateFunctionNames: ['useScopedI18n'],
			}),
			'tt'
		);
		assert.strictEqual(
			getDeclaredTranslateFunc({
				text: "const $t = useLocale('views.customer.index');",
				prefix,
				scopedTranslateFunctionNames: [],
			}),
			null
		);
		assert.strictEqual(
			getDeclaredTranslateFunc({
				text: "const $t = useLocale('views.customer.index');",
				prefix: '',
				scopedTranslateFunctionNames,
			}),
			null
		);
	});

	test('Replace I18n prefers declared translate bindings in script setup', () => {
		assert.strictEqual(
			getTranslateFunc({
				isTemplate: true,
				isScriptSetup: true,
				isSetup: false,
				isTS: false,
				isScript: false,
				isMixinFile: false,
				existingTranslateFunc: '$t',
				declaredTranslateFunc: '$t',
			}),
			'$t'
		);
		assert.strictEqual(
			getTranslateFunc({
				isTemplate: true,
				isScriptSetup: true,
				isSetup: false,
				isTS: false,
				isScript: false,
				isMixinFile: false,
				existingTranslateFunc: null,
				declaredTranslateFunc: 'originT',
			}),
			'originT'
		);
		assert.strictEqual(
			getTranslateFunc({
				isTemplate: true,
				isScriptSetup: false,
				isSetup: false,
				isTS: false,
				isScript: false,
				isMixinFile: false,
				existingTranslateFunc: 'this.$t',
				declaredTranslateFunc: 'tt',
			}),
			'$t'
		);
		assert.strictEqual(
			getTranslateFunc({
				isSetup: true,
				isTS: false,
				isScript: true,
				isMixinFile: false,
				existingTranslateFunc: '$t',
				declaredTranslateFunc: '$t',
			}),
			'$t'
		);
		assert.strictEqual(
			getTranslateFunc({
				isSetup: true,
				isTS: false,
				isScript: true,
				isMixinFile: false,
				existingTranslateFunc: '$t',
			}),
			't'
		);
	});

	test('Replace I18n formats the document after applying replacement edits', async () => {
		const options = getFormatOptions(vscode.Uri.file(__filename));
		assert.strictEqual(typeof options.tabSize, 'number');
		assert.strictEqual(typeof options.insertSpaces, 'boolean');

		const document = {
			uri: vscode.Uri.file(__filename),
		};
		let commandName = null;
		let applied = false;
		const result = await formatDocument(document, {
			execute: async (name) => {
				commandName = name;
				return [
					{
						range: new vscode.Range(
							new vscode.Position(0, 0),
							new vscode.Position(0, 0)
						),
						newText: ''
					}
				];
			},
			workspaceApi: {
				applyEdit: async () => {
					applied = true;
					return true;
				}
			}
		});

		assert.strictEqual(result, true);
		assert.strictEqual(commandName, 'vscode.executeFormatDocumentProvider');
		assert.strictEqual(applied, true);
	});

	test('Replace I18n saves the document after formatting', async () => {
		let saveCount = 0;
		const saved = await saveReplacedDocument(
			{
				save: async () => {
					saveCount += 1;
					return true;
				}
			},
			{ wait: async () => {} }
		);

		assert.strictEqual(saved, true);
		assert.strictEqual(saveCount, 1);
	});

	test('Replace I18n retries saving when the document save is temporarily unavailable', async () => {
		let saveCount = 0;
		const saved = await saveReplacedDocument(
			{
				save: async () => {
					saveCount += 1;
					return saveCount === 3;
				}
			},
			{ wait: async () => {} }
		);

		assert.strictEqual(saved, true);
		assert.strictEqual(saveCount, 3);
	});

	test('Vue Options API setup function is treated as setup context', () => {
		const editor = createEditor(
			[
				'<script>',
				'export default {',
				'  setup() {',
				"    const title = '\u7ec4\u5408\u5f0f\u6807\u9898';",
				'    return { title };',
				'  },',
				'  methods: {',
				"    open() { return '\u9009\u9879\u5f0f\u6807\u9898'; }",
				'  }',
				'};',
				'</script>',
			].join('\n'),
			'vue'
		);
		const range = getRange(editor);

		assert.strictEqual(isVueSetupLine(range, 3), true);
		assert.strictEqual(isVueSetupLine(range, 7), false);
		assert.strictEqual(
			getTranslateFunc({
				isSetup: isVueSetupLine(range, 3),
				isTS: false,
				isScript: true,
				isMixinFile: true,
				existingTranslateFunc: '$t',
			}),
			't'
		);
		assert.strictEqual(
			getTranslateFunc({
				isSetup: isVueSetupLine(range, 7),
				isTS: false,
				isScript: true,
				isMixinFile: true,
				existingTranslateFunc: null,
			}),
			'this.$t'
		);
	});

	test('Vue extraction reads script setup and classic script blocks together', () => {
		const editor = createEditor(
			[
				'<template>',
				'  <div>\u6a21\u677f\u6587\u6848</div>',
				'</template>',
				'<script setup>',
				"const setupTitle = '\u7ec4\u5408\u5f0f\u6587\u6848';",
				'</script>',
				'<script>',
				'export default {',
				'  data() {',
				"    return { classicTitle: '\u4f20\u7edf\u6587\u6848' };",
				'  }',
				'};',
				'</script>',
			].join('\n'),
			'vue'
		);
		const range = getRange(editor);
		assert.strictEqual(range.scripts[0].isSetup, true);
		assert.strictEqual(range.scripts[1].isSetup, false);
		assert.strictEqual(
			getTranslateFunc({
				isTemplate: true,
				isScriptSetup: range.scripts.some(
					(scriptRange) => scriptRange.isSetup
				),
				isSetup: false,
				isTS: false,
				isScript: false,
				isMixinFile: false,
				existingTranslateFunc: 'this.$t',
			}),
			't'
		);

		assert.deepStrictEqual(Object.values(retrieveCN(editor)).sort(), [
			'\u4f20\u7edf\u6587\u6848',
			'\u6a21\u677f\u6587\u6848',
			'\u7ec4\u5408\u5f0f\u6587\u6848',
		].sort());
	});

	test('I18n detail lookup supports generated translate calls', () => {
		const lineText =
			"this.$t('pages.home.title'); $t(\"common.ok\"); t('setup.title'); i18n.t('global.name'); tt('alias.title')";
		assert.deepStrictEqual(
			getI18nKeyMatches(lineText, ['tt']).map(({ key }) => key),
			['pages.home.title', 'common.ok', 'setup.title', 'global.name', 'alias.title']
		);
		assert.strictEqual(
			getI18nKeyAtPosition(lineText, lineText.indexOf('setup.title') + 2),
			'setup.title'
		);
		assert.strictEqual(
			getI18nKeyAtPosition(lineText, lineText.indexOf('alias.title') + 2, ['tt']),
			'alias.title'
		);
		assert.deepStrictEqual(
			getI18nKeyMatches(lineText, ['tt']).map(({ caller }) => caller),
			['this.$t', '$t', 't', 'i18n.t', 'tt']
		);
	});

	test('I18n detail lookup resolves hash-only keys from nested locale paths', () => {
		const localeObj = {
			'views.account.print_page.print_invoice.index.6gt5yaxm60k0':
				'1.本次共打印${0}个订单，请确认是否已全部打印'
		};
		assert.deepStrictEqual(
			getLocaleValueByKey(localeObj, '6gt5yaxm60k0'),
			{
				exist: true,
				key: 'views.account.print_page.print_invoice.index.6gt5yaxm60k0',
				value: '1.本次共打印${0}个订单，请确认是否已全部打印'
			}
		);
	});

	test('Split locale module entries escape newline-sensitive string content', () => {
		const key = 'views.user.list.6ha2uoilwh01';
		const value =
			'1、等待物流扫描上网的订单...\n' +
			'2、目前只统计... <br/>\n' +
			'`模板字符串中提取的真实换行`\n' +
			"包含单引号'和反斜杠\\";
		const entry = formatLocaleModuleEntry(key, value);

		assert.strictEqual(entry.includes('\n'), false);
		assert.strictEqual(entry.includes('\\n'), true);
		assert.strictEqual(
			toJsSingleQuotedString("包含单引号'和反斜杠\\"),
			"'包含单引号\\'和反斜杠\\\\'"
		);
		assert.deepStrictEqual(
			Function(`return ({\n${entry}\n});`)(),
			{ [key]: value }
		);
		assert.strictEqual(
			formatLocaleModuleEntry('a b', '值', '\t'),
			"\t'a b': '值',"
		);
	});

	test('Extracted script string literals are unescaped to runtime values', () => {
		const editor = createEditor(
			[
				"const tip = '不是哥们\\n你好';",
				"const path = 'C:\\\\tmp 目录';",
				'const label = `订单\\t编号`;',
			].join('\n'),
			'javascript'
		);
		assert.deepStrictEqual(Object.values(retrieveCN(editor)).sort(), [
			'C:\\tmp 目录',
			'不是哥们\n你好',
			'订单\t编号',
		].sort());
	});

	test('String literal unescape keeps unknown escapes and lone backslashes intact', () => {
		assert.strictEqual(unescapeStringLiteral('a\\nb'), 'a\nb');
		assert.strictEqual(unescapeStringLiteral('a\\\\nb'), 'a\\nb');
		assert.strictEqual(unescapeStringLiteral('\\u4e2d'), '中');
		assert.strictEqual(unescapeStringLiteral('a\\qb'), 'aqb');
		assert.strictEqual(unescapeStringLiteral('a\\'), 'a\\');
		assert.strictEqual(unescapeStringLiteral('行尾\\\n续行'), '行尾续行');
	});

	test('Interpolation literal keeps runtime escape semantics', () => {
		const editor = createEditor(
			"const msg = `前${'不是哥们\\n你好'}后`;",
			'javascript'
		);
		assert.deepStrictEqual(
			Object.values(retrieveCN(editor)).sort(),
			['不是哥们\n你好', '前{0}后'].sort()
		);
	});

	test('Replace matches locale values that were unescaped during extraction', () => {
		const lineText = "const tip = '不是哥们\\n你好';";
		const { lineText: replaced } = resoloveLine({
			lineText,
			reg: scriptRegexp,
			resoloveReg: quotationRegexp,
			resoloveMainReg: quotationRegexp,
			localeObj: { '不是哥们\n你好': 'views.demo.ab12cd34' },
			isScript: true,
			isTemplate: false,
			isSetup: false,
			isScriptSetup: false,
			isTS: false,
			isMixinFile: false,
			existingTranslateFunc: null,
		});
		assert.strictEqual(replaced, "const tip = $t('views.demo.ab12cd34');");
	});

	test('Extracted template text unescapes newline sequences', () => {
		const editor = createEditor(
			[
				'<template>',
				'  <div>',
				'    不是哥们\\n你好菜',
				'  </div>',
				'</template>',
			].join('\n'),
			'vue'
		);
		assert.deepStrictEqual(Object.values(retrieveCN(editor)), [
			'不是哥们\n你好菜',
		]);
	});

	test('Template text segments around interpolation unescape newline sequences', () => {
		const editor = createEditor(
			[
				'<template>',
				'  <div>发运单号：{{ detail.id }}\\n请核对</div>',
				'</template>',
			].join('\n'),
			'vue'
		);
		assert.deepStrictEqual(Object.values(retrieveCN(editor)).sort(), [
			'发运单号：',
			'\n请核对',
		].sort());
	});

	test('Replace matches template text values that were unescaped during extraction', () => {
		const lineText = '不是哥们\\n你好菜';
		const { lineText: replaced } = resoloveLine({
			lineText,
			reg: angleBracketSpaceRegexp,
			resoloveReg: spaceRegexp,
			resoloveMainReg: quotationRegexp,
			localeObj: { '不是哥们\n你好菜': 'views.customer.goods.6abc1234' },
			isScript: false,
			isTemplate: true,
			isSetup: false,
			isScriptSetup: true,
			isTS: false,
			isMixinFile: false,
			existingTranslateFunc: null,
		});
		assert.strictEqual(replaced, "{{t('views.customer.goods.6abc1234')}}");
	});

	test('Replace matches interpolation-adjacent segments with unescaped values', () => {
		const lineText = '发运单号：{{ detail.id }}\\n请核对';
		const { lineText: replaced } = resoloveLine({
			lineText,
			reg: angleBracketSpaceRegexp,
			resoloveReg: spaceRegexp,
			resoloveMainReg: quotationRegexp,
			localeObj: {
				'发运单号：': 'views.customer.print_page.p1',
				'\n请核对': 'views.customer.print_page.p2',
			},
			isScript: false,
			isTemplate: true,
			isSetup: false,
			isScriptSetup: true,
			isTS: false,
			isMixinFile: false,
			existingTranslateFunc: null,
		});
		assert.strictEqual(
			replaced,
			"{{t('views.customer.print_page.p1')}}{{ detail.id }}{{t('views.customer.print_page.p2')}}"
		);
	});

	test('Extracted attribute lines produce a single unescaped entry', () => {
		const editor = createEditor(
			[
				'<template>',
				'  <div',
				'    title="不是哥们\\n你好菜"',
				'  ></div>',
				'</template>',
			].join('\n'),
			'vue'
		);
		assert.deepStrictEqual(Object.values(retrieveCN(editor)), [
			'不是哥们\n你好菜',
		]);
	});

	test('Replace matches attribute values that were unescaped during extraction', () => {
		const lineText = '    title="不是哥们\\n你好菜"';
		const { lineText: replaced } = resoloveLine({
			lineText,
			reg: propertyRegexp,
			resoloveReg: spaceRegexp,
			resoloveMainReg: quotationRegexp,
			localeObj: { '不是哥们\n你好菜': 'views.customer.goods.a1b2c3d4' },
			isScript: false,
			isTemplate: true,
			isSetup: false,
			isScriptSetup: true,
			isTS: false,
			isMixinFile: false,
			existingTranslateFunc: null,
		});
		assert.strictEqual(
			replaced,
			"    :title=\"t('views.customer.goods.a1b2c3d4')\""
		);
	});

	test('Update merge treats legacy escaped values as the same copy', () => {
		const merged = mergeExtractedEntries(
			{
				beqy2a00: '不是哥们\n你好菜',
				beqy2m80: '不是哥们\\n你好菜',
			},
			{ '6abc1234': '不是哥们\n你好菜' }
		);
		assert.deepStrictEqual(merged, { '6abc1234': '不是哥们\n你好菜' });
	});

	test('Format options follow the indentation of neighbor files', () => {
		const rootDir = fs.mkdtempSync(
			path.join(os.tmpdir(), 'localesail-format-options-')
		);
		for (const name of ['spaces2', 'spaces4', 'tabs']) {
			fs.mkdirSync(path.join(rootDir, name), { recursive: true });
		}
		fs.writeFileSync(
			path.join(rootDir, 'spaces2', 'existing.ts'),
			'export default {\n  key: 1,\n};\n'
		);
		fs.writeFileSync(
			path.join(rootDir, 'spaces4', 'existing.ts'),
			'export default {\n    key: 1,\n};\n'
		);
		fs.writeFileSync(
			path.join(rootDir, 'tabs', 'existing.ts'),
			'export default {\n\tkey: 1,\n};\n'
		);

		assert.deepStrictEqual(
			getFormatOptions(
				vscode.Uri.file(path.join(rootDir, 'spaces2', 'index.ts'))
			),
			{ tabSize: 2, insertSpaces: true }
		);
		assert.deepStrictEqual(
			getFormatOptions(
				vscode.Uri.file(path.join(rootDir, 'spaces4', 'index.ts'))
			),
			{ tabSize: 4, insertSpaces: true }
		);
		assert.deepStrictEqual(
			getFormatOptions(
				vscode.Uri.file(path.join(rootDir, 'tabs', 'index.ts'))
			),
			{ tabSize: 2, insertSpaces: false }
		);
		assert.strictEqual(
			getIndentString(path.join(rootDir, 'spaces2', 'index.ts')),
			'  '
		);
		assert.strictEqual(
			getIndentString(path.join(rootDir, 'spaces4', 'index.ts')),
			'    '
		);
		assert.strictEqual(
			getIndentString(path.join(rootDir, 'tabs', 'index.ts')),
			'\t'
		);
	});

	test('Split locale module entries use host-compatible property key syntax', () => {
		assert.strictEqual(isJsIdentifier('wyxh4b40'), true);
		assert.strictEqual(isJsIdentifier('constant.warehouse.wyxh4b40'), false);
		assert.strictEqual(toJsObjectKey('wyxh4b40'), 'wyxh4b40');
		assert.strictEqual(
			toJsObjectKey('constant.warehouse.wyxh4b40'),
			"'constant.warehouse.wyxh4b40'",
		);
		assert.strictEqual(
			formatLocaleModuleEntry('wyxh4b40', '\u4f60\u597d'),
			"  wyxh4b40: '\u4f60\u597d',",
		);
		assert.strictEqual(
			formatLocaleModuleEntry('constant.warehouse.wyxh4b40', '\u4f60\u597d'),
			"  'constant.warehouse.wyxh4b40': '\u4f60\u597d',",
		);
	});

	test('Split locale formatting retries when the formatter is not ready', async () => {
		let attempts = 0;
		let openCount = 0;
		const edits = await getFormatEdits(vscode.Uri.file(__filename), {
			openTextDocument: async () => {
				openCount += 1;
			},
			wait: async () => {},
			execute: async () => {
				attempts += 1;
				if (attempts < 3) {
					throw new Error('formatter is not ready');
				}
				return [];
			}
		});

		assert.deepStrictEqual(edits, []);
		assert.strictEqual(attempts, 3);
		assert.strictEqual(openCount, 3);
	});

	test('Split locale formatting saves the latest document model', async () => {
		let openCount = 0;
		let saveCount = 0;
		const firstDocument = {
			save: async () => {
				saveCount += 1;
				return false;
			}
		};
		const latestDocument = {
			save: async () => {
				saveCount += 1;
				return true;
			}
		};
		const uri = vscode.Uri.file(__filename);
		const saved = await saveDocument(uri, {
			openTextDocument: async () => {
				openCount += 1;
				return openCount === 1 ? firstDocument : latestDocument;
			},
			wait: async () => {}
		});

		assert.strictEqual(saved, true);
		assert.strictEqual(openCount, 2);
		assert.strictEqual(saveCount, 2);
	});

	test('Adding split locale entries preserves existing multiline template literals', () => {
		const oldContent = [
			'export default {',
			"  '5unx1gvh4a10': `1、仓位所有商品的库存数量都为0时，仓位状态从“已占用”变更成“可回收”</br>",
			'  2、回收后，仓位状态将变成“空闲”`,',
			'};',
		].join('\n');
		const braceIndex = oldContent.indexOf('{');
		const exportDefaultEndIndex = oldContent.lastIndexOf('}');
		const content = insertLocaleModuleEntries(
			oldContent,
			braceIndex,
			exportDefaultEndIndex,
			["  'new.key': '新增文案',"],
		);

		assert.strictEqual(
			content,
			[
				'export default {',
				"  '5unx1gvh4a10': `1、仓位所有商品的库存数量都为0时，仓位状态从“已占用”变更成“可回收”</br>",
				'  2、回收后，仓位状态将变成“空闲”`,',
				"  'new.key': '新增文案',",
				'};',
			].join('\n'),
		);
		assert.strictEqual(content.includes('\\</br>'), false);
	});

	test('Inline translation preview resolves split locale files by key path', () => {
		const baseDir = fs.mkdtempSync(
			path.join(os.tmpdir(), 'localesail-inline-preview-')
		);
		const targetDir = path.join(baseDir, 'views', 'user');
		const targetFile = path.join(targetDir, 'list.js');
		fs.mkdirSync(targetDir, { recursive: true });
		fs.writeFileSync(
			targetFile,
			[
				'import shared from "./shared";',
				'export default {',
				"  'views.user.list.title': '用户列表',",
				"  'views.user.list.description': '用户描述',",
				'};',
			].join('\n'),
			'utf8'
		);

		assert.deepStrictEqual(
			getSplitFileCandidates(baseDir, 'views.user.list.title'),
			[
				path.join(baseDir, 'views', 'user', 'list.js'),
				path.join(baseDir, 'views', 'user', 'list.ts')
			]
		);
		assert.strictEqual(
			extractExportDefaultObject(fs.readFileSync(targetFile, 'utf8')),
			[
				'{',
				"  'views.user.list.title': '用户列表',",
				"  'views.user.list.description': '用户描述',",
				'}'
			].join('\n')
		);
		assert.deepStrictEqual(readSplitLocaleFile(targetFile), {
			'views.user.list.title': '用户列表',
			'views.user.list.description': '用户描述'
		});
	});

	test('Inline translation preview builds aliased split locale candidates', () => {
		const baseDir = path.join(os.tmpdir(), 'localesail-inline-alias');
		const key =
			'order.components.OrderList.components.BatchPackagingDialog.index.5y3e1zf8xo40';
		const sourceBasePath = path.join(baseDir, 'src');
		const sourceFilePath = path.join(
			sourceBasePath,
			'views',
			'forwarder',
			'order',
			'components',
			'OrderList',
			'components',
			'BatchPackagingDialog',
			'index.vue'
		);

		assert.deepStrictEqual(
			normalizeSplitLocalePathAliases({
				order: ['views/forwarder/order'],
				'order/components': ['views/forwarder/order/components'],
			}).map(({ fromParts, targetPartsList }) => [
				fromParts,
				targetPartsList,
			]),
			[
				[
					['order', 'components'],
					[['views', 'forwarder', 'order', 'components']],
				],
				[['order'], [['views', 'forwarder', 'order']]],
			]
		);
		assert.deepStrictEqual(
			getSplitFileCandidates(baseDir, key, {
				pathAliases: {
					order: ['views/forwarder/order'],
					'order/components': ['views/forwarder/order/components'],
				},
				sourceBasePath,
				sourceFilePath,
			}),
			[
				path.join(
					baseDir,
					'order',
					'components',
					'OrderList',
					'components',
					'BatchPackagingDialog',
					'index.js'
				),
				path.join(
					baseDir,
					'order',
					'components',
					'OrderList',
					'components',
					'BatchPackagingDialog',
					'index.ts'
				),
				path.join(
					baseDir,
					'views',
					'forwarder',
					'order',
					'components',
					'OrderList',
					'components',
					'BatchPackagingDialog',
					'index.js'
				),
				path.join(
					baseDir,
					'views',
					'forwarder',
					'order',
					'components',
					'OrderList',
					'components',
					'BatchPackagingDialog',
					'index.ts'
				),
			]
		);
	});

	test('Inline translation preview adds source path candidates for hash-only keys without compact mode', () => {
		const rootDir = fs.mkdtempSync(
			path.join(os.tmpdir(), 'localesail-hash-source-path-')
		);
		const sourceFile = path.join(
			rootDir,
			'src',
			'views',
			'forwarder',
			'order',
			'components',
			'OrderList',
			'components',
			'BatchPackagingDialog',
			'index.vue'
		);
		const document = {
			uri: { fsPath: sourceFile },
		};

		fs.mkdirSync(path.dirname(sourceFile), { recursive: true });
		fs.writeFileSync(path.join(rootDir, 'package.json'), '{}', 'utf8');
		fs.writeFileSync(
			path.join(rootDir, 'localesailrc.json'),
			JSON.stringify({
				useHashKeyOnly: true,
				useCompactPathMode: false,
				useCompactModeBasePath: 'src',
			}),
			'utf8'
		);

		assert.strictEqual(
			getSourcePathPrefix(sourceFile),
			'views.forwarder.order.components.OrderList.components.BatchPackagingDialog.index'
		);
		assert.deepStrictEqual(
			getCandidateKeys(document, '5y3e1zf8xo40'),
			[
				'BatchPackagingDialog.index.5y3e1zf8xo40',
				'views.forwarder.order.components.OrderList.components.BatchPackagingDialog.index.5y3e1zf8xo40',
				'5y3e1zf8xo40',
			]
		);
	});

	test('Inline translation preview detects useLocale scoped short keys', () => {
		const text =
			"const t = useLocale('views.customer.home.home_index.index');\n" +
			"const tt = useScopedI18n('views.order.detail');\n" +
			"const { t: scopedT } = useScopedI18n('views.product.detail');\n" +
			"const { t: tx } = useI18n();\n" +
			"const composer = useI18n();\n" +
			"const title = t('6anxu4s45zs0');\n" +
			"const order = tt('title');\n" +
			"const product = scopedT('name');\n" +
			"const save = composer.t('common.save');\n" +
			"const global = tx('common.ok');";

		assert.deepStrictEqual(getUseLocaleScopes(text), {
			t: 'views.customer.home.home_index.index',
			't.t': 'views.customer.home.home_index.index'
		});
		assert.deepStrictEqual(
			getScopedTranslateScopes(text, ['useLocale', 'useScopedI18n']),
			{
				t: 'views.customer.home.home_index.index',
				't.t': 'views.customer.home.home_index.index',
				tt: 'views.order.detail',
				'tt.t': 'views.order.detail',
				scopedT: 'views.product.detail'
			}
		);
		assert.deepStrictEqual(getUseI18nTranslateCallers(text), ['tx', 'composer.t']);
	});

	test('Inline translation preview uses one locale and hover resolves all locales', () => {
		const rootDir = fs.mkdtempSync(
			path.join(os.tmpdir(), 'localesail-multi-locale-')
		);
		const sourceFile = path.join(rootDir, 'src', 'views', 'user', 'list.vue');
		const zhDir = path.join(rootDir, 'src', 'i18n', 'lang', 'zh-cn', 'views', 'user');
		const enDir = path.join(rootDir, 'src', 'i18n', 'lang', 'en-us', 'views', 'user');
		const localesDir = path.join(rootDir, 'src', 'locales');

		fs.mkdirSync(path.dirname(sourceFile), { recursive: true });
		fs.mkdirSync(zhDir, { recursive: true });
		fs.mkdirSync(enDir, { recursive: true });
		fs.mkdirSync(localesDir, { recursive: true });
		fs.writeFileSync(path.join(rootDir, 'package.json'), '{}', 'utf8');
		fs.writeFileSync(
			path.join(rootDir, 'localesailrc.json'),
			JSON.stringify({
				defaultLocalesPath: 'src/locales',
				generateI18nFilesOutputDir: 'src/i18n/lang/zh-cn',
				langFile: 'zh-cn.json',
				previewLocale: 'en-us',
				scopedTranslateFunctionNames: ['useLocale']
			}),
			'utf8'
		);
		fs.writeFileSync(
			path.join(zhDir, 'list.js'),
			"export default { 'views.user.list.title': '用户列表' };",
			'utf8'
		);
		fs.writeFileSync(
			path.join(enDir, 'list.js'),
			"export default { 'views.user.list.title': 'Users' };",
			'utf8'
		);
		fs.writeFileSync(
			path.join(localesDir, 'ja-jp.json'),
			JSON.stringify({ views: { user: { list: { title: 'ユーザー' } } } }),
			'utf8'
		);

		const document = {
			uri: { fsPath: sourceFile },
			getText: () =>
				"const t = useLocale('views.user.list');\nconst title = t('title');"
		};
		const resolver = createLocaleResolver(document);
		const allResults = resolveLocaleValues(document, 'title', 't');

		assert.strictEqual(getPreviewLocaleName(sourceFile), 'en-us');
		assert.deepStrictEqual(
			getAvailableLocales(sourceFile).map(({ name }) => name),
			['en-us', 'ja-jp', 'zh-cn']
		);
		assert.strictEqual(resolver('title', 't').value, 'Users');
		assert.strictEqual(resolver('title', 't').source, 'split');
		assert.deepStrictEqual(
			allResults.map(({ localeName, value, source }) => [localeName, value, source]),
			[
				['en-us', 'Users', 'split'],
				['ja-jp', 'ユーザー', 'defaultLocalesPath'],
				['zh-cn', '用户列表', 'split']
			]
		);
		assert.strictEqual(isDefaultLocalesPathFallback(allResults[1]), true);
		assert.strictEqual(
			formatPreviewText(allResults[1]),
			'[D] ユーザー'
		);
		assert.strictEqual(formatPreviewText(allResults[0]), 'Users');
	});

	test('Inline translation preview resolves split locale files by alias and source path fallback', () => {
		const rootDir = fs.mkdtempSync(
			path.join(os.tmpdir(), 'localesail-alias-locale-')
		);
		const sourceFile = path.join(
			rootDir,
			'src',
			'views',
			'forwarder',
			'order',
			'components',
			'OrderList',
			'components',
			'BatchPackagingDialog',
			'index.vue'
		);
		const splitDir = path.join(
			rootDir,
			'src',
			'locale',
			'lang',
			'zh-cn',
			'views',
			'forwarder',
			'order',
			'components',
			'OrderList',
			'components',
			'BatchPackagingDialog'
		);
		const splitFile = path.join(splitDir, 'index.js');
		const aliasKey =
			'order.components.OrderList.components.BatchPackagingDialog.index.5y3e1zf8xo40';
		const legacyKey = 'legacy.random.place.index.7q1qzzzzzzzz';

		fs.mkdirSync(path.dirname(sourceFile), { recursive: true });
		fs.mkdirSync(splitDir, { recursive: true });
		fs.writeFileSync(path.join(rootDir, 'package.json'), '{}', 'utf8');
		fs.writeFileSync(
			path.join(rootDir, 'localesailrc.json'),
			JSON.stringify({
				generateI18nFilesOutputDir: 'src/locale/lang/zh-cn',
				langFile: 'zh-cn.json',
				splitLocalePathAliases: {
					'order/components': ['views/forwarder/order/components'],
				}
			}),
			'utf8'
		);
		fs.writeFileSync(
			splitFile,
			[
				'export default {',
				`  '${aliasKey}': '其他费用',`,
				`  '${legacyKey}': '兜底文案',`,
				'};',
			].join('\n'),
			'utf8'
		);

		const document = {
			uri: { fsPath: sourceFile },
			getText: () =>
				[
					`this.$t('${aliasKey}')`,
					`this.$t('${legacyKey}')`,
				].join('\n')
		};
		const resolver = createLocaleResolver(document);

		assert.strictEqual(resolver(aliasKey, 'this.$t').value, '其他费用');
		assert.strictEqual(resolver(aliasKey, 'this.$t').filePath, splitFile);
		assert.strictEqual(resolver(legacyKey, 'this.$t').value, '兜底文案');
		assert.strictEqual(resolver(legacyKey, 'this.$t').filePath, splitFile);
	});

	test('Definition provider jumps to the resolved split locale key', () => {
		const rootDir = fs.mkdtempSync(
			path.join(os.tmpdir(), 'localesail-definition-')
		);
		const sourceFile = path.join(rootDir, 'src', 'views', 'home.vue');
		const splitFile = path.join(
			rootDir,
			'src',
			'i18n',
			'lang',
			'zh-cn',
			'views',
			'home.js'
		);
		const sourceText = "this.$t('views.home.title')";

		fs.mkdirSync(path.dirname(sourceFile), { recursive: true });
		fs.mkdirSync(path.dirname(splitFile), { recursive: true });
		fs.writeFileSync(path.join(rootDir, 'package.json'), '{}', 'utf8');
		fs.writeFileSync(
			path.join(rootDir, 'localesailrc.json'),
			JSON.stringify({
				generateI18nFilesOutputDir: 'src/i18n/lang/zh-cn',
				langFile: 'zh-cn.json'
			}),
			'utf8'
		);
		fs.writeFileSync(
			splitFile,
			[
				'export default {',
				"  'views.home.title': '首页',",
				'};'
			].join('\n'),
			'utf8'
		);

		const document = {
			uri: vscode.Uri.file(sourceFile),
			getText: () => sourceText,
			lineAt: () => ({ text: sourceText })
		};
		const position = new vscode.Position(
			0,
			sourceText.indexOf('views.home.title') + 2
		);
		const definition = provideDefinition(document, position);

		assert.ok(definition);
		assert.strictEqual(
			definition.uri.fsPath.toLowerCase(),
			splitFile.toLowerCase()
		);
		assert.strictEqual(definition.range.start.line, 1);
		assert.strictEqual(definition.range.start.character, 2);
		assert.strictEqual(
			definition.range.end.character,
			'  \'views.home.title\''.length
		);
	});

	test('Locale key location resolves nested JSON and generated module keys', () => {
		const json = [
			'{',
			'  "pages": {',
			'    "home": {',
			'      "title": "首页"',
			'    }',
			'  }',
			'}'
		].join('\n');
		const jsonLocation = getJsonKeyLocation(json, 'pages.home.title');
		assert.deepStrictEqual(jsonLocation, {
			startOffset: json.indexOf('"title"'),
			endOffset: json.indexOf('"title"') + '"title"'.length
		});

		const module = [
			'export default {',
			"  'pages.home.title': '首页',",
			'};'
		].join('\n');
		const moduleLocation = findJavaScriptKeyLocation(
			module,
			'pages.home.title'
		);
		assert.deepStrictEqual(moduleLocation, {
			startOffset: module.indexOf("'pages.home.title'"),
			endOffset:
				module.indexOf("'pages.home.title'") +
				"'pages.home.title'".length
		});
		assert.deepStrictEqual(
			getLocaleKeyLocation(path.join(os.tmpdir(), 'missing-locale.json'), 'x'),
			null
		);
	});

	test('Inline translation preview caches locale files until they change', () => {
		const tempDir = fs.mkdtempSync(
			path.join(os.tmpdir(), 'localesail-locale-cache-')
		);
		const localeFile = path.join(tempDir, 'zh-cn.json');
		let parseCount = 0;
		const parser = (filePath) => {
			parseCount += 1;
			return JSON.parse(fs.readFileSync(filePath, 'utf8'));
		};

		clearLocaleFileCache();
		fs.writeFileSync(localeFile, '{"title":"用户"}', 'utf8');
		assert.deepStrictEqual(readCachedLocaleFile(localeFile, parser), {
			title: '用户'
		});
		assert.deepStrictEqual(readCachedLocaleFile(localeFile, parser), {
			title: '用户'
		});
		assert.strictEqual(parseCount, 1);

		fs.writeFileSync(localeFile, '{"title":"用户列表"}', 'utf8');
		assert.deepStrictEqual(readCachedLocaleFile(localeFile, parser), {
			title: '用户列表'
		});
		assert.strictEqual(parseCount, 2);
		clearLocaleFileCache();
	});

	test('Inline translation preview updates immediately when a key line is deleted', () => {
		const rootDir = fs.mkdtempSync(
			path.join(os.tmpdir(), 'localesail-inline-edit-')
		);
		const sourceFile = path.join(rootDir, 'src', 'views', 'user', 'list.vue');
		const localeFile = path.join(rootDir, 'src', 'locales', 'zh-cn.json');
		let text = "this.$t('views.user.list.title')";
		const appliedDecorations = [];
		const decorationTypes = [];

		fs.mkdirSync(path.dirname(sourceFile), { recursive: true });
		fs.mkdirSync(path.dirname(localeFile), { recursive: true });
		fs.writeFileSync(path.join(rootDir, 'package.json'), '{}', 'utf8');
		fs.writeFileSync(
			path.join(rootDir, 'localesailrc.json'),
			JSON.stringify({
				defaultLocalesPath: 'src/locales',
				langFile: 'zh-cn.json'
			}),
			'utf8'
		);
		fs.writeFileSync(
			localeFile,
			JSON.stringify({ 'views.user.list.title': '用户列表' }),
			'utf8'
		);

		const document = {
			languageId: 'vue',
			uri: { fsPath: sourceFile },
			getText: () => text,
			positionAt: (offset) => ({ line: 0, character: offset })
		};
		const editor = {
			document,
			selections: [],
			setDecorations: (decorationType, options) => {
				appliedDecorations.push({ decorationType, options });
			}
		};

		const originalCreateTextEditorDecorationType =
			vscode.window.createTextEditorDecorationType;
		vscode.window.createTextEditorDecorationType = (options) => {
			const decorationType = {
				options,
				disposed: false,
				dispose: () => {
					decorationType.disposed = true;
				}
			};
			decorationTypes.push(decorationType);
			return decorationType;
		};

		try {
			assert.strictEqual(updateDecorations(editor), 1);
			assert.strictEqual(appliedDecorations.length, 1);

			const initialPreviewKeysSignature = getPreviewKeysSignature(editor);
			text += '\nconst untouched = true;';
			assert.strictEqual(
				getPreviewKeysSignature(editor),
				initialPreviewKeysSignature
			);

			text = '';
			assert.notStrictEqual(
				getPreviewKeysSignature(editor),
				initialPreviewKeysSignature
			);
			assert.strictEqual(updateDecorations(editor), 0);
			assert.strictEqual(decorationTypes[0].disposed, false);
		} finally {
			vscode.window.createTextEditorDecorationType =
				originalCreateTextEditorDecorationType;
		}

		return new Promise((resolve) => {
			setTimeout(() => {
				assert.strictEqual(decorationTypes[0].disposed, true);
				resolve();
			}, 0);
		});
	});

	test('Generated workspace config contains every contributed configuration key', () => {
		const contributedKeys = Object.keys(
			packageJson.contributes.configuration.properties
		).map((key) => key.replace('localeSail.', ''));
		assert.deepStrictEqual(
			Object.keys(defaultConfig).sort(),
			contributedKeys.sort()
		);
	});

	test('MCP mapLimit preserves result order within the concurrency limit', async () => {
		let active = 0;
		let peak = 0;
		const items = [1, 2, 3, 4, 5, 6, 7];
		const results = await mapLimit(items, 4, async (item) => {
			active += 1;
			peak = Math.max(peak, active);
			await new Promise((resolve) => setTimeout(resolve, 5));
			active -= 1;
			return item * 2;
		});
		assert.strictEqual(peak <= 4, true);
		assert.deepStrictEqual(results, items.map((item) => item * 2));
	});

	test('MCP resolveBatchTargets rejects invalid input', () => {
		assert.throws(
			() => resolveBatchTargets({}),
			/paths must be a non-empty array/
		);
		assert.throws(
			() => resolveBatchTargets({ paths: [] }),
			/paths must be a non-empty array/
		);
		assert.throws(
			() => resolveBatchTargets({ paths: [''] }),
			/paths items must be non-empty strings/
		);
		assert.deepStrictEqual(resolveBatchTargets({ paths: ['a', 'b'] }), [
			'a',
			'b'
		]);
	});

	test('MCP batch tools expose paths input and keep path compatibility', () => {
		['extract_chinese', 'write_locale', 'apply_i18n_keys'].forEach((name) => {
			const tool = TOOL_DEFINITIONS.find((item) => item.name === name);
			assert.ok(tool, `${name} should be defined`);
			assert.ok(tool.inputSchema.properties.path);
			assert.ok(tool.inputSchema.properties.paths);
			assert.deepStrictEqual(tool.inputSchema.anyOf, [
				{ required: ['path'] },
				{ required: ['paths'] }
			]);
		});
	});

	test('MCP extract_chinese batch call scans multiple paths and reports timing', async () => {
		const rootDir = fs.mkdtempSync(
			path.join(os.tmpdir(), 'localesail-mcp-batch-')
		);
		const firstCopy = '\u6279\u91cf\u63d0\u53d6\u4e00\u53f7';
		const secondCopy = '\u6279\u91cf\u63d0\u53d6\u4e8c\u53f7';
		const firstFile = path.join(rootDir, 'batch-first.ts');
		const secondFile = path.join(rootDir, 'batch-second.js');
		fs.writeFileSync(
			firstFile,
			`export const first = '${firstCopy}';\n`,
			'utf8'
		);
		fs.writeFileSync(
			secondFile,
			`export const second = '${secondCopy}';\n`,
			'utf8'
		);

		const toolSet = createToolSet({});
		const text = await toolSet.callTool('extract_chinese', {
			paths: [firstFile, secondFile, path.join(rootDir, 'missing.ts')]
		});
		const payload = JSON.parse(text);
		assert.strictEqual(payload.fileCount, 2);
		assert.strictEqual(payload.totalEntries, 2);
		assert.ok(payload.timing && typeof payload.timing.ms === 'number');
		assert.ok(
			payload.files.every((item) => typeof item.ms === 'number')
		);
		const entries = payload.files.reduce(
			(acc, item) => acc.concat(item.entries),
			[]
		);
		assert.ok(entries.indexOf(firstCopy) !== -1);
		assert.ok(entries.indexOf(secondCopy) !== -1);
		assert.ok(
			payload.errors.some((item) => item.error === 'path-not-found')
		);
	});
});
