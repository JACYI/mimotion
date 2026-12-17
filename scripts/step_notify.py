# -*- coding: utf-8 -*-
"""
步数提醒发信脚本：读同目录流程生成的 reports/step_stats.json，按规则发邮件。

规则（北京时间）：
- 周六：检查本周一到周六，任何一天缺失、运行失败或步数 < 8000 才发异常邮件；全达标不发。
- 每月最后 5 个自然日：每天发本月统计，并提醒同步到微信运动 / 支付宝运动。

凭据从环境变量 MAIL_USER / MAIL_AUTH 读取（GitHub secrets 注入），不落在代码里。
"""

import json
import os
import smtplib
import sys
from datetime import datetime, timedelta, timezone
from email.header import Header
from email.mime.text import MIMEText

BJ = timezone(timedelta(hours=8))
STATS_PATH = "reports/step_stats.json"
SMTP_HOST = "smtp.qq.com"
SMTP_PORT = 465
DAILY_MIN = 8000


def load_days():
    with open(STATS_PATH, encoding="utf-8") as f:
        data = json.load(f)
    return data.get("days", {})


def month_last_day(y, m):
    if m == 12:
        return datetime(y + 1, 1, 1, tzinfo=BJ).date() - timedelta(days=1)
    return datetime(y, m + 1, 1, tzinfo=BJ).date() - timedelta(days=1)


def send_mail(subject, body, user, auth):
    msg = MIMEText(body, "plain", "utf-8")
    msg["From"] = user
    msg["To"] = user
    msg["Subject"] = Header(subject, "utf-8")
    s = smtplib.SMTP_SSL(SMTP_HOST, SMTP_PORT, timeout=25)
    try:
        s.login(user, auth)
        s.sendmail(user, [user], msg.as_string())
    finally:
        s.quit()


def weekly_mail(days, now):
    monday = now.date() - timedelta(days=now.weekday())
    bad = []
    for i in range(6):  # 周一到周六
        day = (monday + timedelta(days=i)).isoformat()
        info = days.get(day)
        steps = info.get("steps", 0) if info else 0
        ok = bool(info and info.get("ok") and steps >= DAILY_MIN)
        if not ok:
            concl = info.get("conclusion", "缺失") if info else "缺失"
            bad.append((day, steps, concl))
    if not bad:
        return None
    subject = f"【步数异常】本周有 {len(bad)} 天低于 {DAILY_MIN}"
    lines = [f"本周（{monday.isoformat()} 至 {(monday + timedelta(days=5)).isoformat()}）步数检查："]
    for day, steps, concl in bad:
        lines.append(f"- {day}: {steps} 步（工作流：{concl}）")
    lines.append(f"达标线：每天 {DAILY_MIN} 步。")
    return subject, "\n".join(lines)


def monthly_mail(days, now):
    y, m = now.year, now.month
    # 统计 workflow 上线前的日期没有 run 记录，不能当成 0 步误报。
    # 用数据里最早那天作为有效起点，早于它的跳过并在正文注明。
    valid_from = min(days) if days else f"{y:04d}-{m:02d}-{now.day:02d}"
    dates = [
        f"{y:04d}-{m:02d}-{d:02d}"
        for d in range(1, now.day + 1)
        if f"{y:04d}-{m:02d}-{d:02d}" >= valid_from
    ]
    total = 0
    okcnt = 0
    bad = []
    for ds in dates:
        info = days.get(ds)
        steps = info.get("steps", 0) if info else 0
        total += steps
        if info and info.get("ok") and steps >= DAILY_MIN:
            okcnt += 1
        else:
            bad.append(f"{ds}: {steps} 步")
    avg = total // len(dates) if dates else 0
    subject = f"【{m}月步数月报】请同步到微信/支付宝运动"
    lines = [
        f"本月截至 {now.strftime('%m-%d')}：",
        f"累计 {total:,} 步，日均 {avg:,} 步，达标 {okcnt}/{len(dates)} 天（每天 {DAILY_MIN} 步）。",
    ]
    if valid_from > f"{y:04d}-{m:02d}-01":
        lines.append(f"统计起始日 {valid_from}，之前的日期无运行记录，不计入。")
    lines.append("未达标日期：" + ("；".join(bad) if bad else "无") + "。")
    lines.append("请手动把本月步数同步到微信运动和支付宝运动，避免月底数据不一致。")
    return subject, "\n".join(lines)


def main():
    user = os.environ.get("MAIL_USER")
    auth = os.environ.get("MAIL_AUTH")
    if not user or not auth:
        raise RuntimeError("MAIL_USER / MAIL_AUTH 未配置")

    days = load_days()
    now = datetime.now(BJ)
    is_saturday = now.weekday() == 5
    last = month_last_day(now.year, now.month)
    is_month_end = now.day >= last.day - 4

    # 手动验证开关：FORCE_REPORT=monthly / weekly 时强制按对应类型发一封，
    # 不受星期几约束。不配置时完全按正常规则走。
    force = os.environ.get("FORCE_REPORT", "").strip().lower()

    sent = []
    if force == "weekly" or (is_saturday and not force):
        weekly = weekly_mail(days, now)
        if weekly:
            send_mail(weekly[0], weekly[1], user, auth)
            sent.append(weekly[0])
    if force == "monthly" or (is_month_end and not force):
        monthly = monthly_mail(days, now)
        send_mail(monthly[0], monthly[1], user, auth)
        sent.append(monthly[0])

    print(json.dumps(
        {"date": now.isoformat(timespec="seconds"), "saturday": is_saturday,
         "month_end": is_month_end, "sent": sent},
        ensure_ascii=False,
    ))


if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        print(f"[step_notify] 失败: {e}", file=sys.stderr)
        raise
