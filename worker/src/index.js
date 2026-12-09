/**
 * mimotion 定时触发器 —— 用 Cloudflare Worker 代替 GitHub Actions 原生的 schedule
 *
 * GitHub 的 schedule 在 fork 仓库上不可靠：会延迟 2–10 小时，甚至直接丢事件。
 * 这个 Worker 由 Cloudflare Cron 唤醒，转而调用 GitHub 的 workflow_dispatch。
 *
 * 两种工作模式，由环境变量 SELF_UPDATE_CRON 切换：
 *
 *   模式二（SELF_UPDATE_CRON=true，默认、推荐）—— 等价于原来的 cron.yml
 *     cron 形如 "37 0,4,7,10,12,14 * * *"，每次跑完调 Cloudflare API 把分钟改成新的随机值。
 *     每天只唤醒 6 次，需要 CF_API_TOKEN（Workers Scripts:Edit）。
 *
 *   模式一（SELF_UPDATE_CRON=false）—— 扫描法
 *     cron 形如 "* 0,4,7,10,12,14 * * *"，每小时每分钟唤醒一次，
 *     用 HMAC 算出当小时的随机目标分钟，命中才触发，靠 KV 保证每小时只跑一次。
 *     不需要 CF_API_TOKEN。
 */

const DEFAULT_REPO = 'JACYI/mimotion';
const DEFAULT_WORKFLOW = 'brush_step.yml';
const DEFAULT_REF = 'master';

/** 仓库 / workflow / 分支都可用环境变量覆盖，fork 后不用改代码 */
const repoOf = (env) => env.REPO || DEFAULT_REPO;
const workflowOf = (env) => env.WORKFLOW_FILE || DEFAULT_WORKFLOW;
const refOf = (env) => env.REF || DEFAULT_REF;


// 目标小时（UTC），对应北京时间 08 / 12 / 15 / 18 / 20 / 22 点
const TARGET_HOURS_UTC = [0, 4, 7, 10, 12, 14];

// 目标小时拼成 cron 字符串用（自改 cron 模式）
const HOURS_CRON = TARGET_HOURS_UTC.join(',');


// 目标分钟取值范围：0 ~ 54，避免跨到下一个小时
const MINUTE_RANGE = 55;

// 距离上一次运行小于这个秒数就跳过，防止重复提交
const DEDUPE_WINDOW_SEC = 15 * 60;

const API = 'https://api.github.com';

function ghHeaders(env) {
  return {
    Authorization: `Bearer ${env.GH_TOKEN}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'mimotion-cf-trigger',
    'Content-Type': 'application/json',
  };
}

/** 用 HMAC 算当小时的目标分钟：同一天同一小时结果固定，跨天跨小时随机 */
async function targetMinute(dateKey, hour, seed) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(seed),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(`${dateKey}#${hour}`));
  const b = new Uint8Array(sig);
  const n = ((b[0] << 24) | (b[1] << 16) | (b[2] << 8) | b[3]) >>> 0;
  return n % MINUTE_RANGE;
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

async function dispatch(env) {
  const url = `${API}/repos/${repoOf(env)}/actions/workflows/${workflowOf(env)}/dispatches`;
  const res = await fetch(url, {
    method: 'POST',
    headers: ghHeaders(env),
    body: JSON.stringify({ ref: refOf(env) }),
  });
  return { ok: res.ok, status: res.status, body: (await res.text()) || '(empty)' };
}

async function dispatchWithRetry(env, attempts = 3) {
  let last = null;
  for (let i = 0; i < attempts; i++) {
    last = await dispatch(env);
    if (last.ok) return last;
    // 404 / 422 是配置问题，重试没意义
    if (last.status === 404 || last.status === 422) return last;
    if (i < attempts - 1) {
      await new Promise((r) => setTimeout(r, 2000 * (i + 1)));
    }
  }
  return last;
}

/** 从 cron 表达式里取出分钟数，例如 "54 0,4,7 * * *" -> 54 */
function parseCronMinute(cron) {
  const m = /^(\d{1,2})\s/.exec(String(cron || ''));
  return m ? Number(m[1]) : null;
}

/** 生成一个和当前不同的随机分钟 */
function nextRandomMinute(current) {
  const buf = new Uint8Array(1);
  crypto.getRandomValues(buf);
  let m = buf[0] % 60;
  if (current !== null && m === current) {
    m = (m + 1 + (buf[0] % 29)) % 60;
  }
  return m;
}

/** 调 Cloudflare API 改写本 Worker 的 cron 分钟（自改 cron 模式用） */
async function updateCronSchedule(env, minute) {
  const account = env.CF_ACCOUNT_ID;
  const script = env.CF_SCRIPT_NAME;
  const token = env.CF_API_TOKEN;
  if (!account || !script || !token) {
    return { updated: false, reason: 'CF_ACCOUNT_ID / CF_SCRIPT_NAME / CF_API_TOKEN 未配置' };
  }
  const hours = env.TARGET_HOURS ? String(env.TARGET_HOURS) : HOURS_CRON;
  const cron = `${minute} ${hours} * * *`;
  const url = `https://api.cloudflare.com/client/v4/accounts/${account}/workers/scripts/${script}/schedules`;
  const res = await fetch(url, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify([{ cron }]),
  });
  const text = await res.text();
  return { updated: res.ok, status: res.status, cron, body: text.slice(0, 300) };
}

async function fire(env, meta) {
  const prev = await lastRun(env);
  if (prev && prev.seconds < DEDUPE_WINDOW_SEC) {
    return {
      triggered: false,
      reason: 'recent run exists, skipped',
      lastRun: prev,
      ...meta,
    };
  }
  const res = await dispatchWithRetry(env);
  return {
    triggered: res.ok,
    status: res.status,
    body: res.body,
    previousRun: prev ? { id: prev.id, event: prev.event, created_at: prev.created_at } : null,
    ...meta,
    at: new Date().toISOString(),
  };
}

export default {
  // Cloudflare Cron 入口
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(
      (async () => {
        // ---- 模式二：自改 cron（忠实复刻原 cron.yml 行为）----
        // cron 形如 "37 0,4,7,10,12,14 * * *"，每秒只在该分钟唤醒一次；
        // 跑完立刻把自己的 cron 分钟随机改成另一个值。
        if (String(env.SELF_UPDATE_CRON || '').toLowerCase() === 'true') {
          const current = parseCronMinute(controller.cron);
          const result = await fire(env, { mode: 'self-update-cron', cron: controller.cron });
          if (result.triggered) {
            const next = nextRandomMinute(current);
            result.prevMinute = current;
            result.nextMinute = next;
            result.cronUpdate = await updateCronSchedule(env, next);
          }
          console.log(JSON.stringify(result));
          return;
        }

        const now = new Date();
        const hour = now.getUTCHours();
        const minute = now.getUTCMinutes();

        // 允许用环境变量覆盖目标小时，方便调试，例如 "0"
        const hours = env.TARGET_HOURS
          ? String(env.TARGET_HOURS)
              .split(',')
              .map((s) => Number(s.trim()))
          : TARGET_HOURS_UTC;

        if (!hours.includes(hour)) {
          console.log(JSON.stringify({ skipped: 'hour not targeted', utcHour: hour }));
          return;
        }

        const dateKey = now.toISOString().slice(0, 10);
        const seed = env.RANDOM_SEED || env.TRIGGER_KEY || 'mimotion';

        // 想临时固定分钟调试，就把 FIXED_MINUTE 设成 0-54
        const target =
          env.FIXED_MINUTE !== undefined && env.FIXED_MINUTE !== ''
            ? Number(env.FIXED_MINUTE)
            : await targetMinute(dateKey, hour, seed);

        if (minute < target) {
          return;
        }

        const base = {
          utcDate: dateKey,
          utcHour: hour,
          targetMinute: target,
          currentMinute: minute,
        };

        // KV 里记一笔，保证这一小时只触发一次
        if (env.STATE) {
          const kvKey = `fired:${dateKey}:${hour}`;
          const done = await env.STATE.get(kvKey);
          if (done) {
            console.log(JSON.stringify({ skipped: 'already fired this hour', ...base }));
            return;
          }
          const result = await fire(env, base);
          if (result.triggered) {
            await env.STATE.put(kvKey, new Date().toISOString(), { expirationTtl: 60 * 60 * 26 });
          }
          console.log(JSON.stringify(result));
          return;
        }

        // 没绑 KV 时的降级：靠 GitHub 侧的 15 分钟去重兜住
        const result = await fire(env, base);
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
    const result = await fire(env, { source: 'manual' });
    return new Response(JSON.stringify(result, null, 2), {
      status: result.triggered || result.reason ? 200 : 502,
      headers: { 'content-type': 'application/json; charset=utf-8' },
    });
  },
};

export const __test = {
  targetMinute,
  TARGET_HOURS_UTC,
  parseCronMinute,
  nextRandomMinute,
  updateCronSchedule,
};
