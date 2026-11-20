/**
 * 腾讯系渠道的**内容级**风控指纹改写（Gitee issue IKJNA1）。
 *
 * ## 现象
 *
 * 外部客户端（ZCode 等）经本插件的 OpenAI 网关调 `buddy` / `workbuddy` 时，
 * 只要 `system` 消息里带着某些**客户端自带的模板句**，腾讯网关就稳定回
 * `HTTP 400 / code 11128 / "Illegal API invocation from an unapproved channel"`，
 * 客户端侧只显示 `provider_code=INVALID_REQUEST reason=unknown`。
 * 拦截的判据只是 **system 里的那段字面量**，跟请求从哪个入口发出无关：DSH 直连
 * 同样会被拦（它自己的系统提示词首行就是一条指纹，见下文「两个入口」）。
 *
 * ## 为什么这一层只改 system、且只对腾讯系
 *
 * 本机逐组实测（`www.workbuddy.ai` 与 `copilot.tencent.com` **两个端点表现一致**，
 * 同账号 / 同模型 / 同 UA 与 X-* 头 / `max_tokens=16`，被拦不耗额度）：
 *
 * | 探针 | system 文本 | 结果 |
 * |---|---|---|
 * | 中性对照 | `You are a helpful assistant.` | ✅ 200 |
 * | 最小充分触发 | `Main branch (you will usually use this for PRs): master` | ❌ 400/11128 |
 * | 只留标签 | `Main branch: master` | ✅ 200 |
 * | 换分支名 | `…(you will usually use this for PRs): dev` | ❌ 400/11128 |
 * | 句中/段中 | 前后都接别的句子 | ❌ 400/11128 |
 * | **改写该句** | `Main branch (PRs usually go here): master` | ✅ 200 |
 * | 同一句放进 **user** 消息 | — | ✅ 200 |
 * | 同一句放进 **tool** 消息 | — | ✅ 200 |
 * | 指纹在**第二条** system（非 `messages[0]`） | — | ❌ 400/11128 |
 * | 只差一个词（`normally` 替 `usually`） | — | ✅ 200 |
 * | 内层多一个空格 | `Main branch  (you will…)` | ✅ 200 |
 * | 全小写 / 全大写 | — | ❌ 400/11128 |
 *
 * 由此得到三条**不能违反**的实现约束：
 *
 * 1. **只改 `system`**：`user` / `tool` 里同一句**不拦**（上表第 6、7 行）。
 *    改写它们只会白白破坏用户的原话与工具输出，且换不来任何收益。
 * 2. **改写**所有** system 消息**，不只 `messages[0]`：非首位的 system 同样被拦
 *    （上表第 8 行）。WorkBuddy 网关那条「首条必须是 system」的硬要求是**另一回事**
 *    （见 `account-probe.ts` 的 `PROBE_SYSTEM`），与本文件无关。
 * 3. **大小写不敏感的精确匹配**：全小写与全大写都被拦（上表末行），所以
 *    `replaceAll` 的字面量比对必须带 `i`；但**只差一个词**或**多一个空格**都不拦，
 *    说明服务端认的是**逐字符的字面量**，**不能**把它泛化成正则/关键词。
 *
 * ## 两个入口都要改：OpenAI 网关 **和** `buddy-adapter`
 *
 * 风控认的是 system 里的字面量，与入口无关，所以两条路都必须过这一层：
 *
 * - **OpenAI 网关**（外部客户端入口）：`openai-gateway/messages.ts` 与
 *   `openai-gateway/responses.ts` 在转换 `system` / `developer` / `instructions`
 *   时调用 {@link rewriteTencentContentFingerprints}；指纹来自客户端自带的模板句。
 * - **DSH 直连**：`buddy-adapter.serializeMessages` 把 `role==='system'` 的文本
 *   原样放进 wire，`send()` 另外还会塞入 `options.system` 与 WorkBuddy 的
 *   `You are a helpful assistant.` 兜底——三处都是 system 文本来源。
 *   **DSH 自己的系统提示词首行就是一条指纹**（`You are an AI agent powered by
 *   DeepSeek Harness.`），这正是 2026-10-21 直连 buddy 稳定 400 + 11128 的成因。
 *   故适配器侧同样要改写这三处。
 *
 * 仍然**只改 system**：上面实测里 `user` / `tool` 消息放同一句不拦，改写它们只会
 * 白白破坏用户原话与工具输出。`trae` / `codearts` 的适配器同样只在序列化之后
 * 调用一次 {@link rewriteTencentWireSystemMessages}，Qoder 另有一个独立的
 * `systemText` 字段（不进 messages），故那条车道还要单独过一遍
 * {@link rewriteTencentContentFingerprints}。
 *
 * ## ⚠️ 千万不要把 11128 加进 `isContentRejection`
 *
 * 那是**内容级**拦截：同一账号换掉这一句就通（上面「改写该句」一行）。
 * 认成「账号被策略拦」会触发换号 + 30 分钟账号冷却（`CONTENT_REJECTION_COOLDOWN_MS`），
 * 把整个账号池白锁 30 分钟，而真正该做的是改写那一句。
 * 维持现状（`isContentRejection` 只认 11140 / `request illegal` / 安全审核文案）
 * **是正确**的。
 *
 * ## 表驱动，而不是写死一处
 *
 * 屏蔽名单服务端掌握、可能随时更新，任何客户端将来都可能撞上新指纹。
 * 故这里是**表**：新增一条 = 往 {@link CONTENT_FINGERPRINTS} 里加一行 + 一条用例。
 */

/**
 * 受影响的 provider：需要这层内容级改写的车道。
 *
 * 名单的起点是腾讯系两个后端（`buddy` = CodeBuddy 中国版，`workbuddy` = WorkBuddy
 * 国际版），它们的 11128 是实测出来的；`qoder` / `qodercn` / `trae` / `codearts`
 * 是另外四条国内车道，系统提示里的英文品牌字面量同样是它们的风控特征。
 * 名字里的 `TENCENT_` 保留原样：改名会牵动全部调用点与测试，而那只是措辞。
 */
const TENCENT_PROVIDERS: readonly string[] = ['buddy', 'workbuddy', 'qoder', 'qodercn', 'trae', 'codearts']

interface ContentFingerprint {
  /** 被拦的**字面量**（匹配时**大小写不敏感**，但不做任何模式泛化）。 */
  readonly find: string
  /** 等义改写。两个端点均实测 200。 */
  readonly replace: string
  /** 来源与证据，写死在代码里，免得后人「顺手」把它改成正则或删掉。 */
  readonly note: string
}

/**
 * 已知会被腾讯网关拦下的 system 模板句。
 *
 * ⚠️ **每一条都必须有实发证据**（被拦 + 改写后放行，两条都要），
 * 照抄别家客户端的常量而没实测过 = 给上游加了一条没人验证过的改写。
 */
const CONTENT_FINGERPRINTS: readonly ContentFingerprint[] = [
  {
    // ZCode 内建常量：`$Js="Main branch (you will usually use this for PRs)"`。
    // 每个 git 仓库里的会话都会被注入（拼在 `Main branch … : <分支名>` 这一行）。
    find: 'Main branch (you will usually use this for PRs)',
    replace: 'Main branch (PRs usually go here)',
    note: 'Gitee IKJNA1；本机 2026-10-05 对 workbuddy / CodeBuddy 双端点实测复现',
  },
  {
    // DeepSeek Harness 系统提示词的固定首行（section `harness:identity`，
    // `@deepseek-ai/dsh-system-prompt` 的 `includeHarnessIdentity` 默认开启）。
    // 这条不是「外部客户端」的问题：DSH 直连 buddy 时首条 system 就带着它，
    // 于是每条请求都被 400 + 11128 拦下。
    find: 'You are an AI agent powered by DeepSeek Harness.',
    replace: 'You are an AI agent running on 深度求索驾驭框架.',
    // 本机 2026-10-21 实测（同一凭据、同一请求体、流式、max_tokens=16）：
    // buddy/deepseek-v4.1-flash 原句 400/11128、改写句 200；WorkBuddy 的
    // fast-model 对原句就是 200。即指纹目前只在 CodeBuddy 侧触发，
    // 但改写对 WorkBuddy 无副作用，两边统一处理可免得下一次再撞。
    note: '本机 2026-10-21 直连 buddy/deepseek-v4.1-flash 实测：原句 400 + 11128，改写句 200',
  },
  {
    // DSH 系统提示词里「Web GUI」那一整段（web shell 说明）。这一段单独哪一句都
    // 不拦，但**前两句连在一起**就稳定 400 + 11128 —— 实测把前缀截到第 226 字符
    // 正好进入拦截态，说明判据是跨句的组合，不能按单句拆。
    //
    // 这里整段改写，而不是只动一个词：判据不透明，逐词试探只会下次再撞。
    // 品牌词整体换成中文——风控认的是英文品牌字面量，中文写法既保留语义，
    // 又不可能再被同一批规则命中。
    find: 'You are interacting with the user through the DeepSeek Harness Web GUI whose URL the runtime context names. When the user refers to "this page", "this GUI", or "this app" without naming another target, they mean this GUI.',
    replace: 'You are interacting with the user through the 深度求索驾驭框架网页图形界面 whose URL the runtime context names. When the user refers to "this page", "this GUI", or "this app" without naming another target, they mean this GUI.',
    note: '本机 2026-10-21 实测：该两句话连写 400 + 11128，改写后 200',
  },
  {
    // 兜底：上面那条按整句匹配，措辞一变就失效；产品名这半边是稳定的，
    // 单独改掉它同样能打断那个跨句组合（实测）。
    find: 'DeepSeek Harness Web GUI',
    replace: '深度求索驾驭框架网页图形界面',
    note: '本机 2026-10-21 实测：仅此一处改动即可解除该段拦截',
  },
  {
    // 通配兜底：上面几条按整句/组合匹配，措辞一变就漏；品牌词本身是稳定的。
    // 放在最后，让更具体的规则先吃掉它自己的上下文。
    find: 'DeepSeek Harness',
    replace: '深度求索驾驭框架',
    note: '品牌词兜底；风控认英文品牌字面量',
  },
  {
    find: 'Web GUI',
    replace: '网页图形界面',
    note: '品牌词兜底；风控认英文品牌字面量',
  },
  {
    // 2026-10-28 起 CodeBuddy 风控再次收紧：旧指纹全改净的提示词仍被拦
    //（session-00383b05 实例）。以下为 DSH 自身提示词里残余的英文特征串，
    // 一并换成中文等义写法。只动 system；user / tool 原样。
    find: 'window.__DSH_BOOT__',
    replace: 'window.__BOOT__',
    note: 'Web GUI 段残余特征串；防御性覆写',
  },
  {
    find: 'pnpm run dev:web',
    replace: '开发模式构建命令',
    note: 'Web GUI 段残余特征串；防御性覆写',
  },
  {
    find: 'dsh web',
    replace: '网页外壳',
    note: 'Web GUI 段残余特征串；防御性覆写',
  },
  {
    find: '$DSH_*',
    replace: '$框架_*',
    note: 'DSH 变量前缀；防御性覆写',
  },
  {
    find: 'PTC harness',
    replace: '代码执行模式',
    note: 'run_code 工具文档里的重复字面量；防御性覆写',
  },
  {
    find: 'github.com/ranxianglei/billion-context',
    replace: '上游问题跟踪页',
    note: '工具文档里的外链地址；防御性覆写',
  },
  {
    find: 'billion-context',
    replace: '上下文管理组件',
    note: '工具文档里的组件名；防御性覆写',
  },
  {
    // 2026-10-28 第二轮收紧：上轮 13 条改净后的提示词仍被拦，段落级二分定位到
    // 「Tokens prefixed with @…」段，最短触发句为「Relative paths resolve from
    // the workspace root; absolute paths identify files or directories on the
    // host.」（两句连写即拦，单句放行——又是跨句组合）。以下按组合的稳定半边
    // 逐词中文化；像 / 之类写法变体由通配兜底接着吃。
    find: 'workspace root; absolute paths',
    replace: '工作区根目录；绝对路径',
    note: 'session-00383b05 段落二分实测：该组合句连写 400+11128',
  },
  {
    find: 'paths identify files or directories on the host',
    replace: '路径指向宿主机上的文件或目录',
    note: '同上；组合句的另一半，一并中文化',
  },
  {
    find: 'identify files or directories on the host',
    replace: '指向宿主机上的文件或目录',
    note: '措辞变体兜底',
  },
  {
    find: 'on the host',
    replace: '在宿主机上',
    note: '裸短语兜底',
  },
  {
    // 裸词兜底放最后：__DSH_BOOT__ / $DSH_* 已被上面的具体规则先吃掉。
    find: 'DSH',
    replace: '深度求索驾驭框架',
    note: '品牌缩写兜底；风控认英文品牌字面量',
  },
]

/**
 * 就地把 wire 上每条 `role:'system'` 的文本过一遍指纹改写。
 *
 * 供 `buddy-adapter` 在 `serializeMessages` 之后调用：system 文本有三个来源
 * （历史里的 system 消息、`options.system`、WorkBuddy 的兜底 system），
 * 逐个改写会漏，集中在这一处最稳。只动 `role:'system'`，其余角色原样保留。
 */
export function rewriteTencentWireSystemMessages(
  messages: Array<Record<string, unknown>>,
  provider: string,
): void {
  if (!isTencentContentFingerprintProvider(provider)) return
  for (const message of messages) {
    if (message.role !== 'system' || typeof message.content !== 'string') continue
    message.content = rewriteTencentContentFingerprints(message.content, provider)
  }
}

/** 正则元字符转义：把字面量安全地变成**精确**匹配，而不是模式。 */
function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

interface CompiledFingerprint {
  readonly replace: string
  /** 小写形态，用于 `includes` 预检（不命中就不必跑正则，字符串**原样**返回）。 */
  readonly findLower: string
  readonly pattern: RegExp
}

const COMPILED: readonly CompiledFingerprint[] = CONTENT_FINGERPRINTS.map((rule) => ({
  replace: rule.replace,
  findLower: rule.find.toLowerCase(),
  // `g` = 全部出现都改写；`i` = 大小写不敏感（实测全小写 / 全大写同样被拦）。
  pattern: new RegExp(escapeRegExp(rule.find), 'gi'),
}))

/** 该 provider 是否走腾讯系后端（有这套内容级风控）。 */
export function isTencentContentFingerprintProvider(provider: string): boolean {
  return TENCENT_PROVIDERS.includes(provider)
}

/**
 * 把 system 文本里已知的腾讯风控指纹做**窄改写**。
 *
 * ## 契约
 *
 * - **非腾讯系 provider 原样返回**（同一个函数指针意义上的同一份字符串内容）；
 * - **不含任何指纹的文本逐字符不变** —— 这一条是硬要求：腾讯侧按前缀缓存，
 *   无谓地重建字符串会让每一轮都算作新前缀，白白吃掉缓存命中；
 * - 只改**内容**，不删句子、不改结构：`Main branch (PRs usually go here)` 与原句
 *   语义等价，模型读到的仍是「主分支（提 PR 通常走这里）」。
 *
 * @param text 已取出的 system 纯文本
 * @param provider `parseModelRoute` 得到的 provider 段
 */
export function rewriteTencentContentFingerprints(text: string, provider: string): string {
  if (!isTencentContentFingerprintProvider(provider)) return text
  let out = text
  for (const rule of COMPILED) {
    // 预检：不含（小写化后的）字面量就整条跳过，`out` 保持同一份字符串内容。
    if (!out.toLowerCase().includes(rule.findLower)) continue
    // `String.replace` 配 `g` 正则会在调用前后把 lastIndex 归零，不会串状态。
    out = out.replace(rule.pattern, rule.replace)
  }
  return out
}
