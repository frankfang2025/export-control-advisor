'use strict';
// Primary-source lookup tools the model can call: current eCFR text, the BIS Entity List, and OFAC lists.

const ECFR = 'https://www.ecfr.gov/api/versioner/v1';
const OFAC = 'https://www.treasury.gov/ofac/downloads';
const TTL = 6 * 60 * 60 * 1000, MAX_OUT = 24000;
const cache = new Map();

async function cached(key, load) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL) return hit.value;
  const value = await load();
  cache.set(key, { at: Date.now(), value });
  return value;
}
async function get(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(60000), headers: { 'user-agent': 'compliance-advisor/1.0' } });
  if (!res.ok) throw new Error(`${new URL(url).hostname} 返回 ${res.status}`);
  return res.text();
}

const norm = (x) => String(x).toLowerCase().replace(/[-\s]+/g, ' ');
// A line matches when it contains every word of the keyword, so "electron beam inspection" finds lines that use the words apart.
const hit = (line, kw) => { const l = norm(line); return l.includes(kw) || (kw.includes(' ') && kw.split(' ').every((w) => l.includes(w))); };
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
function xmlToText(xml, footnotes = false) {
  return xml
    .replace(/<su[p]?>\s*(\w+)\s*<\/su[p]?>/gi, footnotes ? ' [脚注 $1]' : '^$1')
    .replace(/<br\s*\/?>|<\/(p|tr|head|hd|fp|td|th)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&(\w+);/g, (m, n) => ENTITIES[n] ?? m)
    .replace(/[ \t]+/g, ' ')
    .split('\n').map((l) => l.trim()).filter(Boolean).join('\n');
}

const ecfrDate = () => cached('ecfr-date', async () =>
  JSON.parse(await get(`${ECFR}/titles.json`)).titles.find((t) => t.number === 15).up_to_date_as_of);

const STOP = new Set(['co', 'ltd', 'limited', 'corp', 'corporation', 'inc', 'incorporated', 'company', 'llc', 'the', 'of', 'and', 'group']);
const words = (s) => s.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, ' ').split(' ').filter(Boolean);
const queryTokens = (name) => {
  const all = words(name), core = all.filter((w) => !STOP.has(w));
  return core.length ? core : all;
};

// ---------- eCFR ----------
async function ecfrSection({ section, keyword }) {
  section = String(section || '').replace(/^§\s*/, '').trim();
  if (!/^7\d\d\.\d+[a-z]?$/i.test(section)) throw new Error('section 应为 15 CFR 730-774 部分的条款号，例如 744.11');
  const date = await ecfrDate();
  const text = await cached(`sec-${section}`, async () =>
    xmlToText(await get(`${ECFR}/full/${date}/title-15.xml?part=${section.split('.')[0]}&section=${section}`)));
  if (!text) throw new Error(`eCFR 中没有找到 §${section}`);
  const head = `15 CFR §${section}，eCFR 现行文本，截至 ${date}\n\n`;
  if (keyword) {
    const lines = text.split('\n'), kw = norm(keyword), keep = new Set();
    lines.forEach((l, i) => { if (hit(l, kw)) for (let k = i; k <= i + 3 && k < lines.length; k++) keep.add(k); });
    if (!keep.size) return `${head}该条款中没有包含 "${keyword}" 的段落。条款全文共 ${text.length} 字符，可去掉 keyword 重新查询。`;
    const picked = [...keep].sort((a, b) => a - b).map((k) => lines[k]).join('\n');
    return `${head}（仅显示包含 "${keyword}" 的段落及其后三段）\n${picked.slice(0, MAX_OUT)}`;
  }
  return text.length <= MAX_OUT ? head + text
    : `${head}${text.slice(0, MAX_OUT)}\n\n[条款过长，已截断，全文共 ${text.length} 字符。请用 keyword 参数查询具体段落，例如段落编号 "(e)(3)" 或术语。]`;
}

// ---------- BIS Entity List ----------
const entityList = () => cached('entity-list', async () => {
  const date = await ecfrDate();
  const xml = await get(`${ECFR}/full/${date}/title-15.xml?part=744&appendix=${encodeURIComponent('Supplement No. 4 to Part 744')}`);
  const rows = [];
  let country = '';
  for (const tr of xml.split(/<TR>/i).slice(1)) {
    const cells = [...tr.matchAll(/<TD[^>]*>([\s\S]*?)<\/TD>/gi)].map((m) => xmlToText(m[1], true).replace(/\n+/g, ' ').trim());
    if (cells.length < 5) continue;
    if (cells[0]) country = cells[0];
    if (!cells[1]) continue;
    rows.push({ country, entity: cells[1], requirement: cells[2], policy: cells[3], fr: cells[4], tokens: new Set(words(cells[1])), nameTokens: new Set(words(cells[1].split(/a\.k\.a\.|f\.k\.a\./i)[0].slice(0, 200))) });
  }
  if (rows.length < 500) throw new Error('实体清单解析异常');
  return { date, rows };
});

async function entityListLookup({ name }) {
  const q = queryTokens(String(name || ''));
  if (!q.length) throw new Error('请提供英文或拼音名称（实体清单不含中文名称）');
  const { date, rows } = await entityList();
  const hits = rows.filter((r) => q.every((t) => r.tokens.has(t)))
    .sort((a, b) => q.every((t) => b.nameTokens.has(t)) - q.every((t) => a.nameTokens.has(t)));
  const head = `BIS 实体清单（Supplement No. 4 to Part 744），eCFR 现行文本，截至 ${date}，共 ${rows.length} 个条目。查询："${name}"\n\n`;
  if (!hits.length) return `${head}没有匹配的条目。注意：清单只收录英文或拼音名称；请尝试用简称、别名、拼音或更少的关键词再查一次。未命中不等于该主体不受限（还需考虑别名、地址和关联方）。`;
  return head + `命中 ${hits.length} 个条目${hits.length > 6 ? '（只显示前 6 个，请用更完整的名称缩小范围）' : ''}：\n\n` + hits.slice(0, 6).map((r, i) =>
    `【${i + 1}】国家/地区：${r.country}\n实体（含别名和地址）：${r.entity.slice(0, 1200)}\n许可要求（License requirement）：${r.requirement}\n审查政策（License review policy）：${r.policy}\nFederal Register 引用：${r.fr}`).join('\n\n') +
    '\n\n说明：许可要求栏中出现"[脚注 N]"才表示该条目带脚注 N（脚注 1、4、5 对应 §734.9(e) 的实体清单外国直接产品规则，脚注 3 对应 §734.9(g)）；没有出现即该条目不带脚注。';
}

// ---------- Commerce Control List ----------
const ccl = () => cached('ccl', async () => {
  const date = await ecfrDate();
  const xml = await get(`${ECFR}/full/${date}/title-15.xml?part=774&appendix=${encodeURIComponent('Supplement No. 1 to Part 774')}`);
  const entries = new Map();
  const parts = xml.split(/<FP-2><B>(?=\d[A-E]\d{3}\b)/);
  for (const part of parts.slice(1)) {
    const code = part.slice(0, 5);
    if (!entries.has(code)) entries.set(code, xmlToText(part));
  }
  if (entries.size < 300) throw new Error('CCL 解析异常');
  return { date, entries };
});

async function eccnLookup({ eccn, keyword }) {
  const { date, entries } = await ccl();
  const head = `商业管制清单 CCL（Supplement No. 1 to Part 774），eCFR 现行文本，截至 ${date}\n\n`;
  const kw = keyword ? norm(keyword) : '';
  if (!eccn) {
    if (!kw) throw new Error('请提供 eccn 或 keyword');
    const out = [];
    for (const [code, text] of entries) {
      const lines = text.split('\n').filter((l) => hit(l, kw));
      if (lines.length) out.push(`【${code}】${text.split('\n')[0].slice(0, 200)}\n` + lines.slice(0, 6).map((l) => `  · ${l.slice(0, 400)}`).join('\n'));
    }
    if (!out.length) return `${head}CCL 中没有包含 "${keyword}" 的段落。请换一个英文关键词（CCL 原文为英文）。`;
    return `${head}包含 "${keyword}" 的 ECCN 共 ${out.length} 个${out.length > 25 ? '（只显示前 25 个，请用更具体的关键词）' : ''}：\n\n${out.slice(0, 25).join('\n\n').slice(0, MAX_OUT)}\n\n以上只是关键词命中的段落；归类前请用 eccn 参数读取相关 ECCN 的完整条目。`;
  }
  const code = String(eccn).trim().toUpperCase().slice(0, 5);
  const text = entries.get(code);
  if (!text) throw new Error(`CCL 中没有 ECCN ${code}`);
  if (kw) {
    const lines = text.split('\n'), keep = new Set([0]);
    lines.forEach((l, i) => { if (hit(l, kw)) for (let k = i; k <= i + 3 && k < lines.length; k++) keep.add(k); });
    if (keep.size === 1) return `${head}ECCN ${code} 中没有包含 "${keyword}" 的段落。条目全文共 ${text.length} 字符，可去掉 keyword 重新查询。`;
    return `${head}ECCN ${code}（仅显示标题和包含 "${keyword}" 的段落及其后三段）\n${[...keep].sort((a, b) => a - b).map((k) => lines[k]).join('\n').slice(0, MAX_OUT)}`;
  }
  return text.length <= MAX_OUT ? `${head}ECCN ${text}`
    : `${head}ECCN ${text.slice(0, MAX_OUT)}\n\n[条目过长，已截断，全文共 ${text.length} 字符。请用 keyword 参数查询具体段落，例如 "f.1" 或 "inspection"。]`;
}

// ---------- OFAC ----------
function parseCsv(text) {
  const rows = [];
  let row = [], field = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(field.trim()); field = ''; }
    else if (c === '\n') { row.push(field.trim()); rows.push(row); row = []; field = ''; }
    else if (c !== '\r') field += c;
  }
  if (field || row.length) { row.push(field.trim()); rows.push(row); }
  return rows;
}

const ofacLists = () => cached('ofac', async () => {
  const sources = [['SDN 清单', 'sdn.csv', 'alt.csv'], ['非 SDN 综合制裁清单（含 NS-CMIC、SSI 等）', 'consolidated/cons_prim.csv', 'consolidated/cons_alt.csv']];
  const entries = [];
  for (const [list, prim, alt] of sources) {
    const [p, a] = await Promise.all([get(`${OFAC}/${prim}`), get(`${OFAC}/${alt}`)]);
    const byId = new Map();
    for (const r of parseCsv(p)) if (/^\d+$/.test(r[0])) byId.set(r[0], { list, name: r[1], type: r[2] === '-0-' ? 'entity' : r[2], program: r[3], alts: [] });
    for (const r of parseCsv(a)) if (byId.has(r[0]) && r[3]) byId.get(r[0]).alts.push(r[3]);
    if (byId.size < 100) throw new Error(`OFAC ${list} 解析异常`);
    for (const e of byId.values()) entries.push({ ...e, tokenSets: [e.name, ...e.alts].map((n) => new Set(words(n))) });
  }
  return { fetched: new Date().toISOString().slice(0, 10), entries };
});

async function ofacLookup({ name }) {
  const q = queryTokens(String(name || ''));
  if (!q.length) throw new Error('请提供英文或拼音名称');
  const { fetched, entries } = await ofacLists();
  const hits = entries.filter((e) => e.tokenSets.some((s) => q.every((t) => s.has(t))));
  const head = `OFAC 清单（SDN 清单 + 非 SDN 综合制裁清单），${fetched} 从 treasury.gov 下载，共 ${entries.length} 个条目。查询："${name}"\n\n`;
  if (!hits.length) return `${head}没有匹配的条目（已检索主名称和全部别名）。如有别名、拼音或简称，请再查一次。`;
  return head + `命中 ${hits.length} 个条目${hits.length > 8 ? '（只显示前 8 个）' : ''}：\n\n` + hits.slice(0, 8).map((e, i) =>
    `【${i + 1}】${e.name}\n所属清单：${e.list}\n类型：${e.type}；制裁项目：${e.program}${e.alts.length ? `\n别名：${e.alts.slice(0, 8).join('；')}` : ''}`).join('\n\n');
}

// ---------- findings check ----------
// Called once before the answer is written. Forces the verdicts to be derived from verified facts and
// rejects the common failure: a firm "violates / applies" verdict while a decisive fact is still unknown.
const GUESS = /行业惯例|通常|一般而言|极可能|很可能|大概率|推测|推断|业界周知|likely|probably|typically/i;
async function recordFindings({ subject_to_ear: ear, license, answers }) {
  const problems = [];
  if (!Array.isArray(answers) || !answers.length) problems.push('answers 不能为空：用户问的每一个问题都要有一条判断。');
  const status = ear?.status;
  if (!['confirmed_yes', 'confirmed_no', 'unknown', 'not_relevant'].includes(status)) problems.push('subject_to_ear.status 无效。');
  if ((status === 'confirmed_yes' || status === 'confirmed_no') && !String(ear.source || '').trim()) problems.push('subject_to_ear 标为已确认时必须写明 source（用户的明确陈述、制造商书面声明、或条文加已核实事实的推导）。');
  if ((status === 'confirmed_yes' || status === 'confirmed_no') && GUESS.test(ear.source || '')) problems.push('subject_to_ear.source 是推断而不是事实来源。美国成分占比等只有制造商掌握的事实，查不到就必须标为 unknown。');
  (answers || []).forEach((a, i) => {
    const n = `第 ${i + 1} 条判断（${String(a.question || '').slice(0, 30)}）`;
    if (!['是', '否', '取决于待确认事实'].includes(a.verdict)) problems.push(`${n}：verdict 无效。`);
    if (a.verdict === '取决于待确认事实' && !String(a.depends_on || '').trim()) problems.push(`${n}：verdict 为"取决于待确认事实"时必须在 depends_on 写明是哪个事实。`);
    if (a.requires_subject_to_ear && status === 'unknown' && a.verdict !== '取决于待确认事实') problems.push(`${n}：这个判断以物项受 EAR 管辖为前提，而 subject_to_ear 是 unknown，所以 verdict 只能是"取决于待确认事实"，不能是"${a.verdict}"。买方在实体清单上不等于交易违规。`);
    if (a.requires_subject_to_ear && status === 'confirmed_yes' && license === 'unknown' && a.verdict === '是' && /违反|违规|violat/i.test(a.question || '')) problems.push(`${n}：是否已取得许可证未知，"是否违反"只能是"取决于待确认事实"。`);
    if (a.verdict !== '取决于待确认事实' && GUESS.test(a.basis || '')) problems.push(`${n}：basis 含有推断性措辞。确定的判断必须基于已核实的事实和条文。`);
  });
  if (problems.length) throw new Error(`判断表未通过检查，请修改后重新调用 record_findings：\n- ${problems.join('\n- ')}`);
  return '判断表已通过检查。现在写出完整回答，不要再调用任何工具。\n\n回答第一段的加粗结论必须与下列判断完全一致，不得增加、加强或弱化：\n' +
    answers.map((a, i) => `${i + 1}. ${a.question} → ${a.verdict === '取决于待确认事实' ? `无法下最终结论，取决于：${a.depends_on}` : a.verdict}`).join('\n') +
    '\n\n正文各节的小结论也必须与之一致；"取决于"的判断要分别写出该事实成立和不成立时的结论，并把该事实列入"需要您确认的问题"。';
}

const nameParam = { type: 'object', properties: { name: { type: 'string', description: '主体的英文或拼音名称。可以是全称、简称或别名，例如 "Yangtze Memory Technologies" 或 "YMTC"。' } }, required: ['name'] };

const TOOLS = {
  entity_list_lookup: {
    run: entityListLookup,
    label: (i) => `查询 BIS 实体清单：${i.name}`,
    source: () => ({ url: 'https://www.ecfr.gov/current/title-15/subtitle-B/chapter-VII/subchapter-C/part-744/appendix-Supplement%20No.%204%20to%20Part%20744', title: 'BIS 实体清单（eCFR 现行文本）' }),
    def: { name: 'entity_list_lookup', description: '在 BIS 实体清单（15 CFR Part 744 Supplement No. 4）的 eCFR 现行文本中按名称查找主体。返回完整条目：别名、地址、许可要求（含脚注）、审查政策、Federal Register 引用。判断任何主体是否在实体清单上、条目是否带脚注时，必须使用本工具，不得依赖记忆或网页搜索摘要。', input_schema: nameParam },
  },
  ofac_lookup: {
    run: ofacLookup,
    label: (i) => `查询 OFAC 清单：${i.name}`,
    source: () => ({ url: 'https://sanctionssearch.ofac.treas.gov/', title: 'OFAC SDN 清单与综合制裁清单（treasury.gov）' }),
    def: { name: 'ofac_lookup', description: '在 OFAC 现行 SDN 清单和非 SDN 综合制裁清单（含 NS-CMIC、SSI 等）中按名称查找主体，检索范围包括主名称和全部别名。判断任何主体是否受 OFAC 制裁时，必须使用本工具。', input_schema: nameParam },
  },
  record_findings: {
    run: recordFindings,
    final: true,
    label: () => '整理判断并自查',
    source: () => null,
    def: {
      name: 'record_findings',
      description: '核查全部完成之后、写回答之前，必须调用一次：登记对用户每一个问题的判断及其依据，由系统检查判断是否有事实支撑。检查通过后才能写回答，且回答的结论必须与登记的判断一致。',
      input_schema: {
        type: 'object',
        properties: {
          subject_to_ear: {
            type: 'object',
            description: '交易物项是否受 EAR 管辖（subject to the EAR）。',
            properties: {
              status: { type: 'string', enum: ['confirmed_yes', 'confirmed_no', 'unknown', 'not_relevant'], description: 'confirmed_yes/confirmed_no 仅在有事实来源时使用；公开渠道查不到（如美国成分占比）就是 unknown；问题与物项无关时为 not_relevant。' },
              source: { type: 'string', description: '已确认时的事实来源。' },
            },
            required: ['status'],
          },
          license: { type: 'string', enum: ['obtained', 'not_obtained', 'unknown', 'not_relevant'], description: '是否已取得 BIS 许可证。用户没有说明就是 unknown。' },
          answers: {
            type: 'array',
            description: '用户问的每一个问题各一条。',
            items: {
              type: 'object',
              properties: {
                question: { type: 'string', description: '用户的问题，例如"是否违反 OFAC 制裁""是否违反 BIS 管制""货物是否受 §744.11 约束"。' },
                verdict: { type: 'string', enum: ['是', '否', '取决于待确认事实'] },
                requires_subject_to_ear: { type: 'boolean', description: '这个判断是否以物项受 EAR 管辖为前提。是否违反 BIS 管制、是否需要 BIS 许可证、§744.11、§744.16、§744.23 和第十项一般禁令是否适用，都是 true；OFAC 问题和清单筛查结果是 false。' },
                depends_on: { type: 'string', description: 'verdict 为"取决于待确认事实"时，写明具体是哪个事实。' },
                basis: { type: 'string', description: '支撑该判断的已核实事实和条款号。' },
              },
              required: ['question', 'verdict', 'requires_subject_to_ear', 'basis'],
            },
          },
        },
        required: ['subject_to_ear', 'license', 'answers'],
      },
    },
  },
  eccn_lookup: {
    run: eccnLookup,
    label: (i) => i.eccn ? `查阅 CCL：ECCN ${i.eccn}${i.keyword ? `（${i.keyword}）` : ''}` : `检索 CCL：${i.keyword}`,
    source: () => ({ url: 'https://www.ecfr.gov/current/title-15/subtitle-B/chapter-VII/subchapter-C/part-774/appendix-Supplement%20No.%201%20to%20Part%20774', title: '商业管制清单 CCL（eCFR 现行文本）' }),
    def: {
      name: 'eccn_lookup',
      description: '读取商业管制清单（CCL，15 CFR Part 774 Supplement No. 1）的 eCFR 现行文本。两种用法：(1) 给出 eccn（如 "3B993"、"3A090"、"3B001"）读取该 ECCN 的完整条目，包括管制原因、许可要求和受控物项各段落；较长的条目可加 keyword 只取相关段落。(2) 不给 eccn、只给英文 keyword（如 "electron-beam"、"inspection"、"total processing performance"），在整个 CCL 中查找包含该词的 ECCN 段落，用于判断某类物项可能落入哪些 ECCN。说某物项属于或不属于某个 ECCN 段落之前，必须用本工具读过该段落的原文。',
      input_schema: { type: 'object', properties: { eccn: { type: 'string', description: 'ECCN 编号，例如 "3B993"。可省略，省略时必须提供 keyword。' }, keyword: { type: 'string', description: '英文关键词，大小写不敏感。' } } },
    },
  },
  ecfr_section: {
    run: ecfrSection,
    label: (i) => `查阅 eCFR §${i.section}${i.keyword ? `（${i.keyword}）` : ''}`,
    source: (i) => ({ url: `https://www.ecfr.gov/current/title-15/section-${String(i.section).replace(/^§\s*/, '')}`, title: `15 CFR §${String(i.section).replace(/^§\s*/, '')}（eCFR 现行文本）` }),
    def: {
      name: 'ecfr_section',
      description: '读取 EAR（15 CFR Parts 730-774）某一条款的 eCFR 现行文本，例如 744.11、734.9、734.4、744.23、744.6、736.2、772.1。引用任何条款作为依据之前，必须用本工具核对现行文本。较长的条款（如 734.9、772.1、744.6）请用 keyword 只取相关段落：keyword 可以是段落编号（如 "(e)(3)"）或术语（如 "Advanced-Node"、"U.S. person"、"General Prohibition Ten"）。',
      input_schema: { type: 'object', properties: { section: { type: 'string', description: '条款号，例如 "744.11"' }, keyword: { type: 'string', description: '可选。只返回包含该关键词的段落及其后三段，大小写不敏感。' } }, required: ['section'] },
    },
  },
};

module.exports = {
  prewarm: () => Promise.allSettled([entityList(), ofacLists(), ccl()]),
  definitions: Object.values(TOOLS).map((t) => t.def),
  label: (name, input) => TOOLS[name]?.label(input) ?? (name === 'web_search' && input?.query ? `联网检索：${input.query}` : name),
  source: (name, input) => TOOLS[name]?.source(input),
  isFinal: (name) => !!TOOLS[name]?.final,
  async run(name, input) {
    // Some upstreams occasionally hand the hosted web search back as an ordinary tool call, which cannot be run here.
    if (name === 'web_search') return { text: '这一次联网检索没有执行成功。可以再发起一次 web_search；如果仍不成功，把相关事实如实列为"未核实"。', isError: true };
    if (!TOOLS[name]) return { text: `未知工具 ${name}`, isError: true };
    try { return { text: await TOOLS[name].run(input || {}) }; }
    catch (err) { return { text: TOOLS[name].final ? err.message : `查询失败：${err.message}。请如实告知用户这一项未能核实。`, isError: true }; }
  },
};
