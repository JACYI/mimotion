# 触发方式说明 & Cloudflare 部署指南



本仓库的刷步数脚本有两条触发路径，**默认用 Cloudflare Worker**，GitHub 自带的 `schedule` 已经停用。



---



## 一、先看对比



| | GitHub 原生 schedule | Cloudflare Worker（本仓库默认） |

|---|---|---|

| 可靠性 | 差：延迟 2–10 小时，经常整天不跑 | 好：分钟级准时 |

| fork 支持 | 默认关闭，需要手动启用，且优先级低 | fork 后自建 Worker，不受影响 |

| 随机分钟 | 靠 `cron.yml` 每次改 YAML 并提交 | Worker 跑完改自己的 cron，不产生提交 |

| 额外依赖 | 无 | Cloudflare 账号（免费版够用） |

| 需要的密钥 | `PAT`（给 `cron.yml` 推送用） | `PAT` + Cloudflare API Token |

| 失败表现 | 静默丢事件，什么记录都没有 | 有日志、有 KV 记账、有重试 |



---



## 二、为什么不用 GitHub 自己的 schedule



`on.schedule` 在 GitHub 文档里写得很清楚：**尽力而为**。高负载时会延迟，队列积压时事件会被**直接丢弃**，不会补跑。fork 仓库的 scheduled workflow 默认还是关闭的，即使手动启用，调度优先级也低于主仓库。



这不是理论问题，是实测结果：



| 计划时间（北京） | 实际执行 | 延迟 | 结果 |

|---|---|---|---|

| 12/7 14:30 | 12/8 00:29 | **10.0 小时** | 跑到次日 |

| 12/8 08:05 | 12/8 10:27 | 2.4 小时 | 延迟 |

| 12/8 12:05 | 无 | — | **丢事件** |

| 12/8 15:03 | 无 | — | **丢事件** |

| 12/8 18:23 / 20:23 | 无 | — | **丢事件** |

| 12/8 22:23 | 12/9 05:58 | **7.6 小时** | 跑到次日 |



配置的是每天 6 次，实际长期只有 1–2 次能执行。



更麻烦的是**延迟会算错步数**：脚本按「执行时的小时」折算步数，22:23 那次拖到次日 05:58 才跑，就按 5 点算，只写了 1,488 步，当天等于白跑。



所以本仓库把 `brush_step.yml` 的 `schedule:` 注释掉了，`cron.yml`（Random Cron）也停用了。



---



## 三、如果你仍然想用 GitHub schedule



完全可以，按下面做。



### 1. 启用 fork 里的 workflow



fork 之后打开 `https://github.com/<你的用户名>/mimotion/actions`，如果顶部有黄色提示：



> Workflows aren't being run on this forked repository



点 **I understand my workflows, go ahead and enable them**。这是 fork 级别的总开关。



### 2. 把 schedule 注释解开



编辑 `.github/workflows/brush_step.yml`：



```yaml

on:

  schedule:

    - cron: '0 0,4,7,10,12,14 * * *'

  watch:

    types: started

  workflow_dispatch:

```



### 3. cron 语法



五段：`分 时 日 月 周`，**全部使用 UTC**，北京时间要 **-8**。



| 想要的北京时间 | cron（UTC） |

|---|---|

| 每天 08:00 | `0 0 * * *` |

| 每天 12:00、22:00 | `0 4,14 * * *` |

| 每天 6 次（08/12/15/18/20/22） | `0 0,4,7,10,12,14 * * *` |

| 每 6 小时一次 | `0 */6 * * *` |



注意：GitHub cron **最小粒度 5 分钟**，不支持秒；仓库 60 天无活动会自动停用 scheduled workflow。



### 4. 想要随机分钟就启用 cron.yml



原来的 `cron.yml` 会在每次刷步数成功后，随机改写 `brush_step.yml` 里的 cron 分钟并推送一个 `random cron` 提交。要用就把它的 `schedule:` 恢复、并在 Actions 页面把它从 `disabled` 改回启用，同时配置 `PAT` secret（需要 `repo` + `workflow` 权限）。



代价是仓库会不断多出 `random cron` 提交。



### 5. 用 schedule 时记得停掉 Cloudflare



两套同时开会导致每小时跑两次（数据是覆盖写入，不会叠加，但没意义）。在 Cloudflare 控制台删掉 Worker，或把 `worker/wrangler.toml` 的 `[triggers]` 去掉后重新部署。



---



## 四、工作原理

三条 cron 分工：

```text
主通道   41 0,4,7,10,12,14 * * *    北京 08 / 12 / 15 / 18 / 20 / 22 点
  → KV 查 "仓库 + 日期 + 小时" 是否已触发
  → 没触发过才调 workflow_dispatch
  → 成功后写 KV（TTL 26 小时）
  → 随机一个新分钟（0-55，不等于当前值）
  → PUT /schedules，只替换主条目，其余条目原样保留

兜底通道 59 14 * * *               北京 22:59
  → 查当天 22:00 那一档的 run
  → 已成功 / 仍在跑 → 什么都不做
  → 失败或没有记录 → 补触发一次，不改分钟、不写 KV

统计通道 50 11 * * *               北京 19:50
  → dispatch step_report.yml，汇总真实写入的每日步数
  → 不改分钟、不写 KV，也不受全天跳过标记影响
```

几个关键设计：

- **KV 按小时去重**。改分钟会把新分钟落在本小时的任意位置，没有 KV 就会在同一小时触发两次（同小时、同账号、同种子算出的步数完全一样，第二次纯属浪费）。key 是 `fired:<repo>:<日期>:<UTC小时>`，跨天自然失效。
- **分钟上限 55**。22 点档如果排到 22:59，一旦被拖过零点，脚本按 `hour=0` 会算出接近 0 的步数。留 5 分钟余量。
- **兜底放在 22:59**。22 点是进度曲线最后一档（`progress = 1.0`），补跑写的值和正常 22 点完全一致，不会出现"补跑数字不一样"。20 点档只有约 84%，所以 22 点失败必须补，否则工作日会掉到 6700、周末掉到 10100。
- **改分钟失败不影响触发**。Token 失效或 API 抖动时，cron 保持旧分钟，下一档照常跑，只是这一轮没有随机。
- **兜底不写 KV、不改分钟**。它和主档同属 UTC 14 小时，写 KV 会让主档误判成"已处理"，改分钟也会把主条目改乱。

### 没有 Cloudflare API Token 也能跑

`CF_API_TOKEN` 只服务于"跑完改分钟"这一步。不配它，触发照常工作，只是分钟固定在 `wrangler.toml` 里的值，不再随机。

## 五、部署步骤



### 1. 准备两个 token



**GitHub PAT**（classic）

- 权限：`repo` + `workflow`

- 就是 `brush_step.yml` 里 `PAT` secret 用的那个，可复用



**Cloudflare API Token**

- 打开 https://dash.cloudflare.com/profile/api-tokens → **Create Token**

- 用模板 **Edit Cloudflare Workers**，或自定义：

  - **Account → Workers Scripts → Edit**

  - Account Resources 选你的账号

- **不要选 Zone 级别的权限**（例如 Workers Routes），账号里没有域名时会卡在 “Choose a zone resource” 报错



同时记下 **Account ID**：Workers & Pages 页面右侧，或 URL 里 `accounts/<id>`。



### 2. 建 KV 命名空间

Worker 用 KV 记录"这一小时已经触发过"，不绑会因为重复触发多耗 Actions 额度。

```bash
cd worker
npx wrangler kv namespace create STATE
```

把返回的 id 填进 `wrangler.toml`：

```toml
[[kv_namespaces]]
binding = "STATE"
id = "<刚拿到的 id>"
```

### 3. 部署

```bash
npx wrangler login          # 浏览器授权，2 分钟内点完
npx wrangler deploy
```

部署完确认两条 cron 都在：

```text
schedule: 37 0,4,7,10,12,14 * * *
schedule: 59 14 * * *
```

### 4. 配置 secrets



```bash

npx wrangler secret put GH_TOKEN        # GitHub PAT

npx wrangler secret put TRIGGER_KEY     # 自定义字符串，手动测试时用来鉴权

npx wrangler secret put CF_API_TOKEN    # Cloudflare API Token（只用于改分钟，可不配）

npx wrangler secret put CF_ACCOUNT_ID   # Cloudflare Account ID

npx wrangler secret put CF_SCRIPT_NAME  # mimotion-trigger

```



### 5. 如果是 fork，改一下仓库名



Worker 默认调 `JACYI/mimotion`。换成你自己的仓库有两种办法：



- 设环境变量（推荐）：`npx wrangler secret put REPO`，填 `你的用户名/mimotion`

- 或改 `worker/src/index.js` 里的 `DEFAULT_REPO`



### 6. 验证



手动触发一次：



```bash

curl "https://mimotion-trigger.<你的子域>.workers.dev/?key=<TRIGGER_KEY>"

```



返回 `{"triggered": true, "status": 204}` 就对了，去 Actions 页面能看到一条 `workflow_dispatch`。



再确认分钟有没有被改：



```bash

curl -s "https://api.cloudflare.com/client/v4/accounts/<ACCOUNT_ID>/workers/scripts/mimotion-trigger/schedules" \

  -H "Authorization: Bearer <CF_API_TOKEN>"

```



---



## 六、常见坑



| 现象 | 原因 | 处理 |

|---|---|---|

| 建 token 时卡在 “Choose a zone resource” | 选了 Zone 级权限，账号里没域名 | 删掉 Zone policy，只留 Account → Workers Scripts → Edit |

| 重新 `wrangler deploy` 后分钟变回 0 | deploy 会用 `wrangler.toml` 的 `[triggers]` 覆盖线上 cron | 正常现象，下次跑完会自动再随机 |

| 自己写脚本改 cron 返回 400 `Could not parse request body` | 该接口要**裸数组** `[{"cron": "..."}]`，不是 `{"schedules": [...]}` | 按裸数组格式发 |

| `*.workers.dev` 国内访问超时 | 本机网络/代理限制 | 不影响 Cloudflare → GitHub 的调用，用 Actions 记录验证即可 |

| Actions 里看不到 schedule 运行 | 已经在用 Cloudflare，`schedule:` 被注释了 | 属预期 |

| 刷了步数但微信/支付宝没变 | 小米运动本身不更新步数 | 只影响已绑定的第三方，见主 README 注意事项 |

| 同一小时跑了两次（例如 12:03 和 12:55） | 没绑 KV，或还在跑旧版 Worker | 绑定 KV 并更新到仓库里的 `worker/src/index.js`；新版按「日期+小时」去重 |
| 22:59 的兜底没有触发 | `wrangler.toml` 只留了主 cron，或 deploy 把兜底条目冲掉 | `GET /schedules` 确认两条都在：主条目 + `59 14 * * *` |
| 兜底补跑后步数和 22 点不一样 | 不该发生：22 点是 `progress=1.0` 的最后一档，同一天种子固定 | 若出现，检查 `main.py` 的 `DAILY_*` 常量是否被改动 |



---



## 七、仓库文件对应关系



```text

.github/workflows/brush_step.yml   # 只保留 watch + workflow_dispatch（schedule 已注释）

.github/workflows/cron.yml         # Random Cron，已停用（随机分钟改由 Worker 负责）

.github/workflows/step_report.yml  # 独立统计工作流，每天 19:50 由 Worker 触发

scripts/step_report.py             # 读 brush_step 运行日志，还原每日真实步数

scripts/step_notify.py             # 按周检/月报规则发邮件（QQ SMTP，凭据走 secrets）

reports/step_stats.json            # 统计结果，自动提交，发信脚本读这个文件

worker/                            # Cloudflare Worker，部署入口在这里

├── wrangler.toml

└── src/index.js

CLOUDFLARE.md                      # 本文件

```

## 八、步数统计与邮件提醒

刷步数主程序失败时，不能指望它自己上报结果。统计链路因此完全独立：

```text
Worker（19:50）→ dispatch step_report.yml
  → 用 GITHUB_TOKEN 读 brush_step 的运行日志
  → 从「修改步数: XXXX」还原每天真正写入的值
  → 同一天多次触发只取最后一次（覆盖，不是累加）
  → 提交 reports/step_stats.json
  → step_notify.py 读同一份 JSON，按规则用 QQ 邮箱 SMTP 发信
```

统计和发信在同一个 workflow 里，全程跑在 GitHub Actions 上，不依赖本机，也不依赖 WorkBuddy 客户端是否打开。触发准时可看 Worker 的 cron；实测 workflow_dispatch 从发出到 run 创建约 1 秒，`run_started_at` 与 `created_at` 一致（排队零延迟）。

发信凭据存在仓库 secrets `MAIL_USER` / `MAIL_AUTH`（QQ 邮箱授权码，不是登录密码），脚本从环境变量读取，代码里没有任何明文。要改收件人改 `MAIL_USER` 即可。

提醒规则：

- 每周六晚上检查本周一到周六，任何一天运行失败或步数低于 8000，才发异常邮件；全部达标不打扰。
- 每月最后 5 个自然日，每天发一次月报，并提醒手动把步数同步到微信运动和支付宝运动。
- 周日的数据不在周检范围内，但会出现在月报里。
- 月报只统计有运行记录的日期（`step_stats.json` 里最早那天起），之前的空白日期不计入、不误报。

`reports/step_stats.json` 是公开文件，无需 token 即可读取。里面 `days` 按北京时间日期索引，`steps` 是当天最终步数，`ok=false` 表示那天没有成功写入。

### 某天不想让刷步数运行

给 KV 写一个带日期的标记，当天主通道和 22:59 兜底都会跳过，第二天自动失效：

```bash
npx wrangler kv key put "skip:2026-12-14" "off" \
  --namespace-id=<你的 KV ID> --remote
```

统计通道不受这个标记影响，照常汇总。手动触发入口（带 key 的 URL）也不看这个标记，临时想补跑仍然可以。

