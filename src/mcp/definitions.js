const BATCH_INPUT_SCHEMA = {
  path: {
    type: 'string',
    description: '单个文件或目录的绝对路径（与 paths 二选一）',
  },
  paths: {
    type: 'array',
    items: { type: 'string' },
    description: '多个文件/目录的绝对路径，一次调用批量处理（推荐，避免多轮调用）',
  },
};

const TOOL_DEFINITIONS = [
  {
    name: 'extract_chinese',
    description:
      '扫描指定文件或目录中的中文文案，返回待处理的中文清单（只读，不修改任何文件）。可用 path 传单路径，或用 paths 一次传多个文件/目录（内部限流并发扫描）。注意：i18n key 在写入语言包（write_locale）时才生成，本工具的返回不包含 key。目录会递归扫描 .vue/.js/.ts/.jsx/.tsx 文件，自动忽略 node_modules、dist 等目录。返回含 timing（本次调用耗时 ms），批量时每个文件附带 ms。',
    inputSchema: {
      type: 'object',
      properties: BATCH_INPUT_SCHEMA,
      anyOf: [{ required: ['path'] }, { required: ['paths'] }],
    },
  },
  {
    name: 'apply_i18n_keys',
    description:
      '把指定文件中已存在于语言包（locale JSON）的中文文案替换为 i18n key 调用，并通过编辑器 API 格式化保存。可用 path 传单文件，或用 paths 一次传多个文件（内部限流并发，返回 results 数组）。翻译函数跟随文件内已有声明与调用（useI18n 解构、useLocale 等局部翻译函数、$t/this.$t），无现成写法时按 Vue 2/Vue 3 场景选择 $t 或 t。需先通过 LocaleSail 的提取流程把文案写入语言包，否则不会有替换发生。返回含 timing 与每个文件的 ms。',
    inputSchema: {
      type: 'object',
      properties: BATCH_INPUT_SCHEMA,
      anyOf: [{ required: ['path'] }, { required: ['paths'] }],
    },
  },
  {
    name: 'write_locale',
    description:
      '扫描指定源码文件中的中文文案，生成 i18n key 并合并写入项目语言包（locale JSON）；已存在相同文案的词条会智能合并。可用 path 传单文件，或用 paths 一次传多个文件（批量按顺序写入暂存，保证一致，返回 results 数组）。返回的 newEntries（key→中文文案映射）为本次实际写入的条目，是后续替换与翻译流程的 key 来源。dryRun=true 时只返回将新增/更新的条目，不修改任何文件。返回含 timing 与每个文件的 ms。',
    inputSchema: {
      type: 'object',
      properties: Object.assign({}, BATCH_INPUT_SCHEMA, { dryRun: { type: 'boolean', description: '仅预览写入计划，默认 false' } }),
      anyOf: [{ required: ['path'] }, { required: ['paths'] }],
    },
  },
  {
    name: 'split_locale_modules',
    description:
      '把语言包 JSON 按目录结构拆分为 JS/TS 模块文件（移动语义：成功后清空源 JSON）；需要项目开启 useCompactPathMode。dryRun=true 时只返回拆分计划，不清空、不写入任何文件。返回含 timing。',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description:
            '语言包源 JSON 的绝对路径（通常为 locales 目录下的 zh-cn.json）',
        },
        dryRun: {
          type: 'boolean',
          description: '仅预览拆分计划，默认 false',
        },
      },
      required: ['path'],
    },
  },
];

module.exports = { TOOL_DEFINITIONS };
