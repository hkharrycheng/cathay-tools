// j09-cathay-proxy
// Cloudflare Worker for Cathay Staff Tickets (J09)
// - GET  /api/health          → ping
// - POST /api/paid            → { records: { <record_id>: <yHk> }, statuses: { <record_id>: <status> }, updatedAt: iso }
//                                Updates Tickets table "Y HK$" (number) and "Final Status" (select)
// - GET  /api/media?token=    → streams Bitable attachment bytes (image) through this proxy
//
// Auth (ref J14 pattern): supports FEISHU_PAT first, then app_id/app_secret
// Secrets (wrangler secret put):
//   FEISHU_PAT         = <Personal Access Token, preferred>
//   FEISHU_APP_ID      = <app id, fallback>
//   FEISHU_APP_SECRET  = <app secret, fallback>
//
// Env vars:
//   BASE_TOKEN   = C2x4byTkEaN3Ths9FXwcagDSn5e
//   TICKETS_TABLE = tbl97F6lmemjat8V
//   Y_HK_FIELD   = "Y HK$"
//   CORS_ORIGIN  = https://hkharrycheng.github.io
//   GITHUB_TOKEN = <PAT with repo scope>  (for dispatching regen workflow)
//   GITHUB_REPO  = hkharrycheng/cathay-tools

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

// ---- raw snapshot: 用 Worker 的 FEISHU_PAT 抓四張表，寫入 repo 供 Actions 離線重生 ----
function b64utf8(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 8192) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192));
  }
  return btoa(bin);
}

async function listRecords(env, token, tableId) {
  const out = [];
  let pageToken = '';
  for (let guard = 0; guard < 40; guard++) {
    let u = `https://open.feishu.cn/open-apis/bitable/v1/apps/${env.BASE_TOKEN}/tables/${tableId}/records?page_size=100`;
    if (pageToken) u += '&page_token=' + encodeURIComponent(pageToken);
    const r = await fetch(u, {
      headers: { 'Authorization': 'Bearer ' + token, 'User-Agent': 'j09-cathay-proxy' },
    });
    const j = await r.json();
    if (j.code !== 0) throw new Error('list ' + tableId + ': ' + (j.msg || j.code));
    out.push(...((j.data && j.data.items) || []));
    if (j.data && j.data.has_more) pageToken = j.data.page_token; else break;
  }
  return out;
}

async function ghPutFile(env, path, text, message) {
  const base = `https://api.github.com/repos/${env.GITHUB_REPO}/contents/${path}`;
  const headers = {
    'Authorization': 'Bearer ' + env.GITHUB_TOKEN,
    'Accept': 'application/vnd.github+json',
    'Content-Type': 'application/json',
    'User-Agent': 'j09-cathay-proxy',
  };
  let sha = null;
  const g = await fetch(base + '?ref=main', { headers });
  if (g.ok) sha = (await g.json()).sha;
  else if (g.status !== 404) return { ok: false, status: g.status, path };
  const body = { message, branch: 'main', content: b64utf8(text) };
  if (sha) body.sha = sha;
  const p = await fetch(base, { method: 'PUT', headers, body: JSON.stringify(body) });
  if (!p.ok) {
    let d = '';
    try { d = (await p.text()).slice(0, 200); } catch (e) { d = ''; }
    return { ok: false, status: p.status, detail: d, path };
  }
  const j = await p.json();
  return { ok: true, path, sha: j.content && j.content.sha };
}

async function dispatchRegen(env) {
  if (!env.GITHUB_TOKEN || !env.GITHUB_REPO) return { skipped: 'no github config' };
  try {
    const r = await fetch(`https://api.github.com/repos/${env.GITHUB_REPO}/actions/workflows/regen-cathay.yml/dispatches`, {
      method: 'POST',
      headers: {
        'Authorization': 'Bearer ' + env.GITHUB_TOKEN,
        'Accept': 'application/vnd.github+json',
        'Content-Type': 'application/json',
        'User-Agent': 'j09-cathay-proxy',
      },
      body: JSON.stringify({ ref: 'main' }),
    });
    if (r.ok) return { dispatched: true, status: r.status };
    let detail = '';
    try { detail = (await r.text()).slice(0, 200); } catch (e) { detail = ''; }
    return { dispatched: false, status: r.status, detail: detail };
  } catch (e) {
    return { dispatched: false, error: e.message };
  }
}

async function getFeishuToken(env) {
  if (env.FEISHU_PAT) return env.FEISHU_PAT;
  // Fallback: app_id + app_secret → tenant_access_token
  if (env.FEISHU_APP_ID && env.FEISHU_APP_SECRET) {
    const r = await fetch('https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ app_id: env.FEISHU_APP_ID, app_secret: env.FEISHU_APP_SECRET }),
    });
    const j = await r.json();
    if (j.code !== 0) throw new Error('tenant_token: ' + (j.msg || j.code));
    return j.tenant_access_token;
  }
  throw new Error('No FEISHU_PAT or FEISHU_APP_ID/SECRET configured');
}

function getPlanTable(env) { return env.PLAN_TABLE || 'tblCISrHCFswpWjv'; }
function getTripsTable(env) { return env.TRIPS_TABLE || 'tblW8jSdaVe6uF31'; }
function getSightTable(env) { return env.SIGHT_TABLE || 'tbluzdjU7KLl0ddY'; }
function getSightDetailTable(env) { return env.SIGHT_DETAIL_TABLE || 'tblfWS5BYexjXFdF'; }

function xhsValue(v) {
  if (!v) return null;
  return { link: String(v), text: String(v) };
}

function jsonBody(obj, status) {
  return new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: { ...CORS, 'Content-Type': 'application/json' },
  });
}

async function feishuRecord(env, token, tableId, method, rid, fields) {
  const r = await fetch(
    `https://open.feishu.cn/open-apis/bitable/v1/apps/${env.BASE_TOKEN}/tables/${tableId}/records/${rid || ''}`,
    {
      method,
      headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: fields ? JSON.stringify({ fields }) : undefined,
    });
  return r.json();
}

// 讀取行程總表某記錄目前連結嘅計劃行程 record id 陣列
async function tripLinkIds(env, token, tripId) {
  const j = await feishuRecord(env, token, getTripsTable(env), 'GET', tripId);
  const link = j.data && j.data.record && j.data.record.fields && j.data.record.fields['計劃行程'];
  if (Array.isArray(link) && link.length && Array.isArray(link[0].record_ids)) return link[0].record_ids;
  if (Array.isArray(link)) return link.map(x => (typeof x === 'object' ? x.id : x)).filter(Boolean);
  return [];
}

// 五張表（含 Trips）抓最新 live 資料，覆寫 repo raw 快照（regen 係依快照重生，唔係直連飛書）
async function refreshRaw(env, token) {
  const tables = {
    [env.TICKETS_TABLE || 'tbl97F6lmemjat8V']: 'tickets',
    [env.PASSENGERS_TABLE || 'tbleF9mFy3Kfyo77']: 'passengers',
    [getTripsTable(env)]: 'trips',
    [getPlanTable(env)]: 'plan',
    [env.REQ_TABLE || 'tblsRYPi1RrCfokq']: 'req',
    [env.REST_TABLE || 'tblA0KtM62Dv3SmF']: 'rest',
    [env.DETAIL_TABLE || 'tbl31S5BiBRJW4oO']: 'detail',
    [env.VISIT_TABLE || 'tblg73ausDXuyg2V']: 'visit',
    [getSightTable(env)]: 'sight',
    [getSightDetailTable(env)]: 'sightdetail',
  };
  const snap = { generatedAt: new Date().toISOString(), baseToken: env.BASE_TOKEN, tables: {} };
  for (const tid of Object.keys(tables)) snap.tables[tid] = await listRecords(env, token, tid);
  return ghPutFile(env, 'data/feishu_raw.json', JSON.stringify(snap), 'chore: refresh raw snapshot after plan write');
}

// 寫入成功後：刷新 raw 快照 → 觸發 Actions 重生 .json；body.sync===false 時跳過（批次寫完由前端統一 sync）
async function maybeSync(env, token, body, okCount) {
  if (!okCount) return { skipped: 'no records pushed' };
  if (body && body.sync === false) return { skipped: 'sync:false' };
  if (!env.GITHUB_TOKEN || !env.GITHUB_REPO) return { skipped: 'no github config' };
  let put = null;
  try { put = await refreshRaw(env, token); } catch (e) { return { raw: false, error: e.message }; }
  if (!put.ok) return { raw: false, put };
  return await dispatchRegen(env);
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (req.method === 'OPTIONS') return new Response('', { headers: CORS });

    if (url.pathname === '/api/health') {
      return new Response(JSON.stringify({ ok: true, ts: Date.now() }), {
        headers: { ...CORS, 'Content-Type': 'application/json' },
      });
    }

    // 附件素材代理：Bitable 附件 file_token → 直接回傳圖片 bytes（對齊 j07 生產做法）
    if (url.pathname === '/api/media') {
      const fid = url.searchParams.get('token');
      if (!fid) return new Response(JSON.stringify({ ok: false, error: 'missing token' }), { status: 400, headers: { ...CORS, 'Content-Type': 'application/json' } });
      let token;
      try { token = await getFeishuToken(env); }
      catch (e) { return new Response(JSON.stringify({ ok: false, error: 'auth failed: ' + e.message }), { status: 500, headers: { ...CORS, 'Content-Type': 'application/json' } }); }
      const r = await fetch(`https://open.feishu.cn/open-apis/drive/v1/medias/${encodeURIComponent(fid)}/download`, {
        headers: { 'Authorization': 'Bearer ' + token, 'User-Agent': 'j09-cathay-proxy' },
      });
      if (!r.ok) {
        let d = '';
        try { d = await r.text(); } catch (e) { d = ''; }
        return new Response(JSON.stringify({ ok: false, error: 'media fetch ' + r.status, detail: d.slice(0, 200) }), { status: 502, headers: { ...CORS, 'Content-Type': 'application/json' } });
      }
      return new Response(r.body, {
        headers: { ...CORS, 'Content-Type': r.headers.get('Content-Type') || 'image/jpeg', 'Cache-Control': 'public, max-age=86400' },
      });
    }

    if (url.pathname === '/api/refresh' && req.method === 'POST') {
      // 1) 抓飛書四張表做 raw 快照；2) 推 repo；3) 觸發 Actions 用快照重生 JSON
      if (!env.GITHUB_TOKEN || !env.GITHUB_REPO) {
        return new Response(JSON.stringify({ ok: false, error: 'Worker 未設定 GITHUB_TOKEN／GITHUB_REPO' }), { status: 500, headers: { ...CORS, 'Content-Type': 'application/json' } });
      }
      let token;
      try { token = await getFeishuToken(env); }
      catch (e) { return new Response(JSON.stringify({ ok: false, error: '飛書認證失敗：' + e.message }), { status: 500, headers: { ...CORS, 'Content-Type': 'application/json' } }); }

      const tables = {
        [env.TICKETS_TABLE || 'tbl97F6lmemjat8V']: 'tickets',
        [env.PASSENGERS_TABLE || 'tbleF9mFy3Kfyo77']: 'passengers',
        [getTripsTable(env)]: 'trips',
        [getPlanTable(env)]: 'plan',
        [env.REQ_TABLE || 'tblsRYPi1RrCfokq']: 'req',
        [env.REST_TABLE || 'tblA0KtM62Dv3SmF']: 'rest',
        [env.DETAIL_TABLE || 'tbl31S5BiBRJW4oO']: 'detail',
        [env.VISIT_TABLE || 'tblg73ausDXuyg2V']: 'visit',
        [getSightTable(env)]: 'sight',
        [getSightDetailTable(env)]: 'sightdetail',
      };
      const counts = {};
      let snap;
      try {
        snap = { generatedAt: new Date().toISOString(), baseToken: env.BASE_TOKEN, tables: {} };
        for (const tid of Object.keys(tables)) {
          snap.tables[tid] = await listRecords(env, token, tid);
          counts[tables[tid]] = snap.tables[tid].length;
        }
      } catch (e) {
        return new Response(JSON.stringify({ ok: false, error: '讀飛書失敗：' + e.message }), { status: 500, headers: { ...CORS, 'Content-Type': 'application/json' } });
      }

      const put = await ghPutFile(env, 'data/feishu_raw.json', JSON.stringify(snap), 'chore: refresh feishu raw snapshot for regen');
      if (!put.ok) {
        return new Response(JSON.stringify({ ok: false, error: '寫入 raw 快照失敗（HTTP ' + put.status + '）', put }), { status: 500, headers: { ...CORS, 'Content-Type': 'application/json' } });
      }

      const d = await dispatchRegen(env);
      const failed = d.skipped || !d.dispatched;
      let err = null;
      if (d.skipped) err = 'Worker 未設定 GITHUB_TOKEN／GITHUB_REPO';
      else if (!d.dispatched) err = 'GitHub dispatch 失敗（HTTP ' + (d.status || '?') + '）' + (d.detail || d.error ? '：' + (d.detail || d.error) : '');
      return new Response(JSON.stringify({ ok: !failed, error: err, counts, put, ...d }), {
        status: failed ? 500 : 200,
        headers: { ...CORS, 'Content-Type': 'application/json' },
      });
    }

    if (url.pathname === '/api/paid' && req.method === 'POST') {
      let body;
      try { body = await req.json(); } catch (e) {
        return new Response(JSON.stringify({ ok: false, error: 'bad json' }), { status: 400, headers: { ...CORS, 'Content-Type': 'application/json' } });
      }
      const records = body.records || {};
      const statuses = body.statuses || {};
      const ids = [...new Set([...Object.keys(records), ...Object.keys(statuses)])];
      if (!ids.length) return new Response(JSON.stringify({ ok: false, error: 'empty records/statuses' }), { status: 400, headers: { ...CORS, 'Content-Type': 'application/json' } });

      let token;
      try { token = await getFeishuToken(env); }
      catch (e) { return new Response(JSON.stringify({ ok: false, error: 'auth failed: ' + e.message }), { status: 500, headers: { ...CORS, 'Content-Type': 'application/json' } }); }

      const statusAllowed = ['Accepted', 'Rejected', 'No Show', ''];
      const statusField = env.STATUS_FIELD || 'Final Status';

      let ok = 0, fail = 0;
      const errors = [];
      for (const rid of ids) {
        const fields = {};
        let valid = false;
        if (records[rid] != null) {
          const v = Number(records[rid]);
          if (isNaN(v) || v < 0) { fail++; errors.push(rid + ': bad paid value'); continue; }
          fields[env.Y_HK_FIELD] = v;
          valid = true;
        }
        if (statuses[rid] != null) {
          const s = String(statuses[rid]);
          if (statusAllowed.indexOf(s) < 0) { fail++; errors.push(rid + ': bad status ' + s); continue; }
          fields[statusField] = s === '' ? null : s;
          valid = true;
        }
        if (!valid) continue;
        try {
          const r = await fetch(
            `https://open.feishu.cn/open-apis/bitable/v1/apps/${env.BASE_TOKEN}/tables/${env.TICKETS_TABLE}/records/${rid}`,
            {
              method: 'PUT',
              headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' },
              body: JSON.stringify({ fields }),
            });
          const j = await r.json();
          if (j.code === 0) ok++;
          else { fail++; errors.push(rid + ': ' + (j.msg || j.code)); }
        } catch (e) { fail++; errors.push(rid + ': ' + e.message); }
      }
      // After successful push, auto-trigger cathay.json regeneration
      let regen = { skipped: 'no records pushed' };
      if (ok > 0) {
        regen = await dispatchRegen(env);
      }
      return new Response(JSON.stringify({ ok, fail, errors: errors.slice(0, 10), updatedAt: new Date().toISOString(), regen }), {
        headers: { ...CORS, 'Content-Type': 'application/json' },
      });
    }

    if (url.pathname === '/api/plan-status' && req.method === 'POST') {
      let body;
      try { body = await req.json(); } catch (e) {
        return new Response(JSON.stringify({ ok: false, error: 'bad json' }), { status: 400, headers: { ...CORS, 'Content-Type': 'application/json' } });
      }
      const records = body.records || {};
      const ids = Object.keys(records);
      if (!ids.length) return new Response(JSON.stringify({ ok: false, error: 'empty records' }), { status: 400, headers: { ...CORS, 'Content-Type': 'application/json' } });

      let token;
      try { token = await getFeishuToken(env); }
      catch (e) { return new Response(JSON.stringify({ ok: false, error: 'auth failed: ' + e.message }), { status: 500, headers: { ...CORS, 'Content-Type': 'application/json' } }); }

      const allowed = ['Completed', 'Pending', 'InProgress', 'Skipped', 'Spare'];
      const planTable = env.PLAN_TABLE || 'tblCISrHCFswpWjv';
      const statusField = env.PLAN_STATUS_FIELD || '\u72c0\u614b';
      // 前端內部代碼 → 中文選項，避免自動生出英文選項
      const statusMap = { Completed: '\u5df2\u5b8c\u6210', Pending: '\u7b49\u5f85\u4e2d', InProgress: '\u9032\u884c\u4e2d', Skipped: '\u8df3\u904e', Spare: '\u5099\u7528' };

      let ok = 0, fail = 0;
      const errors = [];
      for (const rid of ids) {
        const v = String(records[rid]);
        if (allowed.indexOf(v) < 0) { fail++; errors.push(rid + ': bad status ' + v); continue; }
        try {
          const r = await fetch(
            `https://open.feishu.cn/open-apis/bitable/v1/apps/${env.BASE_TOKEN}/tables/${planTable}/records/${rid}`,
            {
              method: 'PUT',
              headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' },
              body: JSON.stringify({ fields: { [statusField]: statusMap[v] } }),
            });
          const j = await r.json();
          if (j.code === 0) ok++;
          else { fail++; errors.push(rid + ': ' + (j.msg || j.code)); }
        } catch (e) { fail++; errors.push(rid + ': ' + e.message); }
      }
      const regen = await maybeSync(env, token, body, ok);
      return new Response(JSON.stringify({ ok, fail, errors: errors.slice(0, 10), updatedAt: new Date().toISOString(), regen }), {
        headers: { ...CORS, 'Content-Type': 'application/json' },
      });
    }

    // v1.20: 行程改天數 / 時間 → 寫回「計劃行程」表（天數 + 時間 兩欄）
    if (url.pathname === '/api/plan-edit' && req.method === 'POST') {
      let body;
      try { body = await req.json(); } catch (e) {
        return new Response(JSON.stringify({ ok: false, error: 'bad json' }), { status: 400, headers: { ...CORS, 'Content-Type': 'application/json' } });
      }
      const records = body.records || {};
      const ids = Object.keys(records);
      if (!ids.length) return new Response(JSON.stringify({ ok: false, error: 'empty records' }), { status: 400, headers: { ...CORS, 'Content-Type': 'application/json' } });

      let token;
      try { token = await getFeishuToken(env); }
      catch (e) { return new Response(JSON.stringify({ ok: false, error: 'auth failed: ' + e.message }), { status: 500, headers: { ...CORS, 'Content-Type': 'application/json' } }); }

      const planTable = env.PLAN_TABLE || 'tblCISrHCFswpWjv';
      const dayField = env.PLAN_DAY_FIELD || '\u5929\u6578';
      const timeField = env.PLAN_TIME_FIELD || '\u6642\u9593';

      let ok = 0, fail = 0;
      const errors = [];
      for (const rid of ids) {
        const rec = records[rid] || {};
        const day = String(rec.day || '');
        const time = String(rec.time || '');
        if (!/^\u7b2c[1-9]\u5929$/.test(day)) { fail++; errors.push(rid + ': bad day ' + day); continue; }
        if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) { fail++; errors.push(rid + ': bad time ' + time); continue; }
        try {
          const r = await fetch(
            `https://open.feishu.cn/open-apis/bitable/v1/apps/${env.BASE_TOKEN}/tables/${planTable}/records/${rid}`,
            {
              method: 'PUT',
              headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' },
              body: JSON.stringify({ fields: { [dayField]: day, [timeField]: time } }),
            });
          const j = await r.json();
          if (j.code === 0) ok++;
          else { fail++; errors.push(rid + ': ' + (j.msg || j.code)); }
        } catch (e) { fail++; errors.push(rid + ': ' + e.message); }
      }
      const regen = await maybeSync(env, token, body, ok);
      return new Response(JSON.stringify({ ok, fail, errors: errors.slice(0, 10), updatedAt: new Date().toISOString(), regen }), {
        headers: { ...CORS, 'Content-Type': 'application/json' },
      });
    }

    // v1.33: 修改行程文字（活動／行程／備註／小紅書連結）→ 寫回「計劃行程」表
    if (url.pathname === '/api/plan-fields' && req.method === 'POST') {
      let body;
      try { body = await req.json(); } catch (e) { return jsonBody({ ok: false, error: 'bad json' }, 400); }
      const records = body.records || {};
      const ids = Object.keys(records);
      if (!ids.length) return jsonBody({ ok: false, error: 'empty records' }, 400);

      let token;
      try { token = await getFeishuToken(env); }
      catch (e) { return jsonBody({ ok: false, error: 'auth failed: ' + e.message }, 500); }

      const planTable = getPlanTable(env);
      const fieldMap = { activity: '活動', plan: '行程', note: '備註', xhs: '小紅書參考連結' };
      let ok = 0, fail = 0;
      const errors = [];
      for (const rid of ids) {
        const src = records[rid] || {};
        const fields = {};
        for (const k of Object.keys(fieldMap)) {
          const v = src[k];
          if (v === undefined) continue;
          if (k === 'xhs') { fields[fieldMap[k]] = xhsValue(v); }
          else { fields[fieldMap[k]] = (v === null || v === '') ? '' : String(v); }
        }
        try {
          const j = await feishuRecord(env, token, planTable, 'PUT', rid, fields);
          if (j.code === 0) ok++;
          else { fail++; errors.push(rid + ': ' + (j.msg || j.code)); }
        } catch (e) { fail++; errors.push(rid + ': ' + e.message); }
      }
      const regen = await maybeSync(env, token, body, ok);
      return jsonBody({ ok, fail, errors: errors.slice(0, 10), updatedAt: new Date().toISOString(), regen });
    }

    // v1.33: 上傳行程圖片附件 → 追加到「圖片詳細」欄
    if (url.pathname === '/api/plan-image' && req.method === 'POST') {
      let token;
      try { token = await getFeishuToken(env); }
      catch (e) { return jsonBody({ ok: false, error: 'auth failed: ' + e.message }, 500); }

      let fd;
      try { fd = await req.formData(); } catch (e) { return jsonBody({ ok: false, error: 'bad form' }, 400); }
      const rid = fd.get('record_id');
      const file = fd.get('file');
      if (!rid || !file || !file.size) return jsonBody({ ok: false, error: 'missing record_id or file' }, 400);

      const bytes = await file.arrayBuffer();
      const fname = file.name || 'image.jpg';
      const boundary = '----j09' + Math.random().toString(16).slice(2);
      const head =
        `--${boundary}\r\nContent-Disposition: form-data; name="file_name"\r\n\r\n${fname}\r\n` +
        `--${boundary}\r\nContent-Disposition: form-data; name="parent_node"\r\n\r\n${env.BASE_TOKEN}\r\n` +
        `--${boundary}\r\nContent-Disposition: form-data; name="parent_type"\r\n\r\nbitable_file\r\n` +
        `--${boundary}\r\nContent-Disposition: form-data; name="size"\r\n\r\n${bytes.byteLength}\r\n` +
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${encodeURIComponent(fname)}"\r\nContent-Type: ${file.type || 'image/jpeg'}\r\n\r\n`;
      const upBody = new Blob([head, bytes, `\r\n--${boundary}--\r\n`]);

      const up = await fetch('https://open.feishu.cn/open-apis/drive/v1/medias/upload_all', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': `multipart/form-data; boundary=${boundary}` },
        body: upBody,
      });
      const upj = await up.json();
      if (upj.code !== 0) return jsonBody({ ok: false, error: 'upload ' + (upj.msg || upj.code) }, 502);
      const file_token = upj.data && upj.data.file_token;

      const appBody = { attachments: { [rid]: { '圖片詳細': [{ file_token }] } } };
      const ap = await fetch(`https://open.feishu.cn/open-apis/base/v3/bases/${env.BASE_TOKEN}/tables/${getPlanTable(env)}/append_attachments`, {
        method: 'POST',
        headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify(appBody),
      });
      const apj = await ap.json();
      if (apj.code !== 0) return jsonBody({ ok: false, error: 'attach ' + (apj.msg || apj.code) }, 502);
      const regen = await maybeSync(env, token, null, 1);
      return jsonBody({ ok: true, file_token, file_name: fname, regen });
    }

    // v1.33: 寫入後觸發雲端重生（同 /api/refresh）
    if (url.pathname === '/api/plan-sync' && req.method === 'POST') {
      if (!env.GITHUB_TOKEN || !env.GITHUB_REPO) return jsonBody({ ok: false, error: 'Worker 未設定 GITHUB_TOKEN／GITHUB_REPO' }, 500);
      let token;
      try { token = await getFeishuToken(env); }
      catch (e) { return jsonBody({ ok: false, error: '飛書認證失敗：' + e.message }, 500); }
      const tables = {
        [env.TICKETS_TABLE || 'tbl97F6lmemjat8V']: 'tickets',
        [env.PASSENGERS_TABLE || 'tbleF9mFy3Kfyo77']: 'passengers',
        [getTripsTable(env)]: 'trips',
        [getPlanTable(env)]: 'plan',
        [env.REQ_TABLE || 'tblsRYPi1RrCfokq']: 'req',
        [env.REST_TABLE || 'tblA0KtM62Dv3SmF']: 'rest',
        [env.DETAIL_TABLE || 'tbl31S5BiBRJW4oO']: 'detail',
        [env.VISIT_TABLE || 'tblg73ausDXuyg2V']: 'visit',
        [getSightTable(env)]: 'sight',
        [getSightDetailTable(env)]: 'sightdetail',
      };
      const snap = { generatedAt: new Date().toISOString(), baseToken: env.BASE_TOKEN, tables: {} };
      const counts = {};
      try {
        for (const tid of Object.keys(tables)) {
          snap.tables[tid] = await listRecords(env, token, tid);
          counts[tables[tid]] = snap.tables[tid].length;
        }
      } catch (e) { return jsonBody({ ok: false, error: '讀飛書失敗：' + e.message }, 500); }
      const put = await ghPutFile(env, 'data/feishu_raw.json', JSON.stringify(snap), 'chore: refresh feishu raw snapshot for regen');
      if (!put.ok) return jsonBody({ ok: false, error: '寫入 raw 快照失敗（HTTP ' + put.status + '）', put }, 500);
      const d = await dispatchRegen(env);
      const failed = d.skipped || !d.dispatched;
      return jsonBody({ ok: !failed, counts, put, ...d }, failed ? 500 : 200);
    }

    // v1.33: 刪除行程活動，並從所屬行程總表連結移除
    if (url.pathname === '/api/plan-delete' && req.method === 'POST') {
      let body;
      try { body = await req.json(); } catch (e) { return jsonBody({ ok: false, error: 'bad json' }, 400); }
      const rid = body.record_id;
      const tripId = body.tripId;
      if (!rid) return jsonBody({ ok: false, error: 'missing record_id' }, 400);

      let token;
      try { token = await getFeishuToken(env); }
      catch (e) { return jsonBody({ ok: false, error: 'auth failed: ' + e.message }, 500); }

      if (tripId) {
        try {
          const cur = await tripLinkIds(env, token, tripId);
          const next = cur.filter(x => x !== rid);
          if (next.length !== cur.length) {
            await feishuRecord(env, token, getTripsTable(env), 'PUT', tripId, { '計劃行程': next });
          }
        } catch (e) { /* 連結清理失敗不阻擋刪除 */ }
      }
      const j = await feishuRecord(env, token, getPlanTable(env), 'DELETE', rid);
      if (j.code !== 0) return jsonBody({ ok: false, error: j.msg || j.code }, 500);
      const regen = await maybeSync(env, token, body, 1);
      return jsonBody({ ok: true, record_id: rid, regen });
    }

    // v1.33: 新增行程活動，並連結到所屬行程總表
    if (url.pathname === '/api/plan-create' && req.method === 'POST') {
      let body;
      try { body = await req.json(); } catch (e) { return jsonBody({ ok: false, error: 'bad json' }, 400); }
      const { tripId, activity, nature, day, time, plan, note, xhs } = body;
      if (!activity) return jsonBody({ ok: false, error: '請填活動名' }, 400);
      if (!/^\u7b2c[1-9]\u5929$/.test(String(day || ''))) return jsonBody({ ok: false, error: 'bad day' }, 400);
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(String(time || ''))) return jsonBody({ ok: false, error: 'bad time' }, 400);

      let token;
      try { token = await getFeishuToken(env); }
      catch (e) { return jsonBody({ ok: false, error: 'auth failed: ' + e.message }, 500); }

      const fields = {
        '活動': String(activity),
        '活動性質': String(nature || ''),
        '天數': String(day),
        '時間': String(time),
        '行程': String(plan || ''),
        '備註': String(note || ''),
        '小紅書參考連結': xhsValue(xhs),
        '狀態': '等待中',
      };
      const j = await feishuRecord(env, token, getPlanTable(env), 'POST', null, fields);
      if (j.code !== 0) return jsonBody({ ok: false, error: j.msg || j.code }, 500);
      const rid = j.data.record.record_id;

      if (tripId) {
        try {
          const cur = await tripLinkIds(env, token, tripId);
          if (cur.indexOf(rid) < 0) {
            await feishuRecord(env, token, getTripsTable(env), 'PUT', tripId, { '計劃行程': cur.concat(rid) });
          }
        } catch (e) { /* 連結失敗不回滾記錄 */ }
      }
      const regen = await maybeSync(env, token, body, 1);
      return jsonBody({ ok: true, record_id: rid, date: '', regen });
    }

    return new Response('not found', { status: 404, headers: CORS });
  },
};
