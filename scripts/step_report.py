# -*- coding: utf-8 -*-
"""
按北京日期汇总每天真正写入的步数，写入仓库里的 reports/step_stats.json。

数据来源是 brush_step 工作流的运行日志（里面打印了「修改步数: XXXX」），
不是主程序自己的上报：主程序失败时日志会记录失败，那天就会标成异常，
统计与提醒链路不会跟着失败。

只在 GitHub Actions 里跑，使用内置的 GITHUB_TOKEN（actions:read + contents:write）。
"""

import io
import json
import os
import re
import sys
import urllib.request
import zipfile
from datetime import datetime, timedelta, timezone

import requests

BJ = timezone(timedelta(hours=8))
API = "https://api.github.com"
REPO = os.environ.get("GITHUB_REPOSITORY", "JACYI/mimotion")
SOURCE_WORKFLOW = os.environ.get("SOURCE_WORKFLOW", "brush_step.yml")
OUTPUT_PATH = os.environ.get("OUTPUT_PATH", "reports/step_stats.json")
LOOKBACK_DAYS = int(os.environ.get("LOOKBACK_DAYS", "45"))

STEP_RE = re.compile(r"修改步数[:：]\s*(\d+)")
FAIL_RE = re.compile(r"修改信息[:：]\s*失败|帐号信息:.*登录失败|【异常】")


def headers(token):
    return {
        "Authorization": f"Bearer {token}",
        "Accept": "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "mimotion-step-report",
    }


def beijing_date(iso_str):
    dt = datetime.strptime(iso_str, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)
    return dt.astimezone(BJ).strftime("%Y-%m-%d")


def list_runs(token, since):
    runs = []
    page = 1
    while True:
        url = (
            f"{API}/repos/{REPO}/actions/workflows/{SOURCE_WORKFLOW}/runs"
            f"?per_page=100&page={page}&created_at={since}"
        )
        res = requests.get(url, headers=headers(token), timeout=30)
        if res.status_code != 200:
            raise RuntimeError(f"runs API {res.status_code}: {res.text[:200]}")
        chunk = res.json().get("workflow_runs", [])
        runs.extend(chunk)
        if len(chunk) < 100:
            break
        page += 1
        if page > 5:
            break
    return runs


def read_log_steps(token, run_id):
    """返回 (步数或 None, 日志里是否出现失败标记)"""
    url = f"{API}/repos/{REPO}/actions/runs/{run_id}/logs"
    res = requests.get(url, headers=headers(token), timeout=30, allow_redirects=True)
    if res.status_code != 200:
        return None, False
    try:
        z = zipfile.ZipFile(io.BytesIO(res.content))
    except zipfile.BadZipFile:
        return None, False

    steps = None
    failed = False
    for name in z.namelist():
        if not name.endswith(".txt"):
            continue
        try:
            text = z.read(name).decode("utf-8", errors="replace")
        except Exception:
            continue
        found = STEP_RE.findall(text)
        if found:
            steps = int(found[-1])
        if FAIL_RE.search(text):
            failed = True
    return steps, failed


def main():
    token = os.environ.get("GH_TOKEN") or os.environ.get("GITHUB_TOKEN")
    if not token:
        raise RuntimeError("缺少 GH_TOKEN")

    now = datetime.now(BJ)
    since = (now - timedelta(days=LOOKBACK_DAYS)).strftime("%Y-%m-%dT%H:%M:%SZ")
    runs = list_runs(token, since)

    # 每个北京日期只取最后一次 run 的结果：同一天多次触发是覆盖，不是累加
    by_day = {}
    for run in runs:
        day = beijing_date(run["created_at"])
        cur = by_day.get(day)
        if cur is None or run["created_at"] > cur["created_at"]:
            by_day[day] = {
                "created_at": run["created_at"],
                "run_id": run["id"],
                "conclusion": run.get("conclusion"),
            }

    days = {}
    # 只读每个日期最后一次的日志，避免几十个 zip 拖慢整体
    for day in sorted(by_day):
        info = by_day[day]
        steps, failed_in_log = read_log_steps(token, info["run_id"])
        ok = info["conclusion"] == "success" and steps is not None and not failed_in_log
        days[day] = {
            "steps": steps if ok else 0,
            "ok": ok,
            "conclusion": info["conclusion"],
            "run_id": info["run_id"],
            "last_run_at": info["created_at"],
        }
        print(f"{day}: steps={days[day]['steps']} ok={ok} run={info['run_id']}")

    payload = {
        "generated_at": now.isoformat(timespec="seconds"),
        "source_workflow": SOURCE_WORKFLOW,
        "lookback_days": LOOKBACK_DAYS,
        "days": days,
    }

    # 直接 commit 到仓库，供提醒任务匿名读取
    path = OUTPUT_PATH
    content = json.dumps(payload, ensure_ascii=False, indent=2) + "\n"
    get_url = f"{API}/repos/{REPO}/contents/{path}"
    get_res = requests.get(get_url, headers=headers(token), timeout=30)
    body = {
        "message": "chore: update step stats",
        "content": __import__("base64").b64encode(content.encode("utf-8")).decode(),
    }
    if get_res.status_code == 200:
        body["sha"] = get_res.json()["sha"]
    put = requests.put(get_url, headers=headers(token), json=body, timeout=30)
    if put.status_code not in (200, 201):
        raise RuntimeError(f"commit {path} failed: {put.status_code} {put.text[:200]}")

    print(f"written {path} with {len(days)} days")


if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        print(f"[step_report] 失败: {e}", file=sys.stderr)
        raise
