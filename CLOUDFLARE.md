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

```text
Cloudflare cron 在 :00 唤醒（北京 08 / 12 / 15 / 18 / 20 / 22 点）
  → 调 GitHub workflow_dispatch
  → 成功后随机一个新分钟（不等于当前值）
  → PUT /accounts/{id}/workers/scripts/{name}/schedules，把自己改成新分钟
```

下次就按新分钟跑，跑完再改。等价于原来的 `cron.yml`，只是改的对象从 YAML 换成了 Cloudflare 的 cron 配置。每天只唤醒 6 次。

如果改写失败（Token 失效、API 抖动），分钟保持不变，下次仍按旧分钟正常跑，不会漏跑。

### 不想申请 Cloudflare API Token？

那就换成扫描法，完全不碰 Cloudflare API：

```text
cron 在目标小时的每一分钟都唤醒（分钟位写 *）
  → HMAC(日期#小时, 种子) % 55 算出当小时的目标分钟
  → 没到就退出
  → 到了且 KV 里没有"这一小时已触发"的记录 → 触发 + 写 KV
```

同一小时多次唤醒算出的是同一个目标分钟，跨天跨小时会变。

具体做法见 `worker/wrangler.toml` 里的注释：cron 改成 `* 0,4,7,10,12,14 * * *`、`SELF_UPDATE_CRON` 设为 `"false"`、绑一个 KV 命名空间即可。代价是每天 360 次唤醒（免费额度 10 万/天，够用），省掉一个 API Token。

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

### 2. 部署

```bash
cd worker
npx wrangler login          # 浏览器授权，2 分钟内点完
npx wrangler deploy
```

首次部署如果报没有 workers.dev 子域，去 Workers & Pages 首页打开一次，或者调 API `/accounts/<id>/workers/subdomain` 注册一个。

### 3. 配置 secrets

```bash
npx wrangler secret put GH_TOKEN        # GitHub PAT
npx wrangler secret put TRIGGER_KEY     # 自定义字符串，手动测试鉴权（也是扫描法的随机种子）
npx wrangler secret put CF_API_TOKEN    # Cloudflare API Token
npx wrangler secret put CF_ACCOUNT_ID   # Cloudflare Account ID
npx wrangler secret put CF_SCRIPT_NAME  # mimotion-trigger
```

### 4. 如果是 fork，改一下仓库名

Worker 默认调 `JACYI/mimotion`。换成你自己的仓库有两种办法：

- 设环境变量（推荐）：`npx wrangler secret put REPO`，填 `你的用户名/mimotion`
- 或改 `worker/src/index.js` 里的 `DEFAULT_REPO`

### 5. 验证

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

---

## 七、仓库文件对应关系

```text
.github/workflows/brush_step.yml   # 只保留 watch + workflow_dispatch（schedule 已注释）
.github/workflows/cron.yml         # Random Cron，已停用（随机分钟改由 Worker 负责）
worker/                            # Cloudflare Worker，部署入口在这里
├── wrangler.toml
└── src/index.js
CLOUDFLARE.md                      # 本文件
```
