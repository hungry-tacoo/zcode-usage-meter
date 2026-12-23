# zcode-usage-hub

ZCode 桌面端原生插件：在输入框底栏常驻两个胶囊——**会话胶囊**「`1轮67步 · 130tok/s`」与 **Token 胶囊**「`6.4M tok · 命中 99%`」；可选再加装一个 **子代理胶囊**「`子代理 4 · 27.6M tok`」。悬停看详情（速率、耗时、本轮 / 会话 token、剩余额度），点击打开面板，`/usage` 输出文字报告。需 ZCode ≥ 3.18.2（扩展 API 1.4.0）。

A native ZCode Desktop extension pair: a **session chip** (`1轮67步 · 130tok/s`) and a **token chip** (`6.4M tok · 命中 99%`) in the composer status slot, with hover cards (rate, timing, turn / session tokens, remaining quota), dashboards and a `/usage` command; an optional third extension adds a **subagent chip** (`Sub 4 · 27.6M tok`). In the English UI the session chip shows turns and tok/s (`1 turn · 130 tok/s`).

```
[🕐 1轮67步 · 130tok/s]  [🗄 6.4M tok · 命中 99%]
[🤖 子代理 4 · 27.6M tok]  ← 可选，装了 zcode-usage-subagents 才有
```

宿主规定每个插件在底栏只能放一个胶囊，所以 token 用量由伴生插件 `zcode-usage-tokens` 提供，两个插件一起装才有完整体验；想在底栏直接看到子代理用量，再加装另一个伴生插件 `zcode-usage-subagents`（可选）。

## 功能

- **会话胶囊**（`zcode-usage-hub`）：轮数、步数、速率（生成中为实时估算，结束后为该请求的实测值）；放不下时依次去掉数字间的空格、去掉「·」两侧的空格、上千步改用 k 记法、省略步数、省略轮数。英文界面单词太长，只显示轮数与速率，步数在悬停卡片与面板里看
- **Token 胶囊**（`zcode-usage-tokens`）：会话总 token（输入 + 输出）与缓存命中率；放不下时依次把「命中率」缩成「命中」、去掉「命中」后面的空格、把总 token 取整。英文界面形如 `22.5M tok · 96% hit`
- **子代理胶囊**（`zcode-usage-subagents`，可选）：`子代理 4 · 27.6M tok`——Agent 工具派出的子会话个数与合计 token，没有子代理的会话不显示；英文界面形如 `Sub 4 · 27.6M tok`
- 「步」= 已完成的一次模型请求，进行中的那一步不计；胶囊、悬停卡片、`/usage` 与面板是同一口径
- **子代理**：Agent 工具派出的子会话用量单独统计，Token 胶囊的悬停卡片、两个面板与 `/usage` 都有一行「子代理 N 个 · X tok」，子代理胶囊把它直接放在底栏；默认不并入会话数字，伴生插件有个开关可把它并入 Token 胶囊的会话总 token。工作流与 fork 出的会话不计
- 三个胶囊的文案长度按宿主实际字体的实测宽度控制（无头 Chromium 量出来的），默认界面字号与调大一档（15px）下都不会被宿主截断；调到 16px 及以上时，宿主不会加宽胶囊，较长的文案会被截断
- 悬停卡片：会话胶囊显示本轮步数、峰值 / 均速、首字延迟、耗时、当前 provider 的剩余额度；Token 胶囊显示本轮与会话的输入 / 输出 / 缓存命中 token 数、命中率及子代理一行；子代理胶囊显示个数与步数、输入 / 输出 / 思考、缓存命中与合计；生成过程中行数固定不闪动
- 面板：KPI、本轮明细（输入 / 输出 / 思考 / 缓存命中）与走势、会话累计与合计、子代理、额度窗口剩余与重置倒计时、配置表单；Token 伴生插件另有一个只含 token 的精简面板，子代理伴生插件有一个只含汇总的小面板（个数、步数、合计、占主对话的比例）
- 额度来源：DeepSeek 余额、GLM Coding Plan（5 小时 / 本周）、OpenCode Go（滚动 / 周 / 月），按当前 provider 自动选择，失败时回退上次成功值并标记为缓存值
- 只读：不修改 ZCode 的任何文件；API Key 只在内存里发给对应厂商

## 安装

本仓库根目录即插件市场清单。

**桌面端**：插件市场 → 添加 → 添加插件市场 → 粘贴本仓库地址（或本地克隆目录）→ 在「个人」里找到「用量与额度 / Usage & Quota」→ 安装 → 新建任务使用。想要 Token 胶囊再把「Token 用量 / Token Usage」也装上；想在底栏直接看到子代理用量，再装「子代理用量 / Subagent Usage」。

**命令行**：

```bash
node <ZCode 安装目录>/resources/glm/zcode.cjs plugins marketplace add noobxiaomeng/zcode-usage-hub
```

## 配置

伴生插件 `zcode-usage-tokens` 只有一个开关，不读 API Key：

| 键 | 说明 |
|---|---|
| `includeSubagents` | 默认关。打开后 Token 胶囊、悬停卡片的「会话」「会话合计」与 Token 面板的会话累计把子代理的 token 一并计入；无论开关如何，子代理都单列一行 |

子代理伴生插件 `zcode-usage-subagents` 没有配置，不读 API Key。

设置 → 插件 → zcode-usage-hub：

| 键 | 说明 |
|---|---|
| `bigmodelApiKey` | GLM Coding Plan 额度查询用。ZCode 对该账号走 OAuth、凭据已加密，插件读不到，需手填 API Key；国内站 open.bigmodel.cn 与国际站 api.z.ai 均可，插件按当前账号自动选择站点 |
| `deepseekApiKey` / `opencodeGoApiKey` | 可选；默认自动读取 ZCode 里对应 provider 的明文 Key |
| `dataRoot` | 可选；ZCode 数据根目录，留空自动探测 |

口径与实现细节见 [plugins/zcode-usage-hub/README.md](plugins/zcode-usage-hub/README.md)、[plugins/zcode-usage-tokens/README.md](plugins/zcode-usage-tokens/README.md) 与 [plugins/zcode-usage-subagents/README.md](plugins/zcode-usage-subagents/README.md)。

## 开发

无依赖，Node ≥ 22.13（内置 `node:sqlite`）：

```bash
npm test          # 即 node --test tests/*.test.mjs，临时 SQLite 夹具，不读真实数据
npm run sync      # 把主插件的 scripts/db.mjs、stats.mjs、format.mjs 与 dashboard/index.html 同步到两个伴生插件（面板只给 Token 伴生）
```

## 更新记录

- **zcode-usage-subagents 0.1.0**：新增子代理伴生插件，底栏多一个「`子代理 4 · 27.6M tok`」胶囊（没有子代理时不显示），点击打开汇总面板；另两个插件的版本不变。
- **0.4.0**：子代理（Agent 工具派出的子会话）用量单独统计——Token 胶囊的悬停卡片、两个面板与 `/usage` 多一行「子代理 N 个 · X tok」；伴生插件 **zcode-usage-tokens 0.2.0** 新增开关 `includeSubagents`（默认关），可把子代理 token 并入 Token 胶囊的会话总 token。工作流与 fork 出的会话不计；没有子代理的会话不显示该行，旧版库没有相关字段时卡片与 `/usage` 不显示、面板显示「—」。
- **0.3.0**：底栏改为会话胶囊「轮数 · 步数 · tok/s」，文本按宿主实际字体的实测宽度控制在宿主不截断的范围内（旧版文字过长会被截断）；新增伴生插件 **zcode-usage-tokens 0.1.0**，提供 Token 胶囊「总 token · 缓存命中率」与只含 token 的精简面板；额度移出胶囊，仍在悬停卡片、面板与 `/usage` 中。
- **0.2.0**：悬停卡片、面板与 `/usage` 新增本轮 / 会话的输入、输出、缓存命中 token 总数与命中率；修复进行中轮次耗时冻结、缺失字段被当成 0、时长进位、z.ai 账号查错站点、英文卡片在开始生成时掉行、离开工作台的会话仍被刷新等问题。
- **0.1.0**：首个版本。

## License

MIT
