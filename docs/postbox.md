# 本机纸条实验（暂停）

以下为旧版实验记录。第四阶段只在显式执行 `node scripts/package.cjs --with-postbox` 时额外生成 Antigravity 独立纸条包。Codex 日常包不含配套模块，不能依照旧流程直接双端收发。当前日常配置见 [Codex](codex.md) 和 [Antigravity](agy.md)。

## 历史实验

两边各有自己的入口。每对参与者单独使用一个全新的本机目录，只允许本人访问。不要用项目目录、个人库目录或云盘。目录权限是本机边界，无法防止有同等系统权限的其他进程访问。同一目录只配一对身份。

1. 旧版使用专门的隔离测试包。Codex 在自己的测试 settings.json 中保留原本的 enabled 和 identity，加入下面的 postbox 字段。identity 须与顶层一致。
2. Antigravity 包位于输出目录的 antigravity/lingmemory-postbox。这里的 hooks.json 使用打包时的 Node 和入口绝对路径，移动后应在最终测试目录重新执行 [stageAntigravity](../scripts/package.cjs)。只在独立测试配置中审阅并加载。在该包 plugin.json 旁放置下面的 settings.json，去掉 identity 字段。Antigravity 仅作为另一端，不接个人库。

```json
{
  "postbox": { "enabled": true, "directory": "D:/LingTest/pair-a", "identity": "fiction" }
}
```

一端单独发送「寄出纸条：报喜」，另一端以「早安」开场。可以反向尝试「寄出纸条：追问」和「我回来啦」。还有「寄出纸条：晚安」。领取也可以说「有我的纸条吗？」。命令只选取[固定文案](../src/postbox.cjs)，不提取闲聊内容。纸条会交给对方当前模型，可能进入对方会话历史。没有定时任务或无人值守的模型调用。

Codex 使用 UserPromptSubmit，Antigravity 仅处理[官方 SessionStart 事件](https://antigravity.google/docs/hooks/)中带首句的主会话。需要新建会话。缺少 lastUserInput 或 rootConversationId 时跳过。按宿主事件收发，提交即生效，中断不撤回。取出只表示交给钩子，不保证模型说了出来。真实桌面事件字段和表现待验。

每方向仅一张待收，滚动 24 小时最多寄四张。固定卡片代号、时间和防重复的事件摘要在 postbox.sqlite 中保存，满 24 小时后下一次有效访问时清理。两边移除 postbox 配置即可停用，已排队内容仍可能在有效期内重新启用后被领取。测试结束可单独清除专用目录。
