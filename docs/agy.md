# Antigravity 个人版

参考 [Antigravity Hooks](https://antigravity.google/docs/hooks/) 与[自定义发现规则](https://antigravity.google/docs/customization-discovery/)。使用独立插件目录 `lingmemory`，与旧版 `lingmemory-postbox` 二选一。使用 Node.js 26。用 [stageAgyMemory](../scripts/package.cjs) 在实际插件父目录生成，或第二个参数指定将安装到的父目录。生成的是绝对路径，移动后需重新生成。只复制白名单文件。

在插件根目录放入 settings.json，以下均为虚构示例。个人库放在仓库外的本机私有目录。

```json
{
  "enabled": true,
  "identity": "east",
  "directory": "D:/LingTest/east",
  "tools": true,
  "initiative": false,
  "time": true,
  "timeZone": "Asia/Shanghai",
  "shortTermBuffer": { "enabled": true, "ttlHours": 72, "injectRecent": true, "saveReply": false }
}
```

每个主会话的 PreInvocation 仅在 invocationNum 为零、initialNumSteps 递增时提交。无工作区时使用独立占位路径。拒绝子代理，工具与结束事件核对当前会话、工作目录、用户输入摘要和回执。相同内容在上一轮未结束时重发会跳过。该适配器过滤项目、改名与风格写入请求，这些设置由宿主管理。

PostToolUse 核对工具名、参数、调用 ID、步骤、错误和回执。默认只提供 `recall`。主动印象开启时另提供 `reflect`。问候轮次只读。Stop 仅在 NO_TOOL_CALL、首次执行、无错误、完全空闲且没有续跑时提交。缺少可靠最终回复文本，无法核实空回答、双向表情、助手上一轮建议或真正说过的细节。不会读取对话日志。与 Codex 的核对能力不同。真实事件字段缺失或编号不符时可能漏记。注入内容可能留在宿主历史中。

## 近期经历与可选功能

近期经历仅保留合格的用户侧表达，新窗口按来源标注。`daily` 和 `scenes` 不再独立写入。日常个人包不含双向短笺与独立纸条模块，既有 `postbox` 字段不用于开启通信。

## 验证

运行 `node --test` 和 `node examples/agy-check.cjs`。后者启动独立打包的真实脚本进程，模拟事件与模型用词。桌面端还需确认插件发现、钩子实际触发、工具回执格式及同一对话连续几轮的行为。无须向测试窗口提供真实往事。
