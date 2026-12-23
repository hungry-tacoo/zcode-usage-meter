# zcode-usage-hub（用量与额度）

ZCode 桌面端插件：在输入框底栏显示**当前会话所用额度的余额**，悬停看详情，点击打开用量与额度面板，`/usage` 输出文字报告。

> 本仓库基于 [noobxiaomeng/zcode-usage-hub](https://github.com/noobxiaomeng/zcode-usage-hub)（MIT）修改：底栏胶囊与悬停卡片改为显示当前席位的 GLM Coding Plan 额度，面板重新设计，新增 GLM 团队套餐、多席位（多把 Key）、DeepSeek 余额卡片与隐藏卡片等功能。与原版的差异见文末。

需 ZCode ≥ 3.18.2（扩展 API 1.4.0）。

## 功能

### 底栏胶囊

显示当前会话所用席位的额度，每个窗口一个彩点 + 窗口名 + 剩余百分比：

```
🟢5h 62% 🟢周 91%
```

- 彩点颜色：剩余 ≤ 5% 红、≤ 20% 橙、其余绿（与面板环形仪表同规则）；无数据为 ⚪。
- 窗口按由短到长排列（5 小时在前，周在后）；胶囊只取前两个窗口。
- 窗口名在中文界面为 `5h` / `周`，英文界面为 `5h` / `wk`；名字和数字之间留一个空格。
- 胶囊宽约 128px（宿主限制），放不下时依次去掉周窗口前的空格、去掉两个空格、只留 5 小时窗口，最终只显示数字。
- 当前席位没有额度结果时（例如当前用的是没有额度接口的 provider），退回原版的「轮数 · 步数 · 速率」：`16轮18步 · 82tok/s`。

### 悬停卡片

只显示当前席位的额度与该窗口的重置时间，加一行引导点击面板：

```
5小时 剩余 88% · 本周 剩余 97%

点击打开用量面板 →
```

- 不显示来源名（当前席位只有一个），不显示轮次、速率、首字延迟——这些在面板里看。
- 没有额度来源时显示「额度 —」；查询失败时显示原因（如「GLM Coding Plan 查询失败(parse)」）；使用旧缓存值时带 `*` 与图例。

### 面板

点击胶囊或执行命令打开，从上到下：

1. **额度来源**（置顶）
   - 每个席位 / 每个来源一张卡片，当前对话所在的席位排在最前并标「当前」。
   - GLM Coding Plan 卡片：每个窗口一个环形仪表，环画的是**已用**比例，中间大字是剩余百分比；充足绿色、≤ 20% 橙色、≤ 5% 红色；环下写窗口名与重置倒计时。
   - DeepSeek 卡片：余额大字 + 「充值 / 赠送」拆分。
   - 卡片右上角「隐藏」：把卡片从面板上收起，在额度来源底部「已隐藏：……」一行里可逐个或全部恢复。隐藏只影响面板卡片，不影响底栏胶囊与悬停卡片；偏好存在插件数据目录的 `hidden-sources.json`。
2. **数据带**：对话轮数、生成速率（tok/s）、首字延迟，三项一行。
3. **本轮**：本轮步数与状态、峰值 / 均速、本轮耗时；输入 / 输出 / 缓存命中三行（带色标）；本轮缓存命中率进度条；近期速率走势柱。
4. **会话累计**：步数、合计；输入 / 输出 / 缓存命中 / 思考 / 子代理行；会话缓存命中率进度条；走势柱。
5. **手动配置**：默认折叠。通常不需要填——插件自动读取 ZCode 里已配置的 Key。

### `/usage`

当前会话的文字报告（轮数、速率、首字延迟、token、各额度来源）。

### 伴生插件

同一插件市场里的 `zcode-usage-tokens`（底栏 Token 胶囊 + Token 面板）和可选 `zcode-usage-subagents`（子代理胶囊 + 面板）是原版自带的伴生插件，与本插件共用 `format.mjs` / `stats.mjs` / `db.mjs`（由 `scripts/sync-companion.mjs` 同步副本）。

## 安装

1. ZCode 侧栏 → 插件市场 → 添加插件市场：填本仓库地址（GitHub 仓库或本地目录），或命令行 `node <ZCode 安装目录>/resources/glm/zcode.cjs plugins marketplace add <owner>/<repo>`。
2. 在「用量与额度」点安装，重启 ZCode / 新开任务生效。

## 配置（设置 → 插件 → zcode-usage-hub，或面板里的「手动配置」）

插件启动时读取 ZCode 的 `~/.zcode/v2/provider_config.json`（或数据根目录下的），把里面**所有带明文 API Key 的 provider** 自动识别为额度来源。通常不需要手动填任何配置。

| 键 | 说明 |
|---|---|
| `bigmodelApiKey` | GLM Coding Plan 额度查询用。默认自动读取 ZCode 里 bigmodel / z.ai provider 的明文 Key；只有自动读取失败（例如用 OAuth 账号登录、凭据是加密的 `enc:`）时才需要手填。**注意：手动填的 Key 优先；GLM 只填一把时面板只会显示那一个席位。** |
| `deepseekApiKey` / `opencodeGoApiKey` | 可选；默认自动读取 ZCode 里对应 provider 的明文 Key。 |
| `dataRoot` | 可选；ZCode 数据根目录（其下有 `.zcode/v2/provider_config.json`），留空自动探测。 |

命令行 `/usage` 与面板使用同一套来源识别。

## 额度来源

| 来源 | 接口与口径 |
|---|---|
| GLM Coding Plan | `GET /api/monitor/usage/quota/limit`（国内站 `open.bigmodel.cn`，国际站 `api.z.ai`，按当前 provider 自动选择）。**每个配置了明文 Key 的 BigModel provider 是一条独立席位**，各自一张卡片、各自查询。 |
| GLM 团队套餐 | 个人版接口回「当前用户不存在coding plan」时自动回退：`GET /api/biz/customer/getCustomerInfo` 找 `projectType=2` 的团队项目，再带 `bigmodel-organization` / `bigmodel-project` 两个请求头查 `GET /api/monitor/usage/quota/limit?type=2`。识别结果在内存缓存 30 分钟。 |
| DeepSeek | `GET https://api.deepseek.com/user/balance`，显示余额（优先人民币）及充值 / 赠送拆分。 |
| OpenCode Go | 同原版。 |

任何来源失败都只降级显示（回退上次成功值并标缓存值），不影响其他来源与 ZCode 本身。

## 数据与口径

- **只读**：usage 库 `~/.zcode/cli/db/db.sqlite`（每次读取单独开只读连接、读完即关）；额度接口只发 GET。不修改 ZCode 的任何文件。
- **轮数** = 已结束的轮（`turn_usage`）+ 晚于最后一轮的用户消息数（进行中 / 排队中的轮）。`turn_usage` 在轮次结束时才落库，单用它会恒少一轮。
- **步数** = 会话内已完成的主对话请求数（不含上下文压缩、标题生成等辅助请求）；面板与 `/usage` 的「本轮步数」同口径，进行中的那一步不计。
- **速率** = 输出 token ÷ 净生成耗时（不含首字等待）；短于 200ms 的请求不计速率。
- **缓存命中率** = 缓存读取 token ÷ 输入 token；本轮按本轮各段合计，会话按会话内全部已完成的主对话请求合计。
- **子代理** = 沿 `parent_id` 挂在当前会话下的 `subagent_child` 会话（嵌套的子代理也算；工作流子会话、fork 出的会话及其名下的子代理不算）。token 只算已完成的子代理请求。
- **额度百分比**为剩余比例；底栏胶囊与面板环形仪表都用「剩余」作主显示，环形仪表的环画「已用」。
- **隐藏卡片**只改面板的显示，不影响底栏胶囊、悬停卡片与 `/usage`。

## 隐私

- API Key 只在内存里发给对应厂商的接口；不写日志、不写入缓存文件、不在界面回显。
- 落盘的只有插件数据目录下的两个文件：
  - `quota-cache.json`：最近一次成功的额度结果，用于重启后先显示旧值；
  - `hidden-sources.json`：面板上被隐藏的来源 id 列表（不含密钥）。

## 与原版（上游 0.4.0）的差异

- 底栏胶囊：改为当前席位额度 `🔴5h 0% 🔴周 3%`（原为「轮数 · 步数 · tok/s」）；无额度结果时退回原写法。
- 悬停卡片：只留额度一行 + 引导行（原为轮次 / 速率 / 首字 / 额度四行）。
- 面板：全新布局——额度置顶 + 环形仪表；紧凑数据带；「本轮 / 会话累计」改为并排数据块 + 带色 token 条 + 命中率进度条；新增「隐藏卡片」；「手动配置」默认折叠。
- 额度来源：支持同一来源多把 Key（多席位）；支持 GLM 团队套餐；DeepSeek 余额卡片；来源实例 id 带 key 指纹后缀。
- 以 2026-12 的 ZCode 4.2.1 实测；ZCode 升级后界面如变化可能需要重新适配。

## 开发

仓库结构：`plugins/zcode-usage-hub` 为主插件，`plugins/zcode-usage-tokens` / `plugins/zcode-usage-subagents` 为伴生插件，`tests/` 为测试。

- 运行测试：`node --test tests/*.test.mjs`
- 改了主插件里与伴生插件共享的文件（`scripts/db.mjs`、`scripts/stats.mjs`、`scripts/format.mjs`、`dashboard/index.html`）后运行 `node scripts/sync-companion.mjs`。

> 注意：本分支的改动尚未同步更新 `tests/`（原版测试断言的是原版行为），直接运行会有失败用例。

## License

MIT（原版作者 noobxiaomeng；本分支保留相同协议与署名）。
