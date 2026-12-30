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
- 有「建议换席位」时（见下文）胶囊换一种写法：只留卡住人的那个窗口，后面用文字接「换到 席位名」（`🟠5h 12% 换到团队`；英文 `🟠5h 12% → Team B`）。不用箭头符号——`↷` 之类没人看得懂。席位名放不下时先逐个词往后截（`BigModel Coding Plan 2` → `BigModel Coding…` → `BigModel…`；不带空格的长名字截到 4 个字），同时可以去掉窗口名来保住席位名；「换到」放不下就换成更短的「换」（`🟠12% 换 BigModel…`），实在放不下只剩「换席位」（英文只剩箭头）。
- 某个窗口已经用完（剩余不到 0.5%）时，胶囊只显示它：`🔴周 0%`，24 小时内重置的再带倒计时（`🔴周 0% ↻4h`）。GLM Coding Plan 的 5 小时额度和每周额度同时生效，一个用完整个席位就用不了，这时并排显示「🟢5h 100%」只会让人误会。有「建议换席位」时建议优先（它的窗口本来就是用完的那个）。
- 积分存量（不按周期重置的额度，窗口带 `stock: true`，如 WorkBuddy 的加量积分）：没有「占周期的百分之几」可言——总量是把规则不同的池子加起来的——胶囊直接写还剩多少：`326.79 积分`（英文 `326.79 credits`），不带彩点。存量没有数量（网关没给 `amount` / `limit`）时退回百分比。
- 余额类来源（结果 `kind: "balance"`：DeepSeek、阿里云百炼）：胶囊直接写 `display`——`¥0.87`，百炼有代金券时是 `代金券 ¥268.93`（`balanceStatusText`）。平时不带彩点；级别由 `balanceLevel(balanceAmount(result), 提醒线)` 算：余额为 0 永远是 `empty`（🔴），余额 ≤ 提醒线是 `low`（🟠），其余不带。`balanceAmount` 取的是大字上的那个金额——有代金券时是 `balance.voucher`（百炼账号现金为 0 不算用完），否则 `balance.total`。放不下时先去掉「代金券 / Voucher」保住彩点，最后才去掉彩点。
- 宿主的胶囊只画图标和一段文字：`badge` 字段在 `composer.status` 上不渲染，`notifications.show` 又只在窗口位于后台时才显示系统通知（还要单独授权），所以另外两件事也靠换这句话来提醒——发现新版本的一分钟里显示「↑ 新版本 x.y.z」，在面板里点过「更新」之后显示「已更新 重启生效」。有「建议换席位」时优先显示它。
- 最紧的窗口剩到 20% 以下、并且 24 小时内会重置时，带上距重置还有多久：`🔴5h 0% ↻42m`（更久才重置的不带：为一个五天后的倒计时挤掉另一个窗口不值得）（`↻` 的宽度实测 9px、`→` 12px，都记在 `chipWidth` 的实测表里）。带倒计时的写法排在候选最前面、由宽到窄：带着另一个窗口（完整 → 只留彩点和数字）→ 去掉倒计时前的空格再带一次另一个窗口 → 只剩倒计时这个窗口（带窗口名 → 只有彩点和数字）→ 都放不下就退回普通写法。有「建议换席位」时不带倒计时（建议优先）。

## 悬停卡片

额度一行、各窗口的重置时间一行（`↻ 重置 5h 1h24m 后 · 周 2d 3h 后`，没有重置时间的窗口不写）和一行引导；可选的行依次是「建议换席位」「有新版本 / 已更新待重启」。

- 不显示来源名（当前席位只有一个），不显示轮次、速率、首字延迟——这些在面板里看。
- 没有额度来源时显示「额度 —」；查询失败时显示原因（如「GLM Coding Plan 查询失败(parse)」、阿里云的「阿里云百炼 查询失败(NoPermission)」）；使用旧缓存值时带 `*` 与图例。
- 上限 200 字符（宿主 strict 校验）。放不下时先去新版本行、再去建议行、再去备注、再去 stale 图例，最后截断额度行（额度数字始终保留）。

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
   - 每个席位 / 每个来源一张卡片，当前对话所在的席位排在最前并标「当前」；其余保持配置顺序，不按用量排序，避免每次刷新卡片来回跳。多账号来源（magpie）里同一个上游的账号并排在一张卡片里（按 `result.upstream` 分组）：标题是上游名，卡里每个账号一格（`.accounts` 是自动换行的网格，每格最窄 96px——两个账号在 300px 宽的面板里也并排；标 `result.account`，当前账号排第一并标「当前」）；一个上游只有一个账号时不并，卡片照旧（标题是「上游 · 账号」）。并起来的卡片点「隐藏」是整张卡（卡里每个账号都隐藏），底部恢复栏仍按账号逐个列出。
   - GLM Coding Plan 卡片：每个窗口一个环形仪表，环画的是**已用**比例，中间大字是剩余百分比；充足绿色、≤ 20% 橙色、≤ 5% 红色；环下写窗口名与重置倒计时，再下面一行写还剩多少积分（`6,217 / 35,000 积分`，来自窗口的 `remaining` / `total` / `unit`，来源没给数字就不写）。说明贴着仪表底部（`.cap { margin-top: auto }`），同一张卡里两个仪表的说明在同一水平线上；换行用 `text-wrap: balance` + `word-break: keep-all`，不把「积分」两个字拆开。
   - 瓶颈说明（`.binding`）：某个窗口已经用完（圆环上显示「0%」，即剩余不到 0.05%；剩 0.4% 时圆环显示 0.4%，不算用完，也不写这句）、别的窗口还有时，仪表下用警示色写一句：「「本周」已用完（5d 4h 后重置）：在那之前，「5小时」的额度也用不上。」两个上限同时生效，卡住这个席位的是用完的那个——不说清楚会让人以为是显示错了（本周 0% 时 5 小时窗口照样显示 100%）。用完的窗口都没有重置时间时不写括号里那半句。
   - 余额类来源（DeepSeek、阿里云百炼）：余额大字 + 拆分小字（DeepSeek 是「充值 / 赠送」，百炼是「现金 / 信控 / 代金券到期日 / 今日 / 本月消费」；有代金券时大字是代金券余额）。拆分按「·」切开，每一项是一块不拆开的 `.part`，窄面板里在项与项之间换行。`result.balance.spend.models` 存在时（百炼的账单带模型名），下面多一行「今日按模型：…」，最多的三个，其余合并计数；拆不出模型名的写「其它」。余额大字平时是表示余额的绿色；扩展端按用户的提醒线给结果带上 `level`——`low`（余额 ≤ 提醒线）变橙、`empty`（余额为 0）变红，大字的 `title` 写明原因；有代金券时看的是代金券余额（`balanceAmount()`），现金为 0 不算用完。
   - GLM 席位卡片标题旁的短标签（`.tag.peak` / `.tag.offpeak`）：写现在是「全价」还是「5 折」。GLM Coding Plan 的高峰时段是每周一至周五 14:00–18:00（北京时间），此时按全价扣积分，其余时段按 5 折，个人版与团队版相同（`isGlmPeak()` 按 UTC+8 算，不看本机时区；扩展端在 `quota` 工具的 `glmPeak` 里给出，旧版扩展没有这个字段时不标）。规则全文在标签的 `title` 里。
   - 「没显示出来的 provider」（`#unlisted`）：扩展端的 `quota` 工具带回 `unlisted`——ZCode 里配置过、却没有卡片的 provider 及原因（`unlistedProviders()`，见「席位与额度来源」）。原因有五种：`local-gateway`（本地地址上的网关，带上地址）、`no-source`（没有对应的额度接口）、`no-key`、`encrypted-key`（Key 是 `enc:` 加密的，插件读不到）、`needs-access-key`（成对凭证的来源还没填）；认不出的原因按 `no-source` 显示。只有 `needs-access-key` 带一个可展开的「怎么做」（三步）。名字和 id 相同（用户没另外起名）时只写一遍。这一段不依赖有没有卡片：只配了本地网关时也要能说明原因。
   - 积分存量卡片（窗口带 `stock: true`，如 WorkBuddy）：这类额度要的是数量，不是百分比。不画圆环，大字写剩余数量（`.money.stock`，普通的文字色——没有「占周期的百分之几」就不拿颜色暗示好坏），说明一行写「积分 · 今日已用 4.06」，虚线下面是各个池子（复用池子行）。悬停大字看总数（「共 326.79 / 3,100 积分」）。在账号格子里大字和说明上下排、居中。存量没有数量时退回圆环；按周期重置的额度（GLM、Trae）不受影响。
   - 合计之下的各个池子（`result.pools`，目前只有 magpie 账号给，如 WorkBuddy 的基础积分、加量积分）：一个池子一行（`.pool`），「池子名 剩余 / 总量」+ 各自的重置或到期，项与项之间用逗号，分隔逗号并进前一块的末尾——窄格里换行只会断在逗号后面。快到期（`expiringSoon`）的那一项用警示色。来源只给了一句话的拆分（`result.breakdown[language]`）时，按「·」切开写成一行作为兜底；界面不从说明里拆句子。
   - 今日已用（`result.todayUsed`，网关按天记了用量的来源才有）：仪表下写「今日已用 4.06 积分」。
   - 读数的时间（`.freshness`）：经 magpie 的账号带 `readAt`（网关替上游读的时间）。超过 10 分钟就在卡片底部写「magpie 55 分钟前读取」（一小时以上写「1 小时前读取」；并排的卡片只写一次，不在每个账号格子里重复）。网关什么时候重新读由它自己安排，观察到过一小时以上不更新；GLM、DeepSeek、百炼是插件自己查的，没有这个字段。**magpie 只在有人问的时候才读上游**（2026-12-30 查证：它的窗口开着、托盘显示了用量、或命令行执行 `magpie quota` 时；`refreshEvery` 是供应商模型列表的刷新周期，与额度无关，设置里也没有暴露额度读取节奏的选项）。想让数字常新，打开 magpie 自己的额度提醒 `magpie quota alert 80 --balance 5`：之后它每 5 分钟在后台读一遍（实测 21:48:10 → 21:53:10），到阈值时发一次通知；`magpie quota alert off` 关掉。插件只发 GET 要一份现成的读数，不替它触发读取（网关有 `POST /v1/magpie/quotas/refresh`，故意不用）。
   - 标题栏写当前会话的席位名和模型（`snapshot` 工具的 `seat` / `model`），都不知道时才退回会话 id（伴生插件的快照没有这两项）。悬停仍能看到完整的会话 id。
   - 来源查询失败时按错误码配一句能照着做的话，原码留在括号里（`lookupFailure()`）：例如 `查询失败：Key 无效或没有权限，到 ZCode 的 provider 设置里检查（http-401）`。认不出的只写「查询失败（原码）」。与悬停卡片、`/usage` 是同一套说法（`format.mjs` 的 `failureText()`）。来源自己给了一句话原因的（`result.message`，如 magpie 读不出某个账号）：照它说的写，不套错误码。
   - 卡片右上角「隐藏」：把卡片从面板上收起，在额度来源底部「已隐藏」一行里可逐个或全部恢复。隐藏只影响面板卡片，不影响底栏胶囊与悬停卡片；记录存在插件数据目录的 `hidden-sources.json`，按来源实例 id 记。
   - 标题旁的更新控件（`#updateTag`，一个按钮）：有新版本时是「更新到 x.y.z」，点了调用扩展端的 `update` 工具（见下文「检查更新与一键更新」）；更新中显示「正在更新…」；成功后显示「已更新到 x.y.z」并提示重启；失败时按钮上写明 ZCode 给的原因，再点一次重试。
   - 标题旁的「重新读取 Key」（`#reloadKeys`，一个按钮）：在 ZCode 里换了 Key 之后点一下，调用扩展端的 `reloadKeys` 工具立刻重读 provider 配置并刷新额度。结果写在状态条上并停留 8 秒（「已重新读取：已换成新的 Key · 5 个来源」/「…Key 没有变化」），失败原因同样停留；工具不存在（面板页面已是新版、扩展模块还是旧的）提示重启。扩展端自己发现 Key 变了并重新读取时（`quota` 工具的 `keysChangedAt`），状态条上说一声「检测到 ZCode 里的 Key 有变化，已自动重新读取」，每次变化只说一次，超过 5 分钟的旧事不翻。Token 面板（伴生插件）里不显示这个按钮（`data-full`）。
2. **数据带**：对话轮数、生成速率（tok/s）、首字延迟，三项一行。
3. **本轮**：本轮步数与状态、峰值 / 均速、本轮耗时；输入 / 输出 / 缓存命中三行（带色标）；本轮缓存命中率进度条；近期速率走势柱。
4. **会话累计**：步数、合计；输入 / 输出 / 缓存命中 / 思考 / 子代理行；会话缓存命中率进度条；走势柱。
5. **手动配置**：默认折叠。通常不需要填——插件自动读取 ZCode 里已配置的 Key。

面板每 2 秒读一次数据，数据和上一次相同时不重建界面（否则鼠标正要点「隐藏」时按钮会被换掉）。状态条会写明失败原因：插件更新后没重启（「插件已更新：请完全退出并重启 ZCode 后再试」）、工具被扩展端拒绝的原因、没连上。

## 席位与额度来源

插件启动时读取 ZCode 的 `~/.zcode/v2/provider_config.json`（或数据根目录下的），把里面**所有带明文 API Key 的 provider** 按 `templateId` / `baseUrl` / `providerId` 归类到额度来源。**每个 provider 规则里的每把明文 Key 是一个席位**（同一把 Key 配在多个 provider 上只算一个），id 为「来源 id @ Key 指纹」，标签用规则里的 provider 名。

**换了 Key 不用重启。** ZCode 的扩展接口没有「provider 配置变了」的事件，所以扩展端在每轮刷新（`tick()`，20 秒一次）前对一次这个文件（`readRules()`）：先比文件的修改时间和大小，变了才重新读一遍，再比较规则内容（providerId、名字、Key、baseUrl；只在内存里比，不写日志、不落盘）。规则真的变了才重新配置额度来源并刷新——换了 Key 的席位换了实例 id（指纹变了），之后的请求带的就是新 Key。ZCode 自己也会时不时改写这个文件，规则没变就不算变化。启动时的第一次读取只算「载入」，不算「变化」；插件自身的设置变化（`settings.onDidChange`）另走一条路：加一个修订号，下一轮 `configure()` 必然重新配置。面板的 `reloadKeys` 工具则是不管文件有没有变都立刻重读（`configure({ force: true })`）并刷新一轮。

| 来源 | 接口与口径 |
|---|---|
| GLM Coding Plan | `GET /api/monitor/usage/quota/limit`（国内站 `open.bigmodel.cn`，国际站 `api.z.ai`，按各 provider 规则里的地址选择）。 |
| GLM 团队套餐 | 个人版接口回「当前用户不存在coding plan」时自动回退：`GET /api/biz/customer/getCustomerInfo` 找 `projectType=2` 的团队项目，再带 `bigmodel-organization` / `bigmodel-project` 两个请求头查 `GET /api/monitor/usage/quota/limit?type=2`。找到的项目在内存里记 30 分钟，期间每次刷新只查一次团队版。 |
| DeepSeek | `GET https://api.deepseek.com/user/balance`，显示余额（优先人民币）及充值 / 赠送拆分。 |
| 阿里云百炼 | 费用中心四个接口，均为 `GET https://business.aliyuncs.com/`（BssOpenApi 2017-12-14，RPC 风格、HMAC-SHA1 签名）：`QueryAccountBalance`（账户余额 = 现金 + 信控）、`QueryCashCoupons`（代金券）、`QueryInstanceBill`（当天的实例账单，`Granularity=DAILY` + `BillingDate`）与 `QueryBillOverview`（当月总览）。有生效中的代金券时以代金券余额为主数字，拆分里写现金、信控、张数与最近到期日（30 天内到期写明还剩几天）——学生代金券不记在「余额」里，只报余额会显示 ¥0.00。消费 = 应付 = 原价 − 优惠（`PretaxGrossAmount − InvoiceDiscount`），只算百炼的产品（`ProductCode` 以 `sfm` 开头）；今日消费按模型拆开，模型名取自账单项 `InstanceID`（分号分隔的第 3 段），拆不出的记到 `model: null`。账期与「今天」按北京时间算；一页最多 300 条，超出时标 `truncated`。查询成功而当天还没有账单时 `today` 是 0；账单查询失败（如子账号没有权限）或返回里没有账单列表时是 null，显示成「—」而不是 ¥0.00。认的是 providerId / templateId 里的 `alibaba` / `aliyun` / `dashscope` / `bailian` / `model-studio`，或 `dashscope(.aliyuncs.com / -intl)` 上的 baseUrl。 |
| OpenCode Go | `GET https://opencode.ai/zen/go/v1/usage`，滚动 / 周 / 月窗口。 |
| magpie 网关 | `GET <网关地址>/v1/magpie/quotas/cards`（网关地址取 ZCode 里这个 provider 的 baseUrl，默认 `http://127.0.0.1:3425`；回环地址上不校验 key，ZCode 配的那把网关 key 照样带上；旧版网关没有这个接口、回 404 时退回 `/v1/magpie/quotas`，即命令行 `magpie quota --json` 的那个，只是少了每日用量）。响应是 `{ data: [ { provider, name, plan, user, windows: [ { name, used, remaining, resetsAt?, amount?, limit?, unit, aside?, runsOutAt?, runsOut? } ], daily?, moreDaily?, readAt?, lastServedAt?, error? } ] }`：`used` / `remaining` 是百分比，`amount` / `limit` 是已用量 / 总量，`resetsAt` 是这个窗口到点会重置，`runsOutAt` / `runsOut` 是最早一批到期的积分的时间与数量（不重置的额度才有），`daily` / `moreDaily` 是按窗口记的每日用量。`aside` 的窗口是合计之下的各个池子：池子各写一行（`pools`，见「面板」）；合计只有在每个池子都会重置时才带重置时间，否则窗口标 `stock: true`——积分存量，面板用大字写剩余数量而不是百分比圆环，胶囊写数量。`daily` 取合计窗口那一行写成 `todayUsed`。认的是 providerId / templateId 里的 `magpie`。这是一个**多账号来源**（见「数据与口径」）。 |

**WorkBuddy 的积分机制**（2026-12-30 查证：magpie 的 WorkBuddy 插件说明 + WorkBuddy 桌面客户端 5.13.2 自带的用量页文案）：积分是几个规则不同的池子。`plan_base`「套餐基础积分」随套餐周期重置（免费版每月 500，月底刷新）；`plan_bonus`「套餐赠送积分」、`addon`「购买积分」（购买后 1 个月内有效）、`benefit`「平台奖励积分」不重置，每个包各自到期。magpie 把后三类合成一个「Extra credits」窗口：没有 `resetsAt`，带 `runsOutAt` / `runsOut`。所以合计「Total credits」并不整体重置——它的 `resetsAt` 只是基础积分那一部分的。也因此这种账号按「积分存量」显示（`isStock()`）：百分比没有意义，面板用大字写剩余数量，胶囊写 `326.79 积分`；数字太长（上万、带小数）时大字缩小字号。只有一个窗口时，没有重置时间、并且有到期日或名字是 extra / top-up / bonus / reward 的才算存量；拿不准的照旧当周期额度。池子的两句时间各有一个不说的情况：有重置时间但已经过了的（如每月 1 号凌晨网关的缓存还没刷新）只写数量，不写「不重置」——那是这一刻说不出「多久后重置」，不是不重置；到期数量是 0 的不写到期那半句。

- 每个席位各自缓存（GLM 60 秒、DeepSeek 30 秒、阿里云 2 分钟、OpenCode Go 5 分钟、magpie 账号 60 秒）、各自合并并发请求；查询失败时回退该席位的上次成功值并标「缓存值」。
- **多账号来源**（`provider.multi`，目前只有 magpie）：ZCode 里的一条 provider 规则建一个「种子」实例（id 就是来源 id，没配 key 也建），它那一次请求带回全部账号；额度服务按账号建「视图」实例（id 为「来源 id @ 账号指纹」，指纹取「上游 provider / 账号名」），视图不发请求，各从同一份响应里取自己那个账号。账号在网关里退出登录，视图跟着删；新账号自动出现；视图按响应里的顺序排。种子自己不出结果——网关连不上、而且从没拿到过账号时，才留下种子自己的失败结果（`gateway-unreachable`）。网关后来连不上但以前拿到过账号：卡片留着用旧值并标 stale。视图的 `providerId` 是空的，所以「建议换席位」不会拿它们做候选（网关自己会换账号）；`current()` 对多账号来源另有一套：按会话模型的前缀（`workbuddy/glm-5.3` → `workbuddy`）挑账号，同一个上游有多个账号时取 `lastServedAt` 最新的。magpie 读不出某个账号时给的是一句话（`error`），结果记成 `error: "source-error"` + `message`，界面照它说的写。
- 手动填在设置里的 Key 作为一个席位与自动读取的并列，沿用来源本身的 id；和自动读取的某把 Key 相同时合并。
- **凭证成对的来源**（阿里云，`credentialKeys: ["aliyunAccessKeyId", "aliyunAccessKeySecret"]`）只认插件设置里填的那一对：百炼的模型 Key 查不了余额，所以 provider 规则里的 Key 既不当实例、也不发请求。两项都填了才建实例，AccessKey ID 充当实例的 key（算指纹用），Secret 单独记在内存里、发请求时才交给 provider。阿里云返回的错误码（`InvalidAccessKeyId.NotFound`、`NoPermission`、`NotApplicable`…）原样放进结果的 `error`，面板与悬停卡片据此提示是凭证、权限还是账号类型的问题。`fetchJson` 先查余额，再并行查代金券与两个账单：余额失败才算失败，其余任何一个查不到（如子账号没有 `bss:DescribeCoupons` 权限）都不影响余额。签名实现与阿里云「签名机制」文档里的公开示例逐字一致（`signRequest()`，测试里有那组向量）。
- **来源诊断**（`unlistedProviders(rules, service, { current })`）：列出配置过却没有卡片的 provider 及原因。已经有卡片的不列——配了明文 Key 的席位、填了凭证的成对来源。多账号来源（magpie）不需要 key，网关在运行就有卡片，不列；其余按情况给 `local-gateway`（baseUrl 在 127.0.0.1 / localhost / 0.0.0.0 / ::1 上、又不是 magpie 的网关，带上去掉端口的主机名）、`no-source`（没有任何额度来源认它）、`no-key`、`encrypted-key`（规则上的 `keyState` 是 `encrypted`；`loadProviderRules` 给每条规则记了 `keyState`：`plain` / `encrypted` / `none`）、`needs-access-key`。当前会话正在用的 provider 标 `current: true`。
- 旧版缓存（不带指纹的来源 id）在该来源只有一个席位时被沿用为该席位的历史值。
- 面板的 `setHidden` 只认当前存在的席位；席位被删或换了 Key 后留下的旧隐藏记录，在下一次改动时清掉。面板的 `reloadKeys`（见「换了 Key 不用重启」）返回 `{ reloaded, changed, sources }`；`quota` 工具另外带 `keysChangedAt`（最近一次自动发现规则变化的时间，从没变过是 `null`）。

## 设置

| 键 | 说明 |
|---|---|
| `bigmodelApiKey` | 可选。默认自动读取 ZCode 里 BigModel / z.ai provider 的明文 Key。只在自动读取失败（例如用 OAuth 账号登录、凭据是加密的 `enc:`）或想额外查一把 Key 时才需要填。 |
| `deepseekApiKey` / `opencodeGoApiKey` | 可选；默认自动读取。 |
| `aliyunAccessKeyId` / `aliyunAccessKeySecret` | 可选。阿里云百炼的账户余额靠这对 AccessKey 查询（建议一个只有 `AliyunBSSReadOnlyAccess` 权限的 RAM 子账号，不要用主账号的 AccessKey）。Secret 只在本机算签名，不随请求发出。 |
| `dataRoot` | 可选；ZCode 数据根目录（其下有 `.zcode/v2/provider_config.json`），留空自动探测。 |
| `compactQuotaChip` | 默认关。界面字号调大到 15px 后底栏额度胶囊会被截断，打开它改用更紧凑的写法。 |
| `lowBalance` | 默认 5。余额类来源的余额降到这个数及以下时，胶囊的余额前带 🟠、面板里的大字变橙；余额为 0 始终是 🔴。按来源自己的货币单位计（百炼有代金券时看的是代金券余额）。填 0 = 不设提醒线。宿主不一定把清单里的默认值写进设置，扩展端在没设或不是数字时自己也按 5 算（`LOW_BALANCE_DEFAULT`，测试里对着 `plugin.json` 的 `default` 校验）。 |
| `checkForUpdates` | 默认开。定期读 GitHub 上本项目的版本号，有新版本时提醒并在面板里给一个「更新」按钮（见下文）。关掉后不发这个请求，按钮也不再出现。 |

面板里的 `saveSettings` 只认清单里声明的键；空值表示清除；返回值不回显内容。命令行 `/usage` 与面板使用同一套来源识别；它读设置时同时读 `~/.zcode/cli/config.json` 的 `plugins.options` 和 `~/.zcode/cli/plugin-secrets.json`（标了 `sensitive` 的 Key 存在这里），插件 id 带不带市场后缀都认。

## 检查更新与一键更新

ZCode 4.2.1 的扩展接口里没有「更新插件」的调用（能力表里没有更新插件、刷新市场的调用），所以分两步：**检查**由插件自己发一个 GET 完成，**安装**由面板里的按钮触发、交给 ZCode 自带的命令行去做。不点按钮，什么都不会安装。

`scripts/update-check.mjs`（检查，只读）：

- **查什么**：`GET https://raw.githubusercontent.com/hungry-tacoo/zcode-usage-meter/main/marketplace.json`，取主插件条目的 `version`。不带任何头和数据，不跟随重定向，8 秒超时。
- **版本比较**：`compareVersions()` 按数字逐段比较，支持 `v` 前缀和 prerelease（`1.2.0-beta.1` 排在 `1.2.0` 之前）；认不出的版本号当作「说不出新旧」，不提醒。
- **谁会查**：只有 `isPublishedInstall()` 为真时——从插件路径（`…/plugins/cache/<市场名>/<插件名>/<版本>/`）取出市场名，再到 `~/.zcode/cli/plugins/known_marketplaces.json` 里确认这个市场的来源是 GitHub 上的 `hungry-tacoo/zcode-usage-meter`。在仓库目录里直接运行的、从本地目录装的、用别人 fork 装的，都不查。
- **多久查一次**：启动 5 秒后查第一次（`firstUpdateCheckMs`；启动最忙的那一下不查），之后每 6 小时（`CHECK_INTERVAL_MS`）。到点之前刷新额度不会触发检查。并发调用共用同一次进行中的检查。
- **失败怎么办**：`check()` 永不抛错。没网、超时、证书校验失败、清单不是 JSON，一律返回 `null`（没有提醒），原因记在 `checker.lastError` 里，扩展端按「每种原因只写一次」写进日志：`Usage & Quota: could not check for updates (<原因>); update reminders stay off until a check succeeds`。

失败时对用户是安静的，所以从界面上分不出「没有新版本」和「根本没连上」——要确认功能是否在工作，看日志里有没有上面那一行。

**已知会在某些网络环境下失效**：如果本机的代理会重签 GitHub 的证书（一些企业网络、抓包工具、本机代理），ZCode 运行时里的 `fetch` 会报 `UNABLE_TO_VERIFY_LEAF_SIGNATURE`，检查永远失败。这时日志里会看到 `network (UNABLE_TO_VERIFY_LEAF_SIGNATURE)`。这是环境问题，插件不去绕过证书校验；解决办法是让 ZCode 进程使用系统信任的证书库（Node 的 `NODE_USE_SYSTEM_CA=1`，它不是关闭校验）。

`scripts/self-update.mjs`（安装，只在点了按钮时跑）：

- **做什么**：用 ZCode 的可执行文件当 Node（环境变量 `ELECTRON_RUN_AS_NODE=1`，和 ZCode 自己启动 app-server 的方式一样），运行 ZCode 自带的命令行 `<ZCode 安装目录>/resources/glm/zcode.cjs plugins update zcode-usage-meter@<市场名> --json`。这与「设置 → 插件」里的更新是同一套逻辑：下载、校验、替换都由 ZCode 完成，插件不下载、不改自己所在目录里的文件。
- **结果**：`resultOf()` 把 `--json` 输出解析成 `{ ok, version, previousVersion, changed }` 或 `{ ok: false, error, detail }`。`error` 是 `failed`（ZCode 报告失败，`detail` 带诊断里的「代码：说明」，最多两条、240 字符）/ `no-output` / `spawn` / `timeout`（5 分钟）/ `cli-not-found`。`run()` 永不抛错，并发调用共用同一次。
- **扩展端**：视图工具 `update` 只在 `isPublishedInstall()` 为真时执行；成功后记下 `updatedTo`、清掉 `updateTo`，之后不再检查更新（运行的还是旧版本号，再查只会又报同一个版本），悬停卡片与面板改成「已更新，重启生效」，直到重启 ZCode。失败时提醒保留，可以再点。
- **为什么要重启**：新旧版本目录并存，重启之前扩展模块一直是旧版；CLI 自己的输出也写着 `Restart zcode to apply`。
- 2026-12-24 在 ZCode 4.2.1 上实测：`ZCode.exe zcode.cjs plugins update zcode-usage-meter --json` 返回 `{ ok: true, version: "1.2.0", previousVersion: "1.2.0" }`；子进程环境里需要 `NODE_USE_SYSTEM_CA=1` 才能通过会重签证书的代理拉到 GitHub 归档。

## 数据与口径

- **只读**：usage 库 `~/.zcode/cli/db/db.sqlite`（每次读取单独开只读连接、读完即关）；额度接口只发 GET。插件自己不修改 ZCode 的任何文件——唯一会改动本机的是面板里的「更新」按钮，它让 ZCode 自己的更新命令去替换插件目录。
- **轮数** = 已结束的轮（`turn_usage`）+ 晚于最后一轮的用户消息数（进行中 / 排队中的轮）。`turn_usage` 在轮次结束时才落库，单用它会恒少一轮。
- **步数** = 会话内已完成的主对话请求数（不含上下文压缩、标题生成等辅助请求）；面板与 `/usage` 的「本轮步数」同口径，进行中的那一步不计。
- **速率** = 输出 token ÷ 净生成耗时（不含首字等待）；短于 200ms 的请求不计速率。
- **缓存命中率** = 缓存读取 token ÷ 输入 token；本轮按本轮各段合计，会话按会话内全部已完成的主对话请求合计。
- **子代理** = 沿 `parent_id` 挂在当前会话下的 `subagent_child` 会话（嵌套的子代理也算；工作流子会话、fork 出的会话及其名下的子代理不算）。token 只算已完成的子代理请求。
- **额度百分比**为剩余比例；底栏胶囊与面板环形仪表都用「剩余」作主显示，环形仪表的环画「已用」。

## 隐私

- API Key 只在内存里发给对应厂商的接口；不写日志、不写入缓存文件、不在界面回显。阿里云的 AccessKey Secret 只在本机参与签名计算，不随请求发出（请求里只有 AccessKey ID 与签名）。百炼的账单里有账号 ID、昵称等：插件只取金额与模型名，别的一律不带进结果。
- 联网的只有三类请求：各厂商的额度 / 余额接口（见「席位与额度来源」）、本机 magpie 网关的 `GET /v1/magpie/quotas/cards`（旧版网关退回 `/v1/magpie/quotas`；带 ZCode 给这个 provider 配的 key；插件不向 WorkBuddy、Trae 等上游发任何请求，也不读 magpie 的配置和凭证），以及检查更新时对 GitHub `raw.githubusercontent.com` 的一个 GET（不带任何头和数据，可用 `checkForUpdates` 关掉）。点了面板里的「更新」之后，拉取新版本的是 ZCode 自己的更新命令，不是插件。
- ZCode 的 provider 配置（`provider_config.json`）只在启动时和每轮刷新前读一次（看文件有没有变、变了才重读），只读、不写；读到的 Key 只在内存里比较和使用，不写日志。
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
