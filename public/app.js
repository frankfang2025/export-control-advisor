'use strict';
const STORE_KEY = 'compliance-advisor-conversation';
const $ = (id) => document.getElementById(id);
const chatEl = $('chat'), introEl = $('intro'), form = $('form'), input = $('input'), sendBtn = $('send'), banner = $('banner');

let conversation = [];   // [{ role, content, sources?, notices? }]
let busy = false;

// ---------- minimal, escape-first markdown renderer ----------
const esc = (s) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function inline(s) {
  return esc(s)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
}
const cells = (line) => line.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
const isSep = (line) => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(line || '');
const LIST = /^(\s*)([-*•]|\d+[.)])\s+(.*)$/;

function renderMarkdown(src) {
  const lines = src.replace(/\r/g, '').split('\n');
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (/^\s*```/.test(line)) {
      const code = [];
      for (i++; i < lines.length && !/^\s*```/.test(lines[i]); i++) code.push(lines[i]);
      i++;
      out.push(`<pre><code>${esc(code.join('\n'))}</code></pre>`);
    } else if (/^#{1,6}\s/.test(line)) {
      const level = Math.min(4, Math.max(2, line.match(/^#+/)[0].length + 1));
      out.push(`<h${level}>${inline(line.replace(/^#+\s*/, ''))}</h${level}>`);
      i++;
    } else if (/^\s*(-{3,}|\*{3,})\s*$/.test(line)) {
      out.push('<hr>');
      i++;
    } else if (line.includes('|') && isSep(lines[i + 1])) {
      const head = cells(line);
      const rows = [];
      for (i += 2; i < lines.length && lines[i].includes('|') && lines[i].trim(); i++) rows.push(cells(lines[i]));
      out.push('<div class="table-wrap"><table><thead><tr>' + head.map((c) => `<th>${inline(c)}</th>`).join('') + '</tr></thead><tbody>' +
        rows.map((r) => '<tr>' + head.map((_, k) => `<td>${inline(r[k] || '')}</td>`).join('') + '</tr>').join('') + '</tbody></table></div>');
    } else if (LIST.test(line)) {
      const ordered = /^\s*\d/.test(line);
      const items = [];
      for (; i < lines.length && LIST.test(lines[i]) && /^\s*\d/.test(lines[i]) === ordered; i++) {
        const m = lines[i].match(LIST);
        const depth = Math.min(2, Math.floor(m[1].length / 2));
        items.push(`<li${depth ? ` class="l${depth}"` : ''}>${inline(m[3])}</li>`);
      }
      out.push(`<${ordered ? 'ol' : 'ul'}>${items.join('')}</${ordered ? 'ol' : 'ul'}>`);
    } else if (!line.trim()) {
      i++;
    } else {
      const para = [];
      for (; i < lines.length && lines[i].trim() && !/^\s*```|^#{1,6}\s/.test(lines[i]) && !LIST.test(lines[i]) && !(lines[i].includes('|') && isSep(lines[i + 1])); i++) para.push(inline(lines[i]));
      out.push(`<p>${para.join('<br>')}</p>`);
    }
  }
  return out.join('');
}

// ---------- rendering ----------
function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text != null) node.textContent = text;
  return node;
}
function scrollDown() { chatEl.scrollTop = chatEl.scrollHeight; }

function renderExtras(node, msg) {
  node.querySelectorAll('.notice, .sources').forEach((n) => n.remove());
  for (const n of msg.notices || []) node.append(el('div', 'notice', n));
  if (msg.sources && msg.sources.length) {
    const box = el('div', 'sources', '引用来源');
    const ol = el('ol');
    for (const s of msg.sources) {
      const a = el('a', null, s.title);
      if (/^https?:\/\//.test(s.url)) { a.href = s.url; a.target = '_blank'; a.rel = 'noopener noreferrer'; }
      const li = el('li');
      li.append(a);
      ol.append(li);
    }
    box.append(ol);
    node.append(box);
  }
}

function addMessage(msg) {
  introEl.hidden = true;
  const node = el('article', `msg ${msg.role}`);
  if (msg.role === 'user') node.textContent = msg.content;
  else {
    const body = el('div', 'body');
    body.innerHTML = renderMarkdown(msg.content);
    node.append(body);
    renderExtras(node, msg);
  }
  chatEl.append(node);
  scrollDown();
  return node;
}

function save() { try { localStorage.setItem(STORE_KEY, JSON.stringify(conversation)); } catch {} }
function load() {
  try { conversation = JSON.parse(localStorage.getItem(STORE_KEY)) || []; } catch { conversation = []; }
  if (!Array.isArray(conversation)) conversation = [];
  conversation.forEach(addMessage);
}

function setBusy(v) {
  busy = v;
  sendBtn.disabled = v;
  sendBtn.textContent = v ? '分析中…' : '发送';
}

// ---------- chat ----------
async function send(text) {
  if (busy || !text.trim()) return;
  setBusy(true);
  const userMsg = { role: 'user', content: text.trim() };
  conversation.push(userMsg);
  addMessage(userMsg);
  save();

  const reply = { role: 'assistant', content: '', sources: [], notices: [] };
  const node = addMessage(reply);
  const body = node.querySelector('.body');
  const status = el('p', 'status', '正在分析…');
  node.prepend(status);

  let pending = false;
  const paint = () => {
    if (pending) return;
    pending = true;
    requestAnimationFrame(() => {
      pending = false;
      const stick = chatEl.scrollHeight - chatEl.scrollTop - chatEl.clientHeight < 80;
      body.innerHTML = renderMarkdown(reply.content);
      if (stick) scrollDown();
    });
  };
  const onEvent = (ev) => {
    if (ev.type === 'text') {
      reply.content += ev.text;
      // The answer must open with the conclusion: drop any lead-in the model writes before it.
      const at = reply.content.search(/\*\*结论|\*\*Conclusion/);
      if (at > 0 && at < 400) reply.content = reply.content.slice(at);
      status.textContent = '正在撰写…';
      paint();
    }
    else if (ev.type === 'status') {
      // Short text written before a lookup is a preamble, not part of the answer: the answer must open with the conclusion.
      if (reply.content.length < 400 && reply.content) { reply.content = ''; paint(); }
      status.textContent = `正在核查 · ${ev.message}`;
    }
    else if (ev.type === 'cite') { if (!reply.sources.some((s) => s.url === ev.url)) reply.sources.push({ url: ev.url, title: ev.title }); }
    else if (ev.type === 'notice') reply.notices.push(ev.message);
    else if (ev.type === 'error') throw new Error(ev.message);
  };

  try {
    const res = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages: conversation.map(({ role, content }) => ({ role, content })) }),
    });
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `请求失败（${res.status}）`);

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf('\n\n')) >= 0) {
        const frame = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        if (frame.startsWith('data: ')) onEvent(JSON.parse(frame.slice(6)));
      }
    }
    if (!reply.content.trim()) throw new Error('没有收到回答，请重试。');
    conversation.push(reply);
  } catch (err) {
    if (reply.content.trim()) {
      reply.notices.push(`回答中断：${err.message}`);
      conversation.push(reply);
    } else {
      conversation.pop();              // drop the unanswered question so it can be resent
      node.remove();
      chatEl.lastElementChild?.remove();
      chatEl.append(el('article', 'msg error', `出错了：${err.message}`));
      input.value = text;
      if (!conversation.length) introEl.hidden = false;
    }
  }
  status.remove();
  if (node.isConnected) {
    body.innerHTML = renderMarkdown(reply.content);
    renderExtras(node, reply);
  }
  save();
  setBusy(false);
  scrollDown();
  input.focus();
}

form.addEventListener('submit', (e) => {
  e.preventDefault();
  const text = input.value;
  if (busy || !text.trim()) return;
  input.value = '';
  send(text);
});
input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); form.requestSubmit(); }
});
$('reset').addEventListener('click', () => {
  if (busy || (conversation.length && !confirm('开始新对话将清除当前对话记录，确定吗？'))) return;
  conversation = [];
  save();
  chatEl.querySelectorAll('.msg').forEach((n) => n.remove());
  introEl.hidden = false;
  input.focus();
});
document.querySelectorAll('.example').forEach((b) => b.addEventListener('click', () => { input.value = b.textContent; input.focus(); }));

fetch('/api/health').then((r) => r.json()).then((h) => {
  if (!h.hasKey) {
    banner.hidden = false;
    banner.textContent = '服务端尚未配置 Anthropic API key：请在 compliance-app 目录下创建 .env 文件并填入 ANTHROPIC_API_KEY，然后重启服务。';
  }
}).catch(() => {});

load();
input.focus();
