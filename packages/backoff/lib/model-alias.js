// 内网模型 id → 评分源 slug 的显式映射表（策略层唯一来源）。
//
// 为什么必须显式：实测模糊匹配会把 `gpt-5.6-luna` 错配成 `openai/gpt-5`，
// 拿到另一个模型的评分，排序整体失真而不报错。所以这里只允许逐条登记，
// 运行期不做任何「看起来像」的字符串猜测。
//
// 评分源是 DSH 已装插件 `@sieuno/dsh-native-collab` 的快照
// （`~/.dsh/native-collab/model-ratings.json`），字段 `aa.intelligence` /
// `aa.engineering` / `aa.codingAgent`。本模块不抓评分，只登记 id 对应关系。

/** 评分快照所在位置（与宿主工具同源，禁止另写一套抓取）。 */
export const RATINGS_SNAPSHOT = ['native-collab', 'model-ratings.json']

/**
 * 内网模型 id → 评分源 slug。
 *
 * `basis` 说明这条对应关系为什么成立（写进审计与文档，便于人工复核）。
 * `slug: null` 表示评分源里没有对应条目，只能走同族保守估计。
 */
export const MODEL_ALIAS = Object.freeze({
  // 混元系列
  'hy4std': { slug: 'tencent/hy4', basis: '同名同系列，AA 条目存在' },
  'hy4.1-flash': { slug: 'tencent/hy4.1-flash', basis: '同名同系列，AA 条目无评分' },
  // DeepSeek
  'deepseek-v4.1-flash-ioa': { slug: 'deepseek/deepseek-v4.1-flash', basis: '同名同系列，AA 条目存在' },
  'deepseek-v4.1-flash-1017-aicc': { slug: 'deepseek/deepseek-v4.1-flash', basis: '自建/AICC 变体，能力取同版本条目' },
  'deepseek-v4-flash-ioa': { slug: 'deepseek/deepseek-v4-flash', basis: '同名同系列，AA 条目无评分' },
  'deepseek-v4-pro-ioa': { slug: 'deepseek/deepseek-v4-pro', basis: '同名同系列，AA 条目无评分' },
  // MiniMax
  'minimax-m4': { slug: 'minimax/minimax-m4', basis: '同名同系列，AA 条目存在' },
  'minimax-m4-highspeed': { slug: 'minimax/minimax-m4', basis: 'highspeed 为同模型高速档，能力同' },
  // GLM
  'glm-5.4': { slug: 'z-ai/glm-5.4', basis: '同名同系列，AA 条目存在' },
  'glm-5.3-ioa': { slug: 'z-ai/glm-5.3', basis: '同名同系列，AA 条目存在' },
  'glm-5.3-aicc': { slug: 'z-ai/glm-5.3', basis: '自建/AICC 变体，能力取同版本条目' },
  'glm-5.3-flash-ioa': { slug: 'z-ai/glm-5.3-flash', basis: '同名同系列，AA 条目存在' },
  'glm-5.3-flashx-ioa': { slug: 'z-ai/glm-5.3-flash', basis: 'FlashX 为 Flash 高配档，归一到同系列 Flash 条目' },
  // Kimi
  'kimi-k3.2-flash': { slug: 'moonshotai/kimi-k3.2-flash', basis: '同名同系列，AA 条目存在' },
  'kimi-k3.1-pro': { slug: 'moonshotai/kimi-k3.1-pro', basis: '同名同系列，AA 条目存在' },
  'kimi-k3.1-pro-highspeed': { slug: 'moonshotai/kimi-k3.1-pro', basis: 'highspeed 为同模型高速档，能力同' },
  'kimi-k3-ioa': { slug: 'moonshotai/kimi-k3', basis: '同名同系列，AA 条目无评分' },
  'kimi-k2.8-preview': { slug: null, basis: '评分源无该条目，只能同族保守估计' },
  // 小米
  'mimo-v2.6-pro': { slug: 'xiaomi/mimo-v2.6-pro', basis: '同名同系列，AA 条目存在' },
  // Google
  'gemini-3.5-flash': { slug: 'google/gemini-3.5-flash', basis: '同名同系列，AA 条目无评分' },
  // Anthropic
  'claude-haiku-5.5': { slug: 'anthropic/claude-haiku-5.5', basis: '同名同系列，AA 条目存在' },
  'claude-haiku-4.5': { slug: 'anthropic/claude-haiku-4.5', basis: '同名同系列，AA 条目无评分' },
  'claude-sonnet-5.6': { slug: 'anthropic/claude-sonnet-5.6', basis: '同名同系列，AA 条目存在' },
  'claude-sonnet-5.5': { slug: 'anthropic/claude-sonnet-5.5', basis: '同名同系列，AA 条目存在' },
  'claude-sonnet-5': { slug: 'anthropic/claude-sonnet-5', basis: '同名同系列，AA 条目无评分' },
  'claude-sonnet-5-1m': { slug: 'anthropic/claude-sonnet-5', basis: '1M 上下文变体，能力取同版本条目' },
  'claude-opus-5.6': { slug: 'anthropic/claude-opus-5.6', basis: '同名同系列，AA 条目存在' },
  'claude-opus-5.5': { slug: 'anthropic/claude-opus-5.5', basis: '同名同系列，AA 条目存在' },
  'claude-opus-5': { slug: 'anthropic/claude-opus-5', basis: '同名同系列，AA 条目无评分' },
  'claude-opus-4.8': { slug: 'anthropic/claude-opus-4.8', basis: '同名同系列，AA 条目无评分' },
  'claude-opus-4.8-1m': { slug: 'anthropic/claude-opus-4.8', basis: '1M 上下文变体，能力取同版本条目' },
  'claude-opus-4.7': { slug: 'anthropic/claude-opus-4.7', basis: '同名同系列，AA 条目无评分' },
  'claude-opus-4.7-1m': { slug: 'anthropic/claude-opus-4.7', basis: '1M 上下文变体，能力取同版本条目' },
  'claude-opus-4.6': { slug: 'anthropic/claude-opus-4.6', basis: '同名同系列，AA 条目无评分' },
  'claude-opus-4.6-1m': { slug: 'anthropic/claude-opus-4.6', basis: '1M 上下文变体，能力取同版本条目' },
  // OpenAI
  'gpt-6-luna': { slug: 'openai/gpt-6-luna', basis: '同名同系列，AA 条目存在' },
  'gpt-6.1-sol': { slug: 'openai/gpt-6.1-sol', basis: '同名同系列，AA 条目存在' },
  'gpt-6.2-sol': { slug: 'openai/gpt-6.2-sol', basis: '同名同系列，AA 条目存在' },
  'gpt-6-sol': { slug: 'openai/gpt-6-sol', basis: '同名同系列，AA 条目无评分' },
  'gpt-5.6-luna': { slug: 'openai/gpt-5.6-luna', basis: '同名同系列，AA 条目无评分' },
  'gpt-5.6-sol': { slug: 'openai/gpt-5.6-sol', basis: '同名同系列，AA 条目无评分' },
  'gpt-5.6-terra': { slug: 'openai/gpt-5.6-terra', basis: '同名同系列，AA 条目无评分' },
  // 顾问专用（不进自动池）
  'gpt-6.3-astra': { slug: 'openai/gpt-6.3-astra', basis: '顾问专用条目' },
  'gpt-6.2-astra': { slug: 'openai/gpt-6.2-astra', basis: '顾问专用条目' },
  'gpt-6-astra': { slug: 'openai/gpt-6-astra', basis: '顾问专用条目' },
})

/**
 * 缺 AA 分模型的同族保守估计表。
 *
 * 取同系列已知分的**保守值**（禁止取乐观值）：优先同系列下四分位，
 * 同系列只有一条时取该条并把偏乐观的分量下调一档。
 * 估计出来的分一律带 `estimated: true`，可靠性因子按 §2.4 打 0.85 折。
 */
export const SCORE_ESTIMATES = Object.freeze({
  'hy4.1-flash': { intelligence: 32, engineering: 35, family: 'tencent/hy4', basis: '同系列 hy4 为 {32,38}，engineering 保守下调一档' },
  'gpt-5.6-luna': { intelligence: 24, engineering: 29, codingAgent: 26, family: 'openai luna 线', basis: '同系列 gpt-6-luna {24,29,26}，同档位取同值' },
  'gpt-5.6-terra': { intelligence: 52, engineering: 55, codingAgent: 52, family: 'openai sol 线', basis: '同系列 gpt-6.2-sol {54,57,50} 下调一档' },
  'gpt-5.6-sol': { intelligence: 52, engineering: 55, codingAgent: 52, family: 'openai sol 线', basis: '同系列 gpt-6.2-sol {54,57,50} 下调一档' },
  'gpt-6-sol': { intelligence: 52, engineering: 54, codingAgent: 52, family: 'openai sol 线', basis: '同系列 gpt-6.2-sol {54,57,50} 下调一档' },
  'gemini-3.5-flash': { intelligence: 44, engineering: 48, codingAgent: 45, family: 'google gemini-4 线', basis: '同系列 gemini-4-hydrogen {51,56,52} 下调一档' },
  'deepseek-v4-pro-ioa': { intelligence: 28, engineering: 32, family: 'deepseek/deepseek-v4 线', basis: '同系列工程分 {28,35,42} 取下四分位附近' },
  'deepseek-v4-flash-ioa': { intelligence: 25, engineering: 28, family: 'deepseek/deepseek-v4 线', basis: '同系列 Flash 线条目 {25,28}' },
  'claude-sonnet-5': { intelligence: 56, engineering: 60, codingAgent: 55, family: 'anthropic sonnet 线', basis: '同系列 5.5 {52,55,56} 与 5.6 {59,64,57} 之间取保守值' },
  'claude-sonnet-5-1m': { intelligence: 56, engineering: 60, codingAgent: 55, family: 'anthropic sonnet 线', basis: '同 claude-sonnet-5' },
  'claude-haiku-4.5': { intelligence: 32, engineering: 36, codingAgent: 30, family: 'anthropic haiku 线', basis: '同系列 claude-haiku-5.5 {34,39,30} 下调一档' },
  'claude-opus-5': { intelligence: 62, engineering: 66, codingAgent: 58, family: 'anthropic opus 线', basis: '同系列 5.5 {55,61,58} 与 5.6 {65,70,60} 之间取保守值' },
  'claude-opus-4.8': { intelligence: 60, engineering: 64, codingAgent: 56, family: 'anthropic opus 线', basis: '同系列 opus-5.5 {55,61,58} 上调但低于 opus-5.6' },
  'claude-opus-4.8-1m': { intelligence: 60, engineering: 64, codingAgent: 56, family: 'anthropic opus 线', basis: '同 claude-opus-4.8' },
  'claude-opus-4.7': { intelligence: 58, engineering: 62, codingAgent: 55, family: 'anthropic opus 线', basis: '同系列 opus-4.8 保守下调' },
  'claude-opus-4.7-1m': { intelligence: 58, engineering: 62, codingAgent: 55, family: 'anthropic opus 线', basis: '同 claude-opus-4.7' },
  'claude-opus-4.6': { intelligence: 56, engineering: 60, codingAgent: 53, family: 'anthropic opus 线', basis: '同系列 opus-4.7 保守下调' },
  'claude-opus-4.6-1m': { intelligence: 56, engineering: 60, codingAgent: 53, family: 'anthropic opus 线', basis: '同 claude-opus-4.6' },
  'kimi-k3-ioa': { intelligence: 43, engineering: 47, codingAgent: 49, family: 'moonshotai kimi-k3 线', basis: '同系列 kimi-k3.1-pro {43,47,49}' },
  'kimi-k2.8-preview': { intelligence: 41, engineering: 45, codingAgent: 45, family: 'moonshotai kimi 线', basis: '同系列 kimi-k3.2-flash {44,47} 保守下调' },
})

/**
 * 硬排除：这些模型不进任何池。
 *
 * `reason` 写进审计，便于事后解释「为什么这个模型没上链」。
 */
export const EXCLUDED_MODELS = Object.freeze({
  echo: 'user-forbidden',            // 用户明令不用
  auto: 'route-class',              // 自动路由类，不是固定模型
  'codewise-rewrite': 'route-class', // 代码工具类
  'codewise-jump': 'route-class',
  'wb-lite': 'route-class',
  'completion-gf': 'route-class',
  'hunyuan-image-alpha': 'media-model', // 图像生成模型
})

/** 顾问专用模型：可以算分，但绝不进自动切换池。 */
export const ADVISOR_MODELS = Object.freeze(['gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6-astra'])

/** 图像/音频类模型的 id 特征（目录里出现就排除，不进自动池）。 */
const MEDIA_ID = /(image|audio|tts|whisper|speech|music|video|voice)/i

/**
 * 判定一个目录条目是否属于图像/音频类模型。
 *
 * @param {{id?: string, name?: string, tags?: string[]}} entry - 目录条目。
 * @returns {boolean} 是否是媒体模型。
 */
export function isMediaModel(entry) {
  const tags = Array.isArray(entry?.tags) ? entry.tags : []
  if (tags.some(tag => /text-to-image|text-to-audio|image|audio|video/i.test(String(tag)))) return true
  return MEDIA_ID.test(String(entry?.id ?? '')) || MEDIA_ID.test(String(entry?.name ?? ''))
}

/**
 * 取一个模型的显式别名登记。
 *
 * @param {string} id - 内网模型 id。
 * @returns {{slug: string|null, basis: string}|undefined} 登记条目。
 */
export function aliasOf(id) {
  return MODEL_ALIAS[id]
}

/**
 * 取一个模型的同族保守估计。
 *
 * @param {string} id - 内网模型 id。
 * @returns {object|undefined} 估计的评分分量。
 */
export function estimateOf(id) {
  return SCORE_ESTIMATES[id]
}

/**
 * 判定一个模型是否硬排除。
 *
 * @param {{id?: string, name?: string, tags?: string[], disabled?: boolean}} entry - 目录条目。
 * @returns {string|null} 排除原因；不排除时为 null。
 */
export function exclusionOf(entry) {
  const id = String(entry?.id ?? '')
  if (Object.hasOwn(EXCLUDED_MODELS, id)) return EXCLUDED_MODELS[id]
  if (entry?.disabled === true) return 'disabled'
  if (isMediaModel(entry)) return 'media-model'
  return null
}

/**
 * 判定一个模型是否属于顾问专用池。
 *
 * @param {string} id - 内网模型 id。
 * @returns {boolean} 是否顾问专用。
 */
export function isAdvisorOnly(id) {
  return ADVISOR_MODELS.includes(id)
}
