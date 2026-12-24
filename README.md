# zcode-usage-meter

ZCode 桌面端的用量与额度仪表。在输入框底栏常驻显示**当前席位的 GLM Coding Plan 剩余额度**「`🟢5h 62% 🟢周 91%`」，悬停看各窗口的剩余与重置时间，点击打开带环形仪表的面板，`/usage` 输出文字报告。同一来源下有多把 Key（多个席位）时逐个显示，支持 GLM 团队套餐、DeepSeek 余额与 OpenCode Go。需 ZCode ≥ 3.18.2（扩展 API 1.4.0）。

A usage and quota meter for ZCode Desktop. A chip in the composer shows the **remaining GLM Coding Plan quota of the current seat** (`🟢5h 62% 🟢wk 91%`); hover for each window's remaining quota and reset time, click for a dashboard with ring gauges, `/usage` for a text report. Handles several keys under one plan, GLM team plans, DeepSeek balance and OpenCode Go.

```
[🕐 🟢5h 62% 🟢周 91%]  [🗄 6.4M tok · 命中 99%]
[🤖 子代理 4 · 27.6M tok]  ← 可选，装了 zcode-usage-subagents 才有
```

## 为什么用它

- **不用离开对话就能看到额度还剩多少。** 5 小时窗口和本周窗口各一个彩点：剩余 ≤ 20% 变橙，≤ 5% 变红，一眼看出该不该换席位。
- **多个席位一起看。** ZCode 里每个配了明文 Key 的 provider 自动成为一个席位，各自一张卡片、各自查询，不用手动填任何配置。当前对话用的是哪个席位，排在最前并标「当前」。
- **该换席位时会提醒你。** 当前席位的某个窗口剩到 20% 以下，而另一个席位同一个窗口至少多剩 20 个百分点、并且能跑当前会话在用的模型时，悬停卡片和面板会提示换到哪个席位。
- **团队套餐直接可用。** 个人版接口回「不存在 coding plan」时自动改走团队版接口。
- **只读、不联网改东西。** 只读 ZCode 的用量库，额度接口只发 GET；Key 只在内存里发给对应厂商，不写日志、不写缓存文件、不在界面回显。
- **有新版本时提醒你。** 从本项目的 GitHub 市场安装的，插件会定期看一眼有没有新版本，有的话在面板和悬停卡片里提示。只提醒、不自动安装：安装走 ZCode 自己的「插件 → 更新」。

## 功能

### 额度胶囊（`zcode-usage-meter`）

显示当前会话所用席位的额度，每个窗口一个「彩点 + 窗口名 + 剩余百分比」。窗口按由短到长排（5 小时在前，周在后）；宿主给胶囊的文字区约 128px，放不下时依次去掉周窗口前的空格、去掉两个空格、只留周窗口的彩点和数字。当前 provider 没有额度接口（或还没查到额度）时，显示「轮数 · 步数 · 速率」：`16轮18步 · 82tok/s`。

### 悬停卡片

额度胶囊只显示当前席位的额度一行和一行引导：

```
5小时 剩余62% · 本周 剩余91%

点击打开用量面板 →
```

当前席位快用完、另一个席位值得换时，中间多一行建议：

```
5小时 剩余5% · 本周 剩余90%
↷ 建议换到 BigModel Coding Plan（5h 剩余 62%）

点击打开用量面板 →
```

### 建议换席位

ZCode 的扩展接口不允许插件替你切换会话的模型，所以这里只做提示，切换仍在输入框的模型选择器里手动完成。同时满足以下条件才提示：

- 当前席位最紧的窗口剩余 ≤ 20%；
- 同一额度来源下有另一个席位，在**同一个窗口**上至少多剩 20 个百分点；
- 那个席位能跑当前会话在用的模型；
- 两边的额度都是本次查询的新值（缓存值不参与判断）。

只比较同一来源下的席位：GLM Coding Plan 之间可以比，DeepSeek 余额和 GLM 额度不互相比较。

### 面板

点击胶囊或执行命令打开，从上到下：

1. **额度来源**：每个席位 / 每个来源一张卡片，当前席位置顶。GLM 窗口画成环形仪表（环画已用，中间是剩余百分比），DeepSeek 显示余额与充值 / 赠送拆分。卡片右上角「隐藏」，在额度来源底部可逐个或全部恢复。有「建议换席位」时，顶部显示一条提示。
2. **数据带**：对话轮数、生成速率、首字延迟。
3. **本轮**与**会话累计**：步数、输入 / 输出 / 缓存命中 / 思考 / 子代理 token、缓存命中率进度条、近期速率走势。
4. **手动配置**：默认折叠，通常不需要填。

### 伴生插件

- **Token 胶囊**（`zcode-usage-tokens`）：会话总 token 与缓存命中率，`6.4M tok · 命中 99%`，附只含 token 的面板。
- **子代理胶囊**（`zcode-usage-subagents`，可选）：Agent 工具派出的子会话个数与合计 token，没有子代理时不显示。

宿主规定每个插件在底栏只能放一个胶囊，所以 token 用量单独做成一个插件，两个一起装才有完整体验。

### `/usage`

当前会话的文字报告：轮数、速率、首字延迟、token、各席位的额度与重置时间。

## 安装

本仓库根目录即插件市场清单。

**桌面端**：插件市场 → 添加 → 添加插件市场 → 粘贴本仓库地址 → 在「个人」里找到「用量与额度 / Usage & Quota」→ 安装 → 完全退出并重启 ZCode。想要 Token 胶囊再把「Token 用量 / Token Usage」也装上。

**命令行**：

```bash
node <ZCode 安装目录>/resources/glm/zcode.cjs plugins marketplace add hungry-tacoo/zcode-usage-meter
```

从 zcode-usage-hub 换过来：本项目的插件名与它不同，ZCode 会把两者当成不同插件。先在插件市场里卸载旧的 `zcode-usage-hub`，再安装本项目的 `zcode-usage-meter`；旧的额度缓存与「已隐藏卡片」记录不会沿用。

### 更新

插件市场 → 找到「用量与额度」→ 更新 → 完全退出并重启 ZCode。

从本项目的 GitHub 市场安装时，插件会自己发现新版本：启动 15 秒后查第一次，之后每 6 小时一次。有新版本时，面板标题旁显示「有新版本 x.y.z」，悬停卡片里也有一行。**插件不会自己安装任何东西**，ZCode 也没有开放让插件自我更新的接口，更新永远由你在插件市场里点。

- 只读 GitHub 上的 `marketplace.json`，一个不带任何数据的 GET 请求。
- 从本地目录安装的、或者用的是别人 fork 的版本，不会去查（不打扰你，也不会拿着别人 fork 的版本号来比较）。
- 查不到就跳过：没网、超时、GitHub 连不上，都不报错、不影响任何功能。失败原因只写进 ZCode 的日志。
- 不想要这个功能：在 设置 → 插件 → zcode-usage-meter 里关掉「检查插件更新（只提醒）」，关掉后一个请求都不发。

## 配置

通常不需要配置。插件启动时读取 ZCode 的 `~/.zcode/v2/provider_config.json`（或数据根目录下的），把里面所有带明文 API Key 的 provider 自动识别为席位。

设置 → 插件 → zcode-usage-meter：

| 键 | 说明 |
|---|---|
| `bigmodelApiKey` | 可选。只在自动读取失败（用 OAuth 账号登录、凭据是加密的）或想额外查一把 Key 时填写；填的 Key 作为一个席位与自动读取的并列。国内站 open.bigmodel.cn 与国际站 api.z.ai 均可 |
| `deepseekApiKey` / `opencodeGoApiKey` | 可选；默认自动读取 |
| `dataRoot` | 可选；ZCode 数据根目录，留空自动探测 |
| `compactQuotaChip` | 默认关。界面字号调大到 15px 后额度胶囊会被截断，打开它改用更紧凑的写法 |
| `checkForUpdates` | 默认开。定期读 GitHub 上本项目的版本号，有新版本时在面板和悬停卡片里提醒（只提醒，不安装）。关掉后不发这个请求 |

伴生插件 `zcode-usage-tokens` 只有一个开关 `includeSubagents`（默认关）：打开后 Token 胶囊与 Token 面板的会话数字把子代理的 token 一并计入。`zcode-usage-subagents` 没有配置。

## 额度来源

| 来源 | 接口与口径 |
|---|---|
| GLM Coding Plan | `GET /api/monitor/usage/quota/limit`（国内站 `open.bigmodel.cn`，国际站 `api.z.ai`）。每个配置了明文 Key 的 BigModel provider 是一条独立席位 |
| GLM 团队套餐 | 个人版接口回「当前用户不存在coding plan」时自动回退：`GET /api/biz/customer/getCustomerInfo` 找 `projectType=2` 的团队项目，再带 `bigmodel-organization` / `bigmodel-project` 两个请求头查 `?type=2`。找到的项目在内存里记 30 分钟 |
| DeepSeek | `GET https://api.deepseek.com/user/balance`，显示余额及充值 / 赠送拆分 |
| OpenCode Go | `GET https://opencode.ai/zen/go/v1/usage`，滚动 / 周 / 月窗口 |

任何来源失败都只降级显示（回退上次成功值并标「缓存值」），不影响其他来源与 ZCode 本身。同一来源下有多把 Key 时，结果按「来源 id @ Key 指纹」区分（如 `glm-plan@1a2b3c4d`）；指纹是 Key 的 SHA-256 前 8 位，只用于区分席位，由它反推 Key 不可行。

## 开发

无依赖，Node ≥ 22.13（内置 `node:sqlite`）：

```bash
npm test          # 即 node --test tests/*.test.mjs，临时 SQLite 夹具，不读真实数据
npm run sync      # 把主插件的 scripts/db.mjs、stats.mjs、format.mjs 与 dashboard/index.html 同步到两个伴生插件
```

改了插件文件后要完全退出并重启 ZCode 才生效：面板页面每次打开都读磁盘上的最新版，扩展模块只在启动时加载一次。

更多细节见 [plugins/zcode-usage-meter/README.md](plugins/zcode-usage-meter/README.md)、[plugins/zcode-usage-tokens/README.md](plugins/zcode-usage-tokens/README.md) 与 [plugins/zcode-usage-subagents/README.md](plugins/zcode-usage-subagents/README.md)。

## 更新记录

- **1.2.0**：新增「有新版本提醒」——从本项目的 GitHub 市场安装的，插件启动 15 秒后、之后每 6 小时看一眼有没有新版本，有就在面板标题旁和悬停卡片里提示。只提醒、不自动安装（ZCode 也没有开放让插件自我更新的接口），更新在 设置 → 插件 里点。只发一个不带数据的 GET 请求；没网或 GitHub 连不上时安静跳过，原因写进日志；本地目录安装的和别人 fork 的不查。新增开关 `checkForUpdates`（默认开），关掉后不发请求。
- **1.1.0**：新增「建议换席位」——当前席位的某个窗口剩到 20% 以下，而另一个席位能接得住时，悬停卡片和面板提示换到哪个席位（切换仍在模型选择器里手动完成）。修复一处从上游继承的问题：读取会话所选模型的调用入参形状不对，从第一天起就在失败，只能靠生成事件兜底——现在打开一个已有会话、还没开始生成时也能立刻显示正确的席位。窄面板下两个仪表的说明文字不再撞在一起。
- **1.0.0**：首个以本名发布的版本。底栏胶囊显示当前席位的额度 `🟢5h 62% 🟢周 91%`，没有额度时退回「轮数 · 步数 · tok/s」；悬停卡片只留额度一行；面板重新设计（额度置顶 + 环形仪表、数据带、本轮 / 会话累计数据块、隐藏 / 恢复卡片），数据不变时不重建界面，状态条写明失败原因；同一来源支持多把 Key（多席位）与 GLM 团队套餐，DeepSeek 显示为余额卡片；新增开关 `compactQuotaChip`。伴生插件 `zcode-usage-tokens` 的面板换成同一套布局；`zcode-usage-subagents` 同步了共享代码。

## License

MIT，见 [LICENSE](LICENSE)。

## 致谢

本项目基于 [noobxiaomeng/zcode-usage-hub](https://github.com/noobxiaomeng/zcode-usage-hub)（MIT）修改，原项目的版权声明与许可予以保留（见 [LICENSE](LICENSE)）。

- 来自原项目的部分：用量统计（轮数、步数、速率、token、缓存命中率）、Token 与子代理伴生插件的主体、胶囊文案的宽度控制。
- 本项目的修改：底栏额度胶囊（当前席位的 GLM Coding Plan 剩余额度）、重新设计的面板（环形仪表、隐藏 / 恢复卡片）、同一来源下的多席位、GLM 团队套餐回退、DeepSeek 余额卡片，以及相应的测试。

GLM 团队套餐的查询方法参考了 [stablyai/orca](https://github.com/stablyai/orca)。
