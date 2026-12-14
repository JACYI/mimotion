# mimotion
![ 刷步数](https://github.com/huangshihai/mimotion/actions/workflows/brush_step.yml/badge.svg)
[![GitHub forks](https://img.shields.io/github/forks/huangshihai/mimotion?style=flat-square)](https://github.com/huangsh/mimotion/network)
[![GitHub stars](https://img.shields.io/github/stars/huangshihai/mimotion?style=flat-square)](https://github.com/huangshihai/mimotion/stargazers)
[![GitHub issues](https://img.shields.io/github/issues/huangshihai/mimotion?style=flat-square)](https://github.com/huangshihai/mimotion/issues)

# 小米运动自动刷步数（支持邮箱登录）

> 小米运动自动刷步数

## 触发方式（重要，先看这个）

本仓库的刷步数**不再依赖 GitHub 自带的 `schedule`**，改由 Cloudflare Worker 定时调用 `workflow_dispatch` 触发。

- **只 fork、不配 Worker → 不会自动跑**（`schedule:` 已注释掉）
- 部署步骤见 **[CLOUDFLARE.md](CLOUDFLARE.md)**
- 想改回 GitHub 原生 schedule 也可以，做法、cron 写法和利弊同样写在 CLOUDFLARE.md 的前三章

为什么不用 GitHub 的 `schedule`：它在 fork 仓库上属于"尽力而为"，实测延迟 2–10 小时、一天 6 次经常只跑 1–2 次，还有拖到次日导致步数按错误时段计算的情况（详见 CLOUDFLARE.md 第二章的实测表）。

另有独立的步数统计与邮件提醒（周六检查本周是否天天 ≥8000，月末 5 天发月报并提醒同步到微信/支付宝运动），说明见 **[CLOUDFLARE.md 第八章](CLOUDFLARE.md#八步数统计与邮件提醒)**。

## Github Actions 部署指南

### 一、Fork 此仓库

### 二、设置账号密码
> 添加名为  **USER**、**PWD**、**OPEN_GET_WEATHER**、**AREA**的变量: Settings-->Secrets-->New secret  

| Secrets | 格式                                                                                                                |
| -------- |-------------------------------------------------------------------------------------------------------------------|
| USER | 小米运动登录账号,仅支持小米运动账号对应的手机号或邮箱,不支持小米账号                                                                               |
| PWD | 小米运动登录密码,仅支持小米运动账号对应的密码                                                                                           |
| OPEN_GET_WEATHER | 开启根据地区天气情况降低步数**False**关闭,**True**开启                                                                              |
| AREA | 设置获取天气的地区（上面开启后必填）如：**北京**，当**OPEN_GET_WEATHER**为**False**时填写**NO**                                               |
| PAT | 仅在使用 **GitHub 原生 schedule + Random Cron** 时需要（`cron.yml` 用它推送分钟改动），需 `repo` + `workflow` 权限。改用 Cloudflare Worker 后这一项可以不填，PAT 改配到 Worker 的 `GH_TOKEN` 里。 |

### 三、自定义启动时间多账户(用不上请忽略)

多账户请用 **#** 分割 然后保存到变量 **USER** 和 **PWD**

#### 例如

**13800138000#13800138001** 变量 **USER**

**abc123qwe#abcqwe2** 变量 **PWD**

### 四、自定义启动时间

> 触发方式已改为 Cloudflare Worker，完整步骤见 **[CLOUDFLARE.md](CLOUDFLARE.md)**。

跑不跑、什么时候跑，由 `worker/wrangler.toml` 里的 cron 决定，Cloudflare 使用 **UTC**：

- `0,4,7,10,12,14` UTC = 北京时间 **08 / 12 / 15 / 18 / 20 / 22** 点
- 想改时段就改这串小时，记得 **-8** 换算
- 分钟不用手改：Worker 每次成功触发后会自动把它随机化

如果你仍想用 GitHub 原生 schedule，解锁方法和 cron 语法见 CLOUDFLARE.md 第三章。


### 五、感谢列表
本项目基于https://github.com/xunichanghuan/mimotion 项目修改，特此感谢

## 注意事项

1. 每天运行六次，时间由 Cloudflare Worker 的 cron（`worker/wrangler.toml`）控制，分钟每次跑完自动随机化

2. 多账户的数量和密码请一定要对上 不然无法使用!!!

3. 启动时间得是UTC时间!

4. 如果支付宝没有更新步数,到小米运动->设置->账号->注销账号->清空数据,然后重新登录,重新绑定第三方

5. 小米运动不会更新步数，只有关联的会同步！！！！！

6. 请各位在使用时Fork[主分支](https://github.com/huangshihai/mimotion/)，防止出现不必要的bug.

7. 请注意，账号不是 [小米账号]，而是 [小米运动] 的账号。
