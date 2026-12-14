/**
 * mimotion 定时触发器 —— 用 Cloudflare Worker 代替 GitHub Actions 原生的 schedule
 *
 * GitHub 的 schedule 在 fork 仓库上不可靠：会延迟 2–10 小时，甚至直接丢事件。
 * 这个 Worker 由 Cloudflare Cron 唤醒，转而调用 GitHub 的 workflow_dispatch。
 *
 * 三条 cron：
 *   主通道  "41 0,4,7,10,12,14 * * *"  北京 08/12/15/18/20/22 点，跑完把分钟换成新的随机值
 *   兜底    "59 14 * * *"              北京 22:59，只在当天 22 点那次没成功时补一次
 *   统计    "50 11 * * *"              北京 19:50，触发独立的 step_report 工作流
 *
 * 22 点是 progress=1.0 的最后一档，补跑写的值和正常 22 点完全一致。
 * 统计通道不碰刷步数，也不受全天跳过标记影响。
 */

const DEFAULT_REPO = 'JACYI/mimotion';
const DEFAULT_WORKFLOW = 'brush_step.yml';
const REPORT_WORKFLOW = 'step_report.yml';
const DEFAULT_REF = 'master';

/** 仓库 / workflow / 分支都可用环境变量覆盖，fork 后不用改代码 */
const repoOf = (env) => env.REPO || DEFAULT_REPO;
const workflowOf = (env) => env.WORKFLOW_FILE || DEFAULT_WORKFLOW;
const refOf = (env) => env.REF || DEFAULT_REF;

// 目标小时（UTC），对应北京时间 08 / 12 / 15 / 18 / 20 / 22 点
const TARGET_HOURS_UTC = [0, 4, 7, 10, 12, 14];
const HOURS_CRON = TARGET_HOURS_UTC.join(',');

// 兜底 cron：UTC 14:59 = 北京 22:59，和 22 点主档同属 UTC 14 小时
const FALLBACK_CRON = '59 14 * * *';

// 统计 cron：UTC 11:50 = 北京 19:50，在提醒发出前汇总当天的步数
const REPORT_CRON = '50 11 * * *';

// 随机分钟范围 0 ~ 55：留出余量，别让 22:5x 的档位被拖过零点
const MINUTE_RANGE = 56;

// 手动入口的去重窗口：距离上一次运行小于这个秒数就跳过
const DEDUPE_WINDOW_SEC = 15 * 60;

const API = 'https://api.github.com';

// 跳过整天的日期（北京时间），逗号分隔，例如 "2026-12-14,2026-12-25"
const DEFAULT_SKIP_DATES = '';

/** 北京时间日期，形如 2026-12-14 */
function beijingDateKey(now = new Date()) {
  return new Date(now.getTime() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

/**
 * 今天是否标记为不跑。
 * 两个来源：环境变量 SKIP_DATES（静态），KV 的 skip:<日期>（随时可加、第二天自然失效）。
 * KV 读失败当作没标记，宁可多跑一次也不要因为读失败整天不动。
 */
async function skippedDay(env, now = new Date()) {
  const day = beijingDateKey(now);
  const list = String(env.SKIP_DATES || DEFAULT_SKIP_DATES)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (list.includes(day)) return { day, source: 'env' };
  if (env.STATE) {
    try {
      const v = await env.STATE.get(`skip:${day}`);
      if (v) return { day, source: 'kv' };
    } catch (e) {
      // 读失败不挡
    }
  }
  return null;
}

function ghHeaders(env) {
  return {
    Authorization: `Bearer ${env.GH_TOKEN}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'mimotion-cf-trigger',
    'Content-Type': 'application/json',
  };
}

/** cron 是否是兜底那条（主 cron 的小时位是列表，不会只写 14） */
function isFallbackCron(cron) {
  return String(cron || '').trim() === FALLBACK_CRON;
}

/** 统计通道：UTC 11:50 那条，独立于刷步数，不受全天跳过标记影响 */
function isReportCron(cron) {
  return String(cron || '').trim() === REPORT_CRON;
}

/** 从 cron 表达式里取出分钟数，例如 "54 0,4,7 * * *" -> 54 */
function parseCronMinute(cron) {
  const m = /^(\d{1,2})\s/.exec(String(cron || ''));
  return m ? Number(m[1]) : null;
}

/** 主条目识别：小时位是逗号列表；兜底条目只有一个小时 */
function isPrimaryCron(cron) {
  const parts = String(cron || '').trim().split(/\s+/);
  return parts.length >= 2 && parts[1].includes(',');
}

/** 生成一个和当前不同的随机分钟（0-55） */
function nextRandomMinute(current) {
  const buf = new Uint8Array(1);
  crypto.getRandomValues(buf);
  let m = buf[0] % MINUTE_RANGE;
  if (current !== null && m === current) {
    m = (m + 1) % MINUTE_RANGE;
  }
  return m;
}

async function lastRun(env) {
  const url = `${API}/repos/${repoOf(env)}/actions/workflows/${workflowOf(env)}/runs?per_page=1`;
  const res = await fetch(url, { headers: ghHeaders(env) });
  if (!res.ok) return null;
  const data = await res.json();
  const run = (data.workflow_runs || [])[0];
  if (!run) return null;
  return {
    id: run.id,
    event: run.event,
    created_at: run.created_at,
    seconds: Math.floor((Date.now() - new Date(run.created_at).getTime()) / 1000),
  };
}

async function dispatch(env, workflow = workflowOf(env)) {
  const url = `${API}/repos/${repoOf(env)}/actions/workflows/${workflow}/dispatches`;
  const res = await fetch(url, {
    method: 'POST',
    headers: ghHeaders(env),
    body: JSON.stringify({ ref: refOf(env) }),
  });
  return { ok: res.ok, status: res.status, body: (await res.text()) || '(empty)' };
}

async function dispatchWithRetry(env, attempts = 3, workflow = workflowOf(env)) {
  let last = null;
  for (let i = 0; i < attempts; i++) {
    last = await dispatch(env, workflow);
    if (last.ok) return last;
    // 404 / 422 是配置问题，重试没意义
    if (last.status === 404 || last.status === 422) return last;
    if (i < attempts - 1) {
      await new Promise((r) => setTimeout(r, 2000 * (i + 1)));
    }
  }
  return last;
}

/**
 * 改写本 Worker 的 cron 分钟。
 * PUT /schedules 是整体替换，所以先读出当前所有条目，只替换主条目，兜底条目原样保留。
 */
async function updateCronSchedule(env, minute) {
  const account = env.CF_ACCOUNT_ID;
  const script = env.CF_SCRIPT_NAME;
  const token = env.CF_API_TOKEN;
  if (!account || !script || !token) {
    return { updated: false, reason: 'CF_ACCOUNT_ID / CF_SCRIPT_NAME / CF_API_TOKEN 未配置' };
  }
  // 主条目固定是 6 个小时，不跟随调试用的 TARGET_HOURS，避免把整条 cron 改窄
  const primary = `${minute} ${HOURS_CRON} * * *`;
  const url = `https://api.cloudflare.com/client/v4/accounts/${account}/workers/scripts/${script}/schedules`;
  const auth = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

  // 先取现有条目，把非主条目（兜底）保留下来
  let schedules = [{ cron: primary }, { cron: FALLBACK_CRON }];
  try {
    const cur = await fetch(url, { headers: auth });
    if (cur.ok) {
      const data = await cur.json();
      const list = (data.result && data.result.schedules) || [];
      const others = list.map((x) => x.cron).filter((c) => c && !isPrimaryCron(c));
      schedules = [{ cron: primary }, ...others.map((c) => ({ cron: c }))];
      if (!schedules.some((s) => s.cron === FALLBACK_CRON)) {
        schedules.push({ cron: FALLBACK_CRON });
      }
    }
  } catch (e) {
    // 读失败就用默认两条，不影响主流程
  }

  const res = await fetch(url, {
    method: 'PUT',
    headers: auth,
    body: JSON.stringify(schedules),
  });
  const text = await res.text();
  return {
    updated: res.ok,
    status: res.status,
    cron: primary,
    schedules: schedules.map((s) => s.cron),
    body: text.slice(0, 300),
  };
}

/**
 * 兜底通道：UTC 14:59 唤醒时判断当天 22 点那次是否已成功，没成功才补一次。
 * 不用 KV 判断 —— 主档 dispatch 成功就会写 KV，run 失败也照样有记录。
 */
async function runFallback(env) {
  // 往前 90 分钟：兜底在 14:59 触发时正好覆盖 14:00-14:5x 的 22 点档，
  // 又不会把 12:5x 的 20 点档算进来（那一段距现在 120 分钟以上）。
  const since = Date.now() - 90 * 60 * 1000;
  const url = `${API}/repos/${repoOf(env)}/actions/workflows/${workflowOf(env)}/runs?per_page=10`;
  const res = await fetch(url, { headers: ghHeaders(env) });
  if (!res.ok) {
    return { channel: 'fallback', triggered: false, reason: `runs api ${res.status}` };
  }
  const data = await res.json();
  const runs = (data.workflow_runs || []).filter(
    (r) => new Date(r.created_at).getTime() >= since,
  );

  const ok = runs.find((r) => r.conclusion === 'success');
  if (ok) {
    return {
      channel: 'fallback',
      triggered: false,
      reason: '22:00 slot already succeeded',
      run: { id: ok.id, created_at: ok.created_at },
    };
  }
  const pending = runs.find((r) => r.status !== 'completed');
  if (pending) {
    return {
      channel: 'fallback',
      triggered: false,
      reason: '22:00 slot still running',
      run: { id: pending.id, status: pending.status },
    };
  }
  const seen = runs.map((r) => ({ id: r.id, status: r.status, conclusion: r.conclusion }));
  const res2 = await dispatchWithRetry(env);
  return {
    channel: 'fallback',
    triggered: res2.ok,
    status: res2.status,
    body: res2.body,
    seenRuns: seen,
    at: new Date().toISOString(),
  };
}

/** 统计通道：只触发统计工作流，不改 cron 分钟、不写 KV、不受全天跳过影响 */
async function runReport(env) {
  const res = await dispatchWithRetry(env, 3, REPORT_WORKFLOW);
  return {
    channel: 'report',
    workflow: REPORT_WORKFLOW,
    triggered: res.ok,
    status: res.status,
    body: res.body,
    at: new Date().toISOString(),
  };
}

export default {
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(
      (async () => {
        const cron = String(controller.cron || '');

        // ---- 统计通道：19:50 独立跑，和刷步数的跳过标记互不影响 ----
        if (isReportCron(cron)) {
          const result = await runReport(env);
          console.log(JSON.stringify(result));
          return;
        }

        // ---- 全天跳过：主通道和兜底通道都认这一条 ----
        const skip = await skippedDay(env);
        if (skip) {
          console.log(JSON.stringify({ skipped: 'day marked as skip', ...skip, cron }));
          return;
        }

        // ---- 兜底通道：22:59 那条 ----
        if (isFallbackCron(cron)) {
          const result = await runFallback(env);
          console.log(JSON.stringify(result));
          return;
        }

        // ---- 主通道：只在目标小时跑 ----
        const now = new Date();
        const utcHour = now.getUTCHours();
        const hours = TARGET_HOURS_UTC;

        if (!hours.includes(utcHour)) {
          console.log(JSON.stringify({ skipped: 'hour not targeted', utcHour, cron }));
          return;
        }

        const dateKey = now.toISOString().slice(0, 10);
        const base = { channel: 'primary', utcDate: dateKey, utcHour, cron };

        // KV 按「仓库 + 日期 + 小时」去重：一小时只跑一次
        const kvKey = `fired:${repoOf(env)}:${dateKey}:${utcHour}`;
        if (env.STATE) {
          let done = null;
          try {
            done = await env.STATE.get(kvKey);
          } catch (e) {
            // 读失败就不挡，宁可多跑一次也不要漏跑
            done = null;
          }
          if (done) {
            console.log(JSON.stringify({ skipped: 'already fired this hour', ...base }));
            return;
          }
        }

        const prev = await lastRun(env);
        if (prev && prev.seconds < DEDUPE_WINDOW_SEC) {
          console.log(
            JSON.stringify({ skipped: 'recent run exists', lastRun: prev, ...base }),
          );
          return;
        }

        const res = await dispatchWithRetry(env);
        const result = {
          ...base,
          triggered: res.ok,
          status: res.status,
          body: res.body,
          previousRun: prev ? { id: prev.id, created_at: prev.created_at } : null,
          at: new Date().toISOString(),
        };

        if (res.ok && env.STATE) {
          try {
            await env.STATE.put(kvKey, new Date().toISOString(), {
              expirationTtl: 60 * 60 * 26,
            });
          } catch (e) {
            // 记账失败只影响本轮去重，不阻断后续
          }
        }

        // 跑成功后把分钟换成新的随机值，保留兜底条目
        if (res.ok) {
          const current = parseCronMinute(cron);
          const next = nextRandomMinute(current);
          result.prevMinute = current;
          result.nextMinute = next;
          result.cronUpdate = await updateCronSchedule(env, next);
        }

        console.log(JSON.stringify(result));
      })(),
    );
  },

  // 手动入口：GET /?key=<TRIGGER_KEY>，立即触发，不看分钟
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname !== '/') {
      return new Response('Not Found', { status: 404 });
    }
    if (env.TRIGGER_KEY && url.searchParams.get('key') !== env.TRIGGER_KEY) {
      return new Response('Forbidden', { status: 403 });
    }
    // ?workflow=report 走统计工作流；不参与刷步数的去重窗口
    const report = url.searchParams.get('workflow') === 'report';
    const workflow = report ? REPORT_WORKFLOW : workflowOf(env);
    const prev = report ? null : await lastRun(env);
    if (prev && prev.seconds < DEDUPE_WINDOW_SEC) {
      return new Response(
        JSON.stringify({ triggered: false, reason: 'recent run exists', lastRun: prev }, null, 2),
        { status: 200, headers: { 'content-type': 'application/json; charset=utf-8' } },
      );
    }
    const res = await dispatchWithRetry(env, 3, workflow);
    return new Response(
      JSON.stringify(
        { workflow, triggered: res.ok, status: res.status, body: res.body, at: new Date().toISOString() },
        null,
        2,
      ),
      {
        status: res.ok ? 200 : 502,
        headers: { 'content-type': 'application/json; charset=utf-8' },
      },
    );
  },
};

export const __test = {
  TARGET_HOURS_UTC,
  FALLBACK_CRON,
  REPORT_CRON,
  MINUTE_RANGE,
  parseCronMinute,
  nextRandomMinute,
  isFallbackCron,
  isPrimaryCron,
  isReportCron,
  updateCronSchedule,
  runFallback,
  runReport,
  skippedDay,
  beijingDateKey,
};
