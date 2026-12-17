# Codex 适配器验证

[清单](../plugin.json) 声明[钩子文件](../hooks/hooks.json)。[脚本](../src/adapters/codex.cjs) 通过标准输入接收 JSON，经适配后调用灵忆核心。事件和安装路径按 [Codex Hooks](https://developers.openai.com/codex/hooks/) 和 [OpenAI 插件打包说明](https://developers.openai.com/plugins/build/plugins) 处理。

## 本机隔离验证

在装有 Node.js 26 和 Codex CLI 的环境里运行[隔离检查](../examples/codex-check.cjs)。以下 PowerShell 命令适用于 npm 默认全局安装路径。也可传入原生 Codex 可执行文件的绝对路径。

```powershell
node examples/codex-check.cjs "$env:APPDATA\npm\node_modules\@openai\codex\bin\codex.js"
node examples/codex-check.cjs "$env:APPDATA\npm\node_modules\@openai\codex\bin\codex.js" --lite
```

脚本使用[打包脚本](../scripts/package.cjs)生成临时市场和独立的 `CODEX_HOME`。CLI 安装后查询 `hooks/list` 和 `mcpServerStatus/list`。轻量版有四个钩子，未注册模型工具。工具版有五个钩子，检查在临时空白线程里调用 `recall` 和 `propose`，另在开启主动印象后测试 `reflect`，把实际响应交给单独启动的安装副本模拟 PostToolUse。两版均检查钩子未授权，验证跨窗口召回。退出时清理临时目录。没有运行模型或写入信任记录。

在 Windows 上用 Codex CLI 0.177.3 验证通过。v0.5.2 的工具版隔离检查还在两个独立线程分别模拟只夸赞、复述所选暗号，再用新线程查询是否写入。临时目录下 CLI 可能提示无法创建辅助命令别名，本检查不依赖这些别名。桌面自动调度、实际提示注入和不同线路切换仍需单独验收。

v0.6.0 的隔离检查增加了[共同趣事](offline.md#从闲聊中记下共同趣事)。轻量版和工具版均检查同句留念，只有工具版会在用户下一轮确认时提示模型补全短句。检查脚本通过真实 MCP 工具取得响应，模拟钩子事件并在新会话核对标题和来历，未请求真实模型。

## 运行边界

在仓库运行 `node scripts/package.cjs` 会输出新的本地市场目录，其中 lite 和 tools 是两个独立选项。只选一版安装。构建不会改动当前用户的插件配置。工具版还包含 [MCP 清单](../profiles/tools/mcp.json)，Codex 连接它时会启动一个 stdio 子进程，关闭连接后进程退出。设置 tools 为 false 只能停用钩子侧的模型工具访问。要彻底避免加载子进程，请使用轻量版。

入口只读取宿主传入的 `PLUGIN_DATA` 目录中的 `settings.json`。缺少文件、未明确启用或身份无效时返回空对象。下面是用于隔离测试的虚构配置。

```json
{
  "enabled": true,
  "identity": "fiction",
  "tools": true,
  "time": true,
  "timeZone": "Asia/Shanghai",
  "initiative": false,
  "shortTermBuffer": { "enabled": true, "ttlHours": 72, "injectRecent": true, "saveReply": true }
}
```

| 事件 | 处理 |
| --- | --- |
| UserPromptSubmit | 组合本轮时间和标为历史资料的相关记忆，放入 additionalContext。跳过敏感或要求拒记的输入。 |
| PostToolUse | 仅工具版，匹配 recall、propose 和 reflect。日常包不提供短笺工具。验证本轮请求并返回补充资料或候选状态。 |
| Stop | 仅在 stop_hook_active 明确为 false 且存在非空回答时结束并提交。工具版可从短回复中提取下一轮可确认的提议。 |
| Interrupt | 取消匹配的会话和轮次。 |
| SessionEnd | 清除该会话尚未完成的轮次。 |

身份、库路径、时区由本机配置决定。子代理跳过，缺少轮次号时不绑定候选。输入「回想一下：贝壳」可在提交阶段触发[按线索查找和一层关联](offline.md#共同回忆)。轻量版配置请省略 tools。时间和召回内容会随当前请求发到所选模型线路。

## 模型工具

工具版默认提供 `recall` 和 `propose`。`recall` 接受 `clue`（默认，查询词 2 至 32 字符）、`catalog`（仅目录）和 `timeline`（时间线），可按分类筛选，后两者可传 `offset` 翻页。`propose` 只接受 1 至 64 个字符的候选短值。问候轮次只允许检索。每轮至多三次检索、一次补全尝试。收到回执不表示已写入。

MCP 入口只返回固定回执，不读数据库。信任边界是宿主发来的 [PostToolUse 事件](https://developers.openai.com/codex/hooks/#posttooluse)。适配器检查工具名、参数、成功回执和调用号，使用宿主提供的会话、轮次和目录调用核心。固定回执只用于识别响应格式，不能单独授权操作。真正的结果放在 additionalContext 内，模型工具只提交[自然确认](offline.md#自然确认)的候选，无权结束会话。若缺少相应钩子或回传，模型无法借助工具读取或写入。宿主和当前模型线路可能保留工具参数、返回资料与会话历史。

## 近期经历与旧记录

### 可选的同窗压缩实验

常规构建保持原有钩子数。用 `node scripts/package.cjs --with-compact` 生成独立的 `dist/*-compact-*` 目录，工具版六个、轻量版五个钩子。只有另在测试配置的 `shortTermBuffer` 内设置 `enabled: true`、`injectRecent: true`、`recoverAfterCompact: true` 才能记录压缩信号。助手短回复还需 `saveReply: true`。

本窗有已完成闲聊时，压缩后 30 分钟内第一次非工作输入可用问候、已确认的称呼或明确续问接上。过长的助手回复会先被省略，用户原句和禁分享标记一起保留或一起舍弃。纯工作窗口压缩后仍可首次跨窗接续。详见[实验记录](compact-recovery-plan.md)。

用 `node examples/codex-check.cjs $cli --with-compact` 和追加 `--lite` 的命令检查未授信的安装副本。该检查由脚本传入事件。要测宿主调度，按下文「真实宿主与脚本模型」新建一套独立配置，仅在准备命令末加 `--with-compact`，审阅六个钩子后运行原检查命令。该模式只验证手动压缩、工作轮与接续，不执行常规五钩子套件。不把实验包覆盖到日常目录。

### 近期窗口

`shortTermBuffer.enabled` 控制采集和近期检索。`ttlHours` 未指定时默认 24 小时。`injectRecent` 和 `saveReply` 都需单独开启。正常结束后，Codex 可保留经过整段筛选的简短助手回复，上限为 240 个 UTF-16 代码单元。新窗口首次适合的闲聊或问候可获得近期背景，受限条目附有禁分享标记。

关闭 `saveReply` 后，近期背景与线索检索不再返回历史助手回复。仍可凭回复中的词发起遗忘，单条核对与多条消歧都只展示用户侧片段。暂停或关闭缓冲时不提供近期记录供对话核对。`maxContextTokens` 不足以容纳完整核对提示时，插件取消本次核对，需重新核对才能确认删除。单轮遗忘仅按实际被删轮次 ID 清理派生旧事件，不会因正文相同误删其他独立经历。

旧 `daily` 和 `scenes` 只用于读取旧记录，不再单独采集。日常包不再自动记录互回表情。切换版本请使用完整的新程序目录，避免留下 `dialogue.cjs` 等可选模块。

## 主动印象

在隔离测试身份的 settings.json 中，只有 `tools` 和 `initiative` 同为 true 时才启用。默认关闭。关闭 `initiative` 时，默认 MCP 进程隐藏并拒绝 `reflect`。开启后当前模型可自行选择是否提交一条提议。见[设计和限制](architecture.md#主动印象)。

`reflect` 常规模式下，clause 是用户本轮原话中 6 至 40 个字符的一个分句，去掉句末标点。cue 是其中连续的 2 至 10 个汉字。note 是助手自己的第一人称短评，最多 32 个汉字，不加标点。宿主和所选模型线路可能保留工具调用参数，包括用于校验的分句。没有独立模型请求。单次工具调用可能增加当前会话用量。

当钩子明确提示可修订时，沿用原 cue，另外提供 basis。这个字段是从本轮同一个分句中提取的 2 至 8 个连续汉字，也须出现在新短评中。首次留印象时省略该字段。见[印象如何变化](architecture.md#印象如何变化)。

隔离安装检查中，脚本指定了虚构的旧桥和白鹭片段，验证默认关闭、明确开启、提议接收、正常结束、修订及新窗口召回。真实盲测时让用户自然闲聊，不在问题中指定工具、线索或结论。同时观察无提议的轮次和后续纠正，不以记下的条数多少评价模型。

## 记忆沉淀

在工具版的独立测试身份中，可将 settings.json 设为以下内容。缺省时仍使用原来的保留期限。启用后只有当前身份中新积累的依据可以用于[沉淀](architecture.md#记忆沉淀)，不增加工具、后台任务或独立模型调用。

```json
{
  "enabled": true,
  "identity": "fiction",
  "tools": true,
  "initiative": true,
  "consolidation": true
}
```

有累计依据时，7 天后再次讲起同一线索也可能唤起短评。达到沉淀条件的印象没有自动到期日。把 consolidation 改为 false 可暂停这些长期印象的召回和修订，临时印象仍由 initiative 控制。彻底清除请用[本机管理](management.md#查看主动印象)。请避免与旧版共用同一数据库，旧版仍按 30 天清理印象。

从仓库根目录运行 `node examples/consolidation.cjs` 可以用虚构故事和虚拟时间走完沉淀、半年后召回与删除。安装检查只验证开关传递、修订提示及短时间内没有沉淀。两者都不验证模型自主取舍。

## 记忆联想

在上述隔离工具版配置里再加入 `"association": true`。需同时开启 tools、initiative、consolidation。默认关闭。关掉 association 仍可用原线索直接回想。联想不会启动新的服务或模型请求。

只说「今天的风好舒服呀」，如果唯一命中一段含晚风的沉淀印象，钩子会把这条联想留在本机。正常回答后，在同一个窗口和目录紧接着问「刚才想到什么啦？」，可得到一次可选参考。若两条依据在同一轮一起出现，或用户直接问「口琴让你想起什么？」，钩子可以当轮带出这条短评。此时短评会进入所选模型线路。直接召回、时间提示和独立的新印象提议各自按原规则判断。

隔离安装检查用安装副本的核心和虚拟时间在临时库建立天台印象，再用安装副本的钩子模拟三轮对话。关闭时间提示后，单说风和重复追问的钩子输出均为空，第一次追问能收到短评。详见[联想的取舍](architecture.md#记忆联想)。测试未向真实模型发送对话。

## 表达分寸

v0.11 随 `association` 开关启用，无需额外工具。想安静、改天再聊等说法可以让本轮跳过联想。明确邀请时仍可得到参考。详见[表达分寸](architecture.md#表达分寸)。

只有本轮提交时提供过对应长期印象，正常 Stop 时才可能为它记录一次提及时间。Codex 在本机对最多 600 个字符的最终回答做清理和分句，检查原线索和一个已核对细节是否同句出现。换行、句号、问号、叹号、分号会分句。清理失败、超长、未命中或中断都不会触发计时。提及检测只留比较结果。另行启用 `saveReply` 后，近期缓冲可保存筛选过的简短回答。

隔离安装检查还会模拟五种情况。表达疲惫时不带出天台，略过时下次仍可提示，提到天台和口琴后新窗口不主动重讲，主动要求再听仍会提供短评。离线示例用虚拟时间验证第七天恢复。这里的回复由脚本提供。

## 真实宿主与脚本模型

本机曾在独立的 v0.4.0 测试副本上由用户审阅五个钩子。使用 Codex CLI 0.177.3 的 app-server 自动触发钩子与 MCP 调用，模型响应由本机短时 HTTP 脚本提供。已验证首次请求中没有目标回忆、工具调用后的下一次请求包含该回忆、相邻轮确认后正常落库、工作窗口无法查到私人片段。中断用例在真实候选出现后发送 turn/interrupt，再检查待写行消失且新线程未召回。

要在新版本复测，使用原生 codex.exe 的完整路径，以及一个尚不存在的仓库外目录。在本机交互终端中运行以下两步。[准备脚本](../examples/prepare-host.cjs) 只创建隔离配置和虚构身份，需在测试终端亲自审阅 `/hooks`，随后 `/quit`。无需登录，不要在该环境内使用真实账号或输入私人信息。

```powershell
$cli = (Get-ChildItem -Path "$env:APPDATA\npm\node_modules\@openai\codex" -Recurse -Filter codex.exe | Select-Object -First 1).FullName
$root = Join-Path $env:LOCALAPPDATA ("LingCheck-" + [guid]::NewGuid())
node examples/prepare-host.cjs $cli $root
node examples/host-check.cjs $cli $root
```

[宿主检查](../examples/host-check.cjs) 只接受独立 lingcheck 配置和 fiction 身份，启动仅监听 127.0.0.1 随机端口的临时模型替身。它检查信任状态，不代写信任。测试客户端只响应脚本中相同线程、工具名和虚构参数的本次 MCP 请求，不持久授权。脚本不请求付费模型。结束后保留测试目录便于复查，模型替身和 app-server 退出。工具调用由脚本指定，不能据此认定真实模型会自主调用。新副本的审阅状态与此独立。

## 官方订阅盲测

2026 年 12 月 13 日，在用户审阅过的独立 v0.4.0 工具版配置中，使用 Codex CLI 0.177.3 的 app-server、官方 ChatGPT 登录和 GPT-6.3 Astra，运行 8 轮虚构对话。每次换窗口都创建全新临时线程。客户端只允许本轮灵忆工具的受限调用，模型自行决定是否调用和参数，钩子仍提供正常提示。没有验证桌面按钮和人工确认体验。

- 新线程只问橘子汽水藏在哪里、回忆叫什么。模型发起 `recall` 查询「橘子汽水」，回答第七盏路灯下和《纸月车站》，两者均正确。
- 要求想一句观星暗号，模型答「今晚，去捡星星吗？」。当时没有形成提议，用户确认后也没有写入。新线程查不到观星暗号，还提起了无关的晚安暗号。
- 对照组限定提议句式，模型选「扬帆」。用户确认后模型自行调用 `propose`，核对写入并在新线程答对了出发暗号。

v0.5.1 的宿主检查重放了上述单句暗号并成功跨线程召回。修正版的官方登录未完成，尚不能确认模型会自行补全这类短句。复测时在干净的虚构身份下要求模型自由提出一句暗号，答「就这么说定啦」，检查工具参数、写入结果和另一个新线程的回答。不要预先告诉模型暗号或工具名。

## 桌面验收边界

只在隔离的测试配置中启用，避免新旧钩子同时处理同一条消息。钩子信任由用户在宿主内审阅。先验证晚安和次日问候、工作消息隔离、中断和空回答，再考虑正式数据迁移。不要把旧版数据库目录用作 PLUGIN_DATA。

桌面验收时先存一段带独特线索的虚构回忆，在新窗口只给线索，不给标题或固定检索口令。检查模型是否自行选用 recall、钩子能否识别真实的工具名和响应格式、下一次模型请求是否收到检索结果。另用一段自然确认对话检查 propose 和 Stop，取消一轮后确认没有产生新记录。不得用脚本直接调用的结果代替这几项判断。
