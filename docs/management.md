# 本机记忆管理

[命令行入口](../scripts/manage.cjs) 在仓库根目录运行。只对明确选定的身份执行。部分写操作会初始化目录或控制表，先核对路径与身份。模型无法通过灵忆的 MCP 工具调用这些管理命令。目录中的文件和终端输出可能含有明文个人资料，请只在可信设备上查看。

下例使用虚构身份。将 `$data` 设为包含 identities 的灵忆数据目录，`$identity` 对应 settings.json 中的 identity。项目参数使用绝对工作目录。不要将旧版库作为输入。

```powershell
$data = 'D:\LingTest\data'
$identity = 'fiction'
$project = 'D:\LingTest\north'
node scripts/manage.cjs list --data $data --identity $identity
node scripts/manage.cjs list --data $data --identity $identity --find '纸船'
node scripts/manage.cjs list --data $data --identity $identity --project $project
node scripts/manage.cjs summary --data $data --identity $identity --text
```

默认只看个人范围，传入 `--project` 后只看该项目。搜索匹配位置、内容与昵称来历。待续话题显示 expires 时间戳，单位为毫秒。查看通过常规事务执行，包括兼容的结构升级和过期清理。

## 只读体检报告（v0.17.0）

`summary` 子命令以本机只读方式汇总指定身份和范围的记忆状态：按类别统计条数、列出全部已标 `noShare`（禁止分享）和 `mutedUntil`（静默中）的条目、7 天内临期条目以及待沉淀印象的累计进度（如 `旧桥(1/3)`）。传入 `--text` 输出人类可读摘要，省略则输出结构化 JSON。不暴露聊天原文，也不注册为模型工具。

## 补记一件事

得到用户授权后可对现有身份补记一条简短共同回忆。先核实摘要，只保留与当事人相关的部分。正文要求与「记住这段回忆」相同。参数可能留在终端历史中，个人内容可在本机通过 [addEpisode](../src/management.cjs) 传入内存中的对象。

```powershell
node scripts/manage.cjs add --data $data --identity $identity --title '纸船' --value '我们在湖边折了一只纸船'
```

结果返回 added 和 revision。来源标为 manual，包含在长期快照中。同标题同内容再次补记保持原版，内容不同拒绝覆盖。不伪造宿主事件，不改变上次闲聊时间。支持按标题回忆、按细节主动查询和按版本删除。

## 查看主动印象

启用过[主动印象](codex.md#主动印象)的身份可以在个人范围搜索线索或短评。记录以 impression. 开头，source 为 model，cue 是原话线索，value 是助手印象。confirmations 为零。关闭后仍可查看或按版本删除。默认自提交起 30 天到期，下一次访问库时清理。长期快照排除所有主动印象。

修订后可按新线索或上一版短评搜索。basis 显示促成变化的字词，previous 只保留最近一次被替代的短评、原时间、到期时间以及当时已有的 basis。evidenceId 是当前来源分句的散列。使用当前 revision 删除会一并清除上一版，旧 revision 无法删除已经变化的记录。详见[印象如何变化](architecture.md#印象如何变化)。

单独开启[记忆沉淀](codex.md#记忆沉淀)后，support 显示最多两次待核对的时间和摘要。沉淀成功后，support 与 expires 消失，consolidatedAt 显示首次沉淀时间，单位为毫秒。长期印象仍可修订、按版本删除，关闭开关不会删除。请勿将这些资料交给旧版管理命令，旧版会清理超过 30 天的印象。

v0.10 起，沉淀时最多保留一条仍出现在当前短评里的先前依据 companion，与当前 basis 一起供[记忆联想](architecture.md#记忆联想)使用。这个字段随当前短评更新。旧版记录不自动补齐。删除该印象会一并撤销相关的待追问指向。临时指向也不进入快照。

v0.11 起，若本机判定回答提过这条印象，mentionedAt 显示最近一次匹配的结束时间（毫秒）。这项临时标记与上次闲聊时间分开。满 7 天在下次访问时清理。修订、删除或调用 clearActivity 也会移除。标记不改变 revision、confirmed 和 confirmations。见[表达分寸](architecture.md#表达分寸)。

v0.11.1 起，当前短评若有通过[明确纠正](architecture.md#更正印象中的细节)改动的细节，会带 corrected 标记。evidenceId 此时对应纠正句的散列。revision 更新，confirmed 仍保留原时间，临时印象不会因此延长保存期。

## 删除一条

使用刚查到的 slot 和 revision。以下示例仅针对虚构测试库，匹配会立即删除。不保存回收站。指定项目时，删除也要传入相同的 `--project`。版本不一致时拒绝删除。已完成的旧快照不会因删除而自动变化。

```powershell
node scripts/manage.cjs forget --data $data --identity $identity --slot 'episode.小港湾' --revision 17
```

## 长期记忆快照

```powershell
node scripts/manage.cjs backup --data $data --identity $identity --to 'D:\LingTest\backups'
```

每次在目标父目录下创建独立子目录，返回 directory、identity 和 count。可用返回的 directory 和 identity 单独查看快照。源库只读，需为灵忆 SQLite 结构版本 3。快照包括选定身份的项目约定与已确认个人长期记录，保留来源、版本、关联和序号上限。排除全部主观印象（包括已经沉淀的短评）、待续话题、活动时间、候选、提议及防重记录。写入后核对每条记录并运行 SQLite 完整性检查。出错时不要使用未通过校验的目录。

本命令只导出 `memories` 中符合条件的记录，不含 `reviewed_events`、短期经历、宿主插件和配置。升级回退请另做程序、配置与 `VACUUM INTO` 整库一致快照备份。快照未加密。请放在仓库外的受保护目录中。这一命令不覆盖现有库，也不会切换插件当前使用的数据。正式迁移前仍需为旧版文本库单独备份。

## 旧库演练与审阅迁移（v0.17.0）

运行 `node scripts/rehearse.cjs`。[演练脚本](../scripts/rehearse.cjs)在临时目录生成虚构旧库，以只读方式重新打开，仅读取 notes。一个个人称呼和两个项目下的同名配色约定会进入独立的 review_notes 表。脚本核对范围、键、正文和时间，跳过 pending。运行结束时清理临时目录。

首次写入 3 条，再跑一遍跳过 3 条。修改待审库里的称呼后重跑，保留改动并报告 1 个冲突。[回滚测试](../test/rehearse.test.cjs)同时验证了完整的逐条审阅迁移闭环：

- `classifyLegacyNote(row)`：对 `review_notes` 给出分类建议（`suggested` / `manual_review` / `blocked`），绝不自动写入，自动拦截含密钥或受限内容的条目。
- `applyReviewedMigrations(reviewDb, targetConfig, decisions, { backupDir })`：仅按人工逐条给定的 `approve` / `skip` / `reject` 决策执行；写入前用 `VACUUM INTO` 生成通过 `PRAGMA integrity_check` 校验的备份副本；拒绝临时记忆类型（`impression.*` / `resume.topic`）；在待审库记录 `review_migrations` 实现重复运行幂等与冲突保护，原旧库保持只读。
- `rollbackMigration(targetConfig, backupPath)`：校验备份完整性后一键恢复迁移前状态，且不删除备份文件与旧源库。

待审库不参与召回，默认命令不接触任何真实数据库路径。

## 短期经历缓冲控制（P2，默认关闭）

启用 `shortTermBuffer` 的独立测试身份可通过 [manage.cjs](../scripts/manage.cjs) 管理短期经历。默认寿命为 24 小时，两端日常配置使用 `ttlHours: 72`。`buffer-status` 输出包含正文，仅在本机查看。以下为独立命令示例，按目的选用，尤其不要连跑删除和撤权操作。

```powershell
node scripts/manage.cjs buffer-status --data $data --identity $identity
node scripts/manage.cjs buffer-pause --data $data --identity $identity
node scripts/manage.cjs buffer-resume --data $data --identity $identity
node scripts/manage.cjs buffer-purge --data $data --identity $identity
node scripts/manage.cjs buffer-clear --data $data --identity $identity
node scripts/manage.cjs buffer-revoke --data $data --identity $identity
node scripts/manage.cjs buffer-delete --data $data --identity $identity --segment 1
```

| 操作 | 影响 |
| --- | --- |
| `buffer-pause` / `buffer-resume` | 暂停新增和近期召回，丢弃未完成轮次。已完成记录仍按期过期，可在本机查看。恢复不会撤销已有撤权。 |
| `buffer-purge` | 清理过期内容。 |
| `buffer-delete --segment 1` | 按实际编号删除整段及其关联结果。会影响同段其他话题。 |
| `buffer-clear` | 清除当前缓冲与候选，保留已整理的长期事件。 |
| `buffer-revoke` | 清除缓冲、已整理事件并处理旧派生数据，递增授权代次。`buffer-reauthorize` 允许后续记录，不能恢复被删内容。 |

关闭或省略宿主缓冲配置时不采集、不注入、不检索近期内容。单独关闭 `injectRecent` 仍允许按需检索。暂停后近期遗忘核对失效，本机管理仍可查看未过期的记录。

对话遗忘一轮按轮次 ID 清理相关旧事件；本机执行 `buffer-delete` 会清理明确指定的整段及其关联结果，其他轮次正文相同的独立事件和证据仍完整保留。

旧版事件日记和性格管理命令已移除。旧表只用于兼容清理。下列调度与回顾命令属于可选实验，默认日常包不加载这些模块。

## 本地调度检查与可选计划任务（P3，默认不安装）

[schedule.cjs](../scripts/schedule.cjs) 封装一次性检查和可选 Windows 计划任务管理，默认零联网，不触碰真实系统配置：

```powershell
node scripts/schedule.cjs check --data $data --identity $identity
node scripts/schedule.cjs config-status --data $data --identity $identity
node scripts/schedule.cjs status --data $data --identity $identity
node scripts/schedule.cjs task-install --data $data --identity $identity --interval 5 --dry-run
node scripts/schedule.cjs task-status --data $data --identity $identity --dry-run
node scripts/schedule.cjs task-pause --data $data --identity $identity --dry-run
node scripts/schedule.cjs task-uninstall --data $data --identity $identity --dry-run
```

开发和验收阶段仅在独立临时目录配合 `--dry-run` 或模拟执行器使用；日常精简包不会主动启动后台回顾。`schedule.cjs` 读取独立于日常 `settings.json` 的每身份 `review-config.json`（或 `--config` 指定的绝对路径，禁止包含明文密钥），默认关闭云端回顾（零外发），仅在配置显式启用且全部授权与预算门禁满足时才调用云端驱动。

## 可选云端回顾密钥与共享预算管理（P4，默认关闭且未授权）

[manage.cjs](../scripts/manage.cjs) 另提供仅限本机调用的密钥、告知与预算命令（均不注册为模型工具）：

```powershell
node scripts/manage.cjs secret-status --data $data --provider deepseek
node scripts/manage.cjs secret-import-file --data $data --provider deepseek --file "D:\temp\key.txt" --delete-source
node scripts/manage.cjs secret-delete --data $data --provider deepseek
node scripts/manage.cjs cloud-disclosure --data $data --identity $identity
node scripts/manage.cjs cloud-budget --data $data
node scripts/manage.cjs cloud-authorize --data $data --daily 0.5 --monthly 10
node scripts/manage.cjs cloud-pause --data $data
node scripts/manage.cjs cloud-resume --data $data
node scripts/manage.cjs cloud-events --data $data --identity $identity
```

- `secret-import-file --delete-source`：直接在本机进程内读取临时密钥文本，经 Windows CurrentUser DPAPI 加密存入 `<data>/secrets/provider-deepseek.json`，并在落盘后覆写擦除源 txt，终端只输出脱敏尾号（不回显明文）。拒绝 OAuth/JWT 订阅令牌，磁盘零明文。
- `cloud-disclosure`：按身份展示供应商端点、参考计费、官方条款核对清单、虚构发送示例、送审/永不送审类别、频率与 token 上限、24 小时本地保留与远端不可撤回说明、共享预算状态及关闭方式。
- `cloud-budget` / `cloud-authorize` / `cloud-pause` / `cloud-resume`：管理跨宿主共享的 `<data>/cloud-budget.sqlite` 账本，默认未授权（`authorized: false`）。单次虚构样本预演/验收见 `node examples/p4-live-check.cjs`（默认只输出告知摘要，零联网）。
