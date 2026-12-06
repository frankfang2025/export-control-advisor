'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const systemPrompt = require('./prompt');
const tools = require('./tools');

try { process.loadEnvFile(path.join(__dirname, '.env')); } catch {}

const cfg = {
  apiKey: process.env.ANTHROPIC_API_KEY || '',
  baseUrl: (process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com').replace(/\/$/, ''),
  model: process.env.MODEL || 'claude-opus-5-5',
  port: Number(process.env.PORT) || 3000,
  host: process.env.HOST || '127.0.0.1',
  maxSearches: Number(process.env.MAX_SEARCHES) || 8,
  effort: process.env.EFFORT || 'high',
  // Public-deployment guards (0 = off). There is no login, so these cap how much API quota strangers can spend.
  perIpHourly: Number(process.env.RATE_LIMIT_PER_HOUR) || 0,
  dailyTotal: Number(process.env.DAILY_LIMIT) || 0,
  maxConcurrent: Number(process.env.MAX_CONCURRENT) || 4,
  trustProxy: process.env.TRUST_PROXY === '1',
};
const MAX_BODY = 1024 * 1024, MAX_MESSAGES = 80, MAX_ROUNDS = 10;

const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
};
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'self'",
};

const usage = { byIp: new Map(), day: '', total: 0, active: 0 };
function checkLimits(req) {
  const fail = (message) => { throw Object.assign(new Error(message), { status: 429 }); };
  const now = Date.now(), today = new Date().toISOString().slice(0, 10);
  if (usage.day !== today) { usage.day = today; usage.total = 0; usage.byIp.clear(); }
  if (usage.active >= cfg.maxConcurrent) fail('当前使用人数较多，请稍后再试。');
  if (cfg.dailyTotal && usage.total >= cfg.dailyTotal) fail('今日的提问总量已用完，请明天再来。');
  if (cfg.perIpHourly) {
    const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    const ip = (cfg.trustProxy && (req.headers['cf-connecting-ip'] || fwd)) || req.socket.remoteAddress || 'unknown';
    const recent = (usage.byIp.get(ip) || []).filter((t) => now - t < 3600e3);
    if (recent.length >= cfg.perIpHourly) fail(`提问过于频繁：每小时最多 ${cfg.perIpHourly} 个问题，请稍后再试。`);
    usage.byIp.set(ip, [...recent, now]);
  }
  usage.total++;
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...SECURITY_HEADERS });
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(Object.assign(new Error('请求内容过大'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function parseMessages(raw) {
  let body;
  try { body = JSON.parse(raw); } catch { throw Object.assign(new Error('请求格式错误'), { status: 400 }); }
  const msgs = body && body.messages;
  const valid = Array.isArray(msgs) && msgs.length > 0 && msgs.length <= MAX_MESSAGES &&
    msgs.every((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim()) &&
    msgs[msgs.length - 1].role === 'user';
  if (!valid) throw Object.assign(new Error('对话内容无效'), { status: 400 });
  return msgs.map((m) => ({ role: m.role, content: m.content }));
}

// Streams one upstream request, forwarding text/search/citation events to `emit`.
// Returns the reconstructed assistant content blocks and the stop reason.
async function streamOnce(messages, emit, signal, state) {
  const upstream = await fetch(`${cfg.baseUrl}/v1/messages`, {
    method: 'POST',
    signal,
    headers: { 'content-type': 'application/json', 'x-api-key': cfg.apiKey, 'anthropic-version': '2026-10-21' },
    body: JSON.stringify({
      model: cfg.model,
      max_tokens: 32000,
      output_config: { effort: cfg.effort },
      stream: true,
      system: systemPrompt(new Date().toISOString().slice(0, 10)),
      tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: Math.max(1, cfg.maxSearches - state.searches) }, ...tools.definitions],
      ...(state.force && { tool_choice: { type: 'none' } }),
      messages,
    }),
  });
  if (!upstream.ok) {
    let detail = '';
    try { detail = (await upstream.json()).error?.message || ''; } catch {}
    const hint = upstream.status === 401 ? 'API key 无效' : upstream.status === 429 ? '请求过于频繁或额度不足' : '模型服务返回错误';
    throw new Error(`${hint}（${upstream.status}）${detail ? '：' + detail : ''}`);
  }

  const blocks = [], jsonBuf = {};
  let stopReason = null, buf = '';
  const decoder = new TextDecoder();

  const handle = (ev) => {
    const i = ev.index;
    if (ev.type === 'content_block_start') {
      blocks[i] = structuredClone(ev.content_block);
      if (blocks[i].type === 'server_tool_use' || blocks[i].type === 'tool_use') jsonBuf[i] = '';
      if (blocks[i].type === 'text') state.blockStart = true;
    } else if (ev.type === 'content_block_delta') {
      const d = ev.delta, b = blocks[i];
      if (d.type === 'text_delta') {
        b.text += d.text;
        // Cited text arrives as separate blocks and can lose the line break before a list item, heading or table row.
        const fix = state.blockStart && state.tail && state.tail !== '\n' && /^(#{1,6} |[-*•] |\d+[.)] |\|)/.test(d.text) ? '\n' : '';
        if (d.text) { state.blockStart = false; state.tail = d.text.slice(-1); emit({ type: 'text', text: fix + d.text }); }
      }
      else if (d.type === 'input_json_delta') jsonBuf[i] += d.partial_json;
      else if (d.type === 'citations_delta') {
        (b.citations ??= []).push(d.citation);
        if (d.citation.url) emit({ type: 'cite', url: d.citation.url, title: d.citation.title || d.citation.url });
      }
      else if (d.type === 'thinking_delta') b.thinking = (b.thinking || '') + d.thinking;
      else if (d.type === 'signature_delta') b.signature = d.signature;
    } else if (ev.type === 'content_block_stop') {
      if (i in jsonBuf) {
        try { blocks[i].input = JSON.parse(jsonBuf[i] || '{}'); } catch { blocks[i].input = {}; }
        if (blocks[i].type === 'server_tool_use') state.searches++;
        if (blocks[i].type === 'server_tool_use' && blocks[i].input.query) emit({ type: 'status', message: `联网检索：${blocks[i].input.query}` });
      }
    } else if (ev.type === 'message_delta') {
      stopReason = ev.delta.stop_reason ?? stopReason;
    } else if (ev.type === 'error') {
      throw new Error(`模型服务中断：${ev.error?.message || '未知错误'}`);
    }
  };

  for await (const chunk of upstream.body) {
    buf += decoder.decode(chunk, { stream: true });
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trimEnd();
      buf = buf.slice(nl + 1);
      if (line.startsWith('data:')) handle(JSON.parse(line.slice(5)));
    }
  }
  return { blocks: blocks.filter((b) => b && !(b.type === 'text' && !b.text)), stopReason };
}

async function chat(req, res) {
  const messages = parseMessages(await readBody(req));
  if (!cfg.apiKey) throw Object.assign(new Error('服务端尚未配置 ANTHROPIC_API_KEY'), { status: 503 });
  checkLimits(req);
  usage.active++;

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform',
    'X-Accel-Buffering': 'no', ...SECURITY_HEADERS,
  });
  const emit = (ev) => res.write(`data: ${JSON.stringify(ev)}\n\n`);
  const ac = new AbortController();
  res.on('close', () => { ac.abort(); usage.active--; });

  try {
    // One user turn can take several upstream requests: a paused search turn is resumed by sending the
    // assistant message back unchanged, and lookup-tool calls are answered with tool_result blocks.
    const state = { tail: '', blockStart: false, searches: 0, nudged: false, force: false };
    for (let n = 0; ; n++) {
      const { blocks, stopReason } = await streamOnce(messages, emit, ac.signal, state);
      console.log(`[round ${n}] stop=${stopReason} blocks=${blocks.map((b) => b.type).join(',')}`);
      const more = n < MAX_ROUNDS + 4 && blocks.length;
      if (stopReason === 'pause_turn' && more) {
        messages.push({ role: 'assistant', content: blocks });
        continue;
      }
      if (stopReason === 'tool_use' && more && state.force) {
        // The lookup phase is over but the model asked for another tool: refuse it and ask for the answer again.
        const refused = blocks.filter((x) => x.type === 'tool_use').map((b) => ({ type: 'tool_result', tool_use_id: b.id, is_error: true, content: '核查阶段已经结束，本次调用没有执行。请立即根据已有的核查结果写出完整回答。' }));
        messages.push({ role: 'assistant', content: blocks }, { role: 'user', content: refused });
        continue;
      }
      if (stopReason === 'tool_use' && more && !state.force) {
        const results = [];
        for (const b of blocks.filter((x) => x.type === 'tool_use')) {
          emit({ type: 'status', message: tools.label(b.name, b.input) });
          const r = await tools.run(b.name, b.input);
          const src = !r.isError && tools.source(b.name, b.input);
          if (src) emit({ type: 'cite', ...src });
          results.push({ type: 'tool_result', tool_use_id: b.id, content: r.text, ...(r.isError && { is_error: true }) });
          if (tools.isFinal(b.name) && !r.isError) state.force = true;   // findings accepted: the next request must be the answer
        }
        // Keep the lookup phase bounded: warn two rounds before the limit, then require the answer without tools.
        if (n === MAX_ROUNDS - 3) results.push({ type: 'text', text: '提示：核查轮次即将用完。请在下一轮内一次性发出剩余的全部查询，然后调用 record_findings 并写出回答。' });
        if (n >= MAX_ROUNDS - 1) {
          state.force = true;
          results.push({ type: 'text', text: '核查轮次已用完。请立即根据已有的核查结果，按规定的结构写出完整回答；没有来得及核实的内容如实写明"未核实"。' });
        }
        messages.push({ role: 'assistant', content: blocks }, { role: 'user', content: results });
        continue;
      }
      // The model sometimes ends its turn right after the lookups without writing anything: ask once for the answer.
      if (stopReason === 'end_turn' && !blocks.some((b) => b.type === 'text') && !state.nudged) {
        state.nudged = true;
        if (blocks.length) messages.push({ role: 'assistant', content: blocks }, { role: 'user', content: '核查已经完成。请现在根据以上核查结果，按规定的结构写出完整回答。' });
        continue;
      }
      if (stopReason === 'pause_turn' || stopReason === 'tool_use') emit({ type: 'notice', message: '核查轮次已达上限，回答可能不完整。' });
      if (stopReason === 'max_tokens') emit({ type: 'notice', message: '回答达到长度上限被截断，可以让我继续。' });
      if (stopReason === 'refusal') emit({ type: 'notice', message: '模型拒绝回答该请求。' });
      break;
    }
    emit({ type: 'done' });
  } catch (err) {
    if (!ac.signal.aborted) {
      console.error('[chat]', err.message);
      emit({ type: 'error', message: err.message });
    }
  }
  res.end();
}

const server = http.createServer(async (req, res) => {
  const url = req.url.split('?')[0];
  try {
    if (req.method === 'GET' && STATIC[url]) {
      const [file, type] = STATIC[url];
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache', ...SECURITY_HEADERS });
      return fs.createReadStream(path.join(__dirname, 'public', file)).pipe(res);
    }
    if (req.method === 'GET' && url === '/api/health') return sendJson(res, 200, { ok: true, hasKey: !!cfg.apiKey, model: cfg.model });
    if (req.method === 'POST' && url === '/api/chat') return await chat(req, res);
    sendJson(res, 404, { error: 'Not found' });
  } catch (err) {
    if (res.headersSent) return res.end();
    if (!err.status) console.error('[server]', err);
    sendJson(res, err.status || 500, { error: err.status ? err.message : '服务器内部错误' });
  }
});

server.listen(cfg.port, cfg.host, () => {
  tools.prewarm();
  console.log(`合规顾问已启动：http://${cfg.host}:${cfg.port}  模型：${cfg.model}  API key：${cfg.apiKey ? '已配置' : '未配置'}`);
});
