# zcode-usage-meter

ZCode 桌面端插件：在输入框底栏显示**当前席位的 GLM Coding Plan 剩余额度**「`🟢5h 62% 🟢周 91%`」，悬停看各窗口的重置时间，点击打开带环形仪表的用量与额度面板，`/usage` 输出文字报告。需 ZCode ≥ 3.18.2（扩展 API 1.4.0）。

面向用户的说明（安装、配置、额度来源）见[仓库根目录的 README](../../README.md)。这里写实现细节。

## 底栏胶囊

显示当前会话所用席位的额度，每个窗口一个「彩点 + 窗口名 + 剩余百分比」：

- 彩点颜色：剩余 ≤ 5% 红、≤ 20% 橙、其余绿（与面板环形仪表同规则）；无数据为 ⚪。
- 窗口按由短到长排列（5 小时在前，周在后）；胶囊只取前两个窗口。解析后的窗口对象不带 `unit` / `number`，所以按 `total` 升序排。
- 窗口名在中文界面为 `5h` / `周`，英文界面为 `5h` / `wk`；名字和数字之间留一个空格。
- 宿主给胶囊的文字区约 128px（胶囊 160px − 边框 2 − 内边距 12 − 图标 14 − 间距 4）。宽度用 `chipWidth()` 按实测的字符宽度估算（emoji 16.48、汉字 12、`%` 10.69、空格 3.56），预算 `CHIP_PX = 126`，留 2px 给其它平台 / 字体的差异。放不下时依次去掉周窗口前的空格、去掉两个空格、只留周窗口的彩点和数字、只留 5 小时窗口。
- 界面字号调大一档（15px）后文字变宽：`compactQuotaChip` 打开时按 13px 文字的宽度选档（如 `🟢5h 62% 🟢周91%`）。
- 当前席位没有额度结果时（例如当前用的是没有额度接口的 provider），显示「轮数 · 步数 · 速率」：`16轮18步 · 82tok/s`。

## 悬停卡片

额度一行和一行引导；有「建议换席位」时中间多一行（见下文）。

- 不显示来源名（当前席位只有一个），不显示轮次、速率、首字延迟——这些在面板里看。
- 没有额度来源时显示「额度 —」；查询失败时显示原因（如「GLM Coding Plan 查询失败(parse)」）；使用旧缓存值时带 `*` 与图例。
- 上限 200 字符（宿主 strict 校验）。放不下时先去建议行、再去备注、再去 stale 图例，最后截断额度行（额度数字始终保留）。

## 建议换席位

ZCode 的扩展接口不允许插件替用户切换会话的模型（没有设置模型的接口；`sessions.sendToSession` / `createSession` 的 `model` 参数只允许客户端调用），所以只做提示，切换由用户在模型选择器里完成。

`seatToSwitchTo()`（`scripts/quota.mjs`）是纯函数，同时满足以下条件才返回一个候选席位：

- 当前席位最紧的窗口剩余 ≤ `SWITCH_LOW`（20%），且是本次查询的新值（不是 stale）；
- 同一来源下有另一个席位，在**同一个窗口**（短名相同，如 `5h`）上至少多剩 `SWITCH_MARGIN`（20 个百分点），且是本次查询的新值；
- 那个席位对应的 provider 出现在 `models.list` 里，并提供当前会话在用的 `modelId`。

拿不到当前模型或模型列表时不给建议：宁可不说，也不建议一个切过去跑不了的席位。没有对应 provider 规则的席位（手动填的 Key）同样不参与。比较时留 `1e-9` 的容差，因为剩余比例是小数，`0.35 − 0.15` 算出来是 `0.1999…`。

当前会话的模型来自 `context.get({ sessionId })`，返回 `{ sessionId, modelSelection: { providerId, modelId } }`；生成事件里的 `model` 其后跟进。模型列表（`models.list`）一分钟拉一次。

## 面板

点击胶囊或执行命令打开，从上到下：

1. **额度来源**（置顶）
   - 有「建议换席位」时顶部显示一条提示，写明换到哪个席位、哪个窗口还剩多少。席位名是用户起的 provider 名字，一律用 `textContent` 放进页面，不拼 HTML。
   - 每个席位 / 每个来源一张卡片，当前对话所在的席位排在最前并标「当前」；其余保持配置顺序，不按用量排序，避免每次刷新卡片来回跳。
   - GLM Coding Plan 卡片：每个窗口一个环形仪表，环画的是**已用**比例，中间大字是剩余百分比；充足绿色、≤ 20% 橙色、≤ 5% 红色；环下写窗口名与重置倒计时。
   - 余额类来源（DeepSeek）：余额大字 + 「充值 / 赠送」拆分。
   - 卡片右上角「隐藏」：把卡片从面板上收起，在额度来源底部「已隐藏」一行里可逐个或全部恢复。隐藏只影响面板卡片，不影响底栏胶囊与悬停卡片；记录存在插件数据目录的 `hidden-sources.json`，按来源实例 id 记。
2. **数据带**：对话轮数、生成速率（tok/s）、首字延迟，三项一行。
3. **本轮**：本轮步数与状态、峰值 / 均速、本轮耗时；输入 / 输出 / 缓存命中三行（带色标）；本轮缓存命中率进度条；近期速率走势柱。
4. **会话累计**：步数、合计；输入 / 输出 / 缓存命中 / 思考 / 子代理行；会话缓存命中率进度条；走势柱。
5. **手动配置**：默认折叠。通常不需要填——插件自动读取 ZCode 里已配置的 Key。

面板每 2 秒读一次数据，数据和上一次相同时不重建界面（否则鼠标正要点「隐藏」时按钮会被换掉）。状态条会写明失败原因：插件更新后没重启（「插件已更新：请完全退出并重启 ZCode 后再试」）、工具被扩展端拒绝的原因、没连上。

## 席位与额度来源

插件启动时读取 ZCode 的 `~/.zcode/v2/provider_config.json`（或数据根目录下的），把里面**所有带明文 API Key 的 provider** 按 `templateId` / `baseUrl` / `providerId` 归类到额度来源。**每个 provider 规则里的每把明文 Key 是一个席位**（同一把 Key 配在多个 provider 上只算一个），id 为「来源 id @ Key 指纹」，标签用规则里的 provider 名。

| 来源 | 接口与口径 |
|---|---|
| GLM Coding Plan | `GET /api/monitor/usage/quota/limit`（国内站 `open.bigmodel.cn`，国际站 `api.z.ai`，按各 provider 规则里的地址选择）。 |
| GLM 团队套餐 | 个人版接口回「当前用户不存在coding plan」时自动回退：`GET /api/biz/customer/getCustomerInfo` 找 `projectType=2` 的团队项目，再带 `bigmodel-organization` / `bigmodel-project` 两个请求头查 `GET /api/monitor/usage/quota/limit?type=2`。找到的项目在内存里记 30 分钟，期间每次刷新只查一次团队版。 |
| DeepSeek | `GET https://api.deepseek.com/user/balance`，显示余额（优先人民币）及充值 / 赠送拆分。 |
| OpenCode Go | `GET https://opencode.ai/zen/go/v1/usage`，滚动 / 周 / 月窗口。 |

- 每个席位各自缓存（GLM 60 秒、DeepSeek 30 秒、OpenCode Go 5 分钟）、各自合并并发请求；查询失败时回退该席位的上次成功值并标「缓存值」。
- 手动填在设置里的 Key 作为一个席位与自动读取的并列，沿用来源本身的 id；和自动读取的某把 Key 相同时合并。
- 旧版缓存（不带指纹的来源 id）在该来源只有一个席位时被沿用为该席位的历史值。
- 面板的 `setHidden` 只认当前存在的席位；席位被删或换了 Key 后留下的旧隐藏记录，在下一次改动时清掉。

## 设置

| 键 | 说明 |
|---|---|
| `bigmodelApiKey` | 可选。默认自动读取 ZCode 里 BigModel / z.ai provider 的明文 Key。只在自动读取失败（例如用 OAuth 账号登录、凭据是加密的 `enc:`）或想额外查一把 Key 时才需要填。 |
| `deepseekApiKey` / `opencodeGoApiKey` | 可选；默认自动读取。 |
| `dataRoot` | 可选；ZCode 数据根目录（其下有 `.zcode/v2/provider_config.json`），留空自动探测。 |
| `compactQuotaChip` | 默认关。界面字号调大到 15px 后底栏额度胶囊会被截断，打开它改用更紧凑的写法。 |
| `checkForUpdates` | 默认开。定期读 GitHub 上本项目的版本号，有新版本时提醒（见下文「检查更新」）。关掉后不发这个请求。 |

面板里的 `saveSettings` 只认清单里声明的键；空值表示清除；返回值不回显内容。命令行 `/usage` 与面板使用同一套来源识别。

## 检查更新

**只提醒，不安装。** ZCode 4.2.1 没有让插件自我更新的接口（能力表里没有更新插件、刷新市场的调用），插件也不去动自己所在的目录；安装永远走 ZCode 的「插件 → 更新」。这个功能只替用户省掉「发现出了新版本」这一步。

`scripts/update-check.mjs`：

- **查什么**：`GET https://raw.githubusercontent.com/hungry-tacoo/zcode-usage-meter/main/marketplace.json`，取主插件条目的 `version`。不带任何头和数据，不跟随重定向，8 秒超时。
- **版本比较**：`compareVersions()` 按数字逐段比较，支持 `v` 前缀和 prerelease（`1.2.0-beta.1` 排在 `1.2.0` 之前）；认不出的版本号当作「说不出新旧」，不提醒。
- **谁会查**：只有 `isPublishedInstall()` 为真时——从插件路径（`…/plugins/cache/<市场名>/<插件名>/<版本>/`）取出市场名，再到 `~/.zcode/cli/plugins/known_marketplaces.json` 里确认这个市场的来源是 GitHub 上的 `hungry-tacoo/zcode-usage-meter`。在仓库目录里直接运行的、从本地目录装的、用别人 fork 装的，都不查。
- **多久查一次**：启动 15 秒后查第一次（`firstUpdateCheckMs`；启动最忙的那一下不查），之后每 6 小时（`CHECK_INTERVAL_MS`）。到点之前刷新额度不会触发检查。并发调用共用同一次进行中的检查。
- **失败怎么办**：`check()` 永不抛错。没网、超时、证书校验失败、清单不是 JSON，一律返回 `null`（没有提醒），原因记在 `checker.lastError` 里，扩展端按「每种原因只写一次」写进日志：`Usage & Quota: could not check for updates (<原因>); update reminders stay off until a check succeeds`。

失败时对用户是安静的，所以从界面上分不出「没有新版本」和「根本没连上」——要确认功能是否在工作，看日志里有没有上面那一行。

**已知会在某些网络环境下失效**：如果本机的代理会重签 GitHub 的证书（一些企业网络、抓包工具、本机代理），ZCode 运行时里的 `fetch` 会报 `UNABLE_TO_VERIFY_LEAF_SIGNATURE`，检查永远失败。这时日志里会看到 `network (UNABLE_TO_VERIFY_LEAF_SIGNATURE)`。这是环境问题，插件不去绕过证书校验；解决办法是让 ZCode 进程使用系统信任的证书库（Node 的 `NODE_USE_SYSTEM_CA=1`，它不是关闭校验）。

## 数据与口径

- **只读**：usage 库 `~/.zcode/cli/db/db.sqlite`（每次读取单独开只读连接、读完即关）；额度接口只发 GET。不修改 ZCode 的任何文件。
- **轮数** = 已结束的轮（`turn_usage`）+ 晚于最后一轮的用户消息数（进行中 / 排队中的轮）。`turn_usage` 在轮次结束时才落库，单用它会恒少一轮。
- **步数** = 会话内已完成的主对话请求数（不含上下文压缩、标题生成等辅助请求）；面板与 `/usage` 的「本轮步数」同口径，进行中的那一步不计。
- **速率** = 输出 token ÷ 净生成耗时（不含首字等待）；短于 200ms 的请求不计速率。
- **缓存命中率** = 缓存读取 token ÷ 输入 token；本轮按本轮各段合计，会话按会话内全部已完成的主对话请求合计。
- **子代理** = 沿 `parent_id` 挂在当前会话下的 `subagent_child` 会话（嵌套的子代理也算；工作流子会话、fork 出的会话及其名下的子代理不算）。token 只算已完成的子代理请求。
- **额度百分比**为剩余比例；底栏胶囊与面板环形仪表都用「剩余」作主显示，环形仪表的环画「已用」。

## 隐私

- API Key 只在内存里发给对应厂商的接口；不写日志、不写入缓存文件、不在界面回显。
- 联网的只有两类请求：各厂商的额度 / 余额接口（见「席位与额度来源」），以及检查更新时对 GitHub `raw.githubusercontent.com` 的一个 GET（不带任何头和数据，可用 `checkForUpdates` 关掉）。
- 落盘的只有插件数据目录下的两个文件：`quota-cache.json`（最近一次成功的额度结果，用于重启后先显示旧值）和 `hidden-sources.json`（被隐藏的来源 id 列表）。
- Key 指纹是 Key 的 SHA-256 前 8 位，只用于区分席位：由它反推 Key 不可行，缓存与隐藏列表里出现的也只是这个后缀。

## 伴生插件

同一插件市场里的 `zcode-usage-tokens`（底栏 Token 胶囊 + Token 面板）和可选的 `zcode-usage-subagents`（子代理胶囊 + 面板）与本插件共用 `format.mjs` / `stats.mjs` / `db.mjs`（由 `scripts/sync-companion.mjs` 同步副本）。Token 面板用的是同一份页面，只显示 token 相关的内容（靠 `data-full` 隐藏其余部分）。

## 开发

- 运行测试：在仓库根目录 `node --test tests/*.test.mjs`（`node:test`，无依赖）。
- 改了主插件里与伴生插件共享的文件（`scripts/db.mjs`、`scripts/stats.mjs`、`scripts/format.mjs`、`dashboard/index.html`）后运行 `node scripts/sync-companion.mjs`；`tests/companion-sync.test.mjs` 会检查两边是否一致。
- 本地改了插件文件后要**完全退出并重启 ZCode**才生效：面板页面每次打开都读磁盘上的最新版，扩展模块（`extension.mjs`、`scripts/`）却只在启动时加载一次。

## License

MIT，见仓库根目录的 [LICENSE](../../LICENSE)。
