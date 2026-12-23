---
description: 查看当前会话的轮数、步数、tok/s、TTFT、token 与剩余额度
---

使用 zcode-usage-meter 插件的统计脚本，获取**当前会话**的用量快照并以中文清晰展示。

执行步骤：

1. 运行：`node "${ZCODE_PLUGIN_ROOT}/scripts/usage-cli.mjs"`。若该变量没有被展开成路径，改用本命令文件所在目录下的 `../scripts/usage-cli.mjs`。
2. 若用户在参数里给了会话 ID，把它作为脚本的第一个参数传入。
3. 把脚本输出整理为中文列表或表格：对话轮数、生成速率（tok/s，含本轮步数 / 峰值 / 均速）、首字延迟（TTFT）、本轮 / 会话累计 token（含步数）、缓存命中率、各额度源（余额或窗口剩余与重置时间）。
4. 额度行若显示「未配置」或「查询失败」，原样说明原因，并提示：插件会自动读取 ZCode 里对应 provider 的明文 Key，显示「未配置」时可在 设置 → 插件 → zcode-usage-meter 手动填写 API Key；不要编造数值。
5. 脚本运行失败时，原样报告错误信息，不要猜测数据。

用户附加要求：$ARGUMENTS
