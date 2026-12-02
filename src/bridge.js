// Feishu ⇄ Claude Code bridge (minimal, single-file, path-fenced)
// https://github.com/ZIRAN456/feishu-claude-bridge
const fs = require('fs');
const path = require('path');
const util = require('util');
const { spawn, execFile, execFileSync } = require('child_process');

// 1. Load .env from script directory
const DIR = __dirname;
const STATE_FILE = path.join(DIR, 'state.json');
const PID_FILE = path.join(DIR, 'bridge.pid');
const REMIND_FILE = path.join(DIR, 'reminders.json');
const EXTRACT_SCRIPT = path.join(DIR, 'extract_doc.py');

// Tee stdout/stderr to bridge.log so a detached launch still leaves a trace.
const LOG_FILE = path.join(DIR, 'bridge.log');
let logStream = null;
try {
  if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size > 5 * 1024 * 1024) {
    fs.renameSync(LOG_FILE, `${LOG_FILE}.old`);
  }
  logStream = fs.createWriteStream(LOG_FILE, { flags: 'a' });
} catch (e) {
  logStream = null;
}
const _stdout = console.log.bind(console);
const _stderr = console.error.bind(console);
console.log = (...args) => {
  const line = util.format(...args);
  _stdout(line);
  logStream?.write(`${line}\n`);
};
console.error = (...args) => {
  const line = util.format(...args);
  _stderr(line);
  logStream?.write(`${line}\n`);
};

const lark = require('@larksuiteoapi/node-sdk');

function ensureSingleInstance() {
  // Refuse to start when the PID file points at a live process.
  // Never kill other node processes: that behaviour is unsafe on shared machines.
  try {
    if (fs.existsSync(PID_FILE)) {
      const pid = parseInt(fs.readFileSync(PID_FILE, 'utf8').trim(), 10);
      if (pid && pid !== process.pid) {
        try {
          process.kill(pid, 0);
          console.error(`Another bridge instance is already running (pid=${pid}). Exiting.`);
          process.exit(1);
        } catch { /* stale pid file, fall through */ }
      }
    }
  } catch { /* ignore */ }
  fs.writeFileSync(PID_FILE, String(process.pid), 'utf8');
}

// Self-restart: hand off to the detached VBS launcher, then exit.
function restartSelf() {
  try {
    const candidates = [path.join(DIR, 'start_bridge.vbs'), path.join(DIR, '..', 'scripts', 'start_bridge.vbs')];
    const vbs = candidates.find((p) => fs.existsSync(p));
    const child = vbs
      ? spawn('wscript.exe', [vbs], { detached: true, stdio: 'ignore', windowsHide: true })
      : spawn(process.execPath, [__filename], { detached: true, stdio: 'ignore', cwd: DIR, windowsHide: true });
    child.unref();
    console.log('restart dispatched via', vbs ? path.basename(vbs) : 'node');
  } catch (e) {
    console.error('restart failed:', e?.message || e);
  }
  setTimeout(() => process.exit(0), 400);
}
const ENV_FILE = [path.join(DIR, '.env'), path.join(DIR, '..', '.env'), path.join(process.cwd(), '.env')]
  .find((p) => fs.existsSync(p));
if (ENV_FILE) {
  const rawEnv = fs.readFileSync(ENV_FILE, 'utf8');
  for (const line of rawEnv.split(String.fromCharCode(10))) {
    const clean = line.endsWith(String.fromCharCode(13)) ? line.slice(0, -1) : line;
    const m = clean.match(/^([A-Za-z0-9_]+)=(.*)$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].trim();
  }
} else {
  console.warn('No .env found; relying on process environment.');
}

const APP_ID = process.env.FEISHU_APP_ID;
const APP_SECRET = process.env.FEISHU_APP_SECRET;
const ALLOWED_OPEN_ID = process.env.ALLOWED_OPEN_ID;
const ROUTER_URL = process.env.ROUTER_URL || 'http://127.0.0.1:20128';
const ROUTER_API_KEY = process.env.ROUTER_API_KEY;
const SANDBOX_DIR = path.resolve(process.env.SANDBOX_DIR || path.join(DIR, '..', 'workspace'));
const INBOX_DIR = path.join(SANDBOX_DIR, 'inbox');
const CLAUDE_EXE = process.env.CLAUDE_EXE || 'claude';
const PYTHON_TOOLS = process.env.PYTHON_TOOLS || 'python';

// Optional short aliases, e.g. MODEL_ALIASES={"ds":"vendor/model-a","fast":"vendor/model-b"}
let MODEL_ALIASES = {};
try {
  MODEL_ALIASES = JSON.parse(process.env.MODEL_ALIASES || '{}');
} catch (e) {
  console.warn('MODEL_ALIASES is not valid JSON, ignored.');
}
const aliasList = () => Object.keys(MODEL_ALIASES).join(' / ') || '(未配置)';

fs.mkdirSync(SANDBOX_DIR, { recursive: true });
fs.mkdirSync(INBOX_DIR, { recursive: true });

// 2. State persistence (session_id + active model + effort)
function loadState() {
  try {
    const st = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    if (!st.effort) {
      st.effort = 'max';
      saveState(st);
    }
    return st;
  } catch {
    return { session_id: null, model: process.env.DEFAULT_MODEL || 'claude-sonnet-4-5', effort: 'max' };
  }
}
function saveState(st) {
  fs.writeFileSync(STATE_FILE, JSON.stringify(st, null, 2), 'utf8');
}
let state = loadState();

// 3. Feishu client + helpers
const client = new lark.Client({ appId: APP_ID, appSecret: APP_SECRET });

async function addTypingReaction(messageId) {
  try {
    const r = await client.im.messageReaction.create({
      path: { message_id: messageId },
      data: { reaction_type: { emoji_type: 'Typing' } },
    });
    return r?.data?.reaction_id || null;
  } catch (e) {
    console.warn('addReaction failed:', e?.message || e);
    return null;
  }
}

async function removeReaction(messageId, reactionId) {
  if (!reactionId) return;
  try {
    await client.im.messageReaction.delete({
      path: { message_id: messageId, reaction_id: reactionId },
    });
  } catch (e) {
    console.warn('removeReaction failed:', e?.message || e);
  }
}

const MARKDOWN_HINT_RE = /(^\|.*\|\s*\n\|[-:|\s]+\|)|(^#{1,6}\s)|(^\s*[-*]\s)|(^\s*\d+\.\s)|(^\s*---+\s*$)|(```)|(`[^`\n]+`)|(\*\*[^*\n].+?\*\*)|(\*[^*\n]+\*)|(\[[^\]]+\]\([^)]+\))|(^>\s)/m;

function buildMarkdownPostPayload(content) {
  if (!content) return JSON.stringify({ zh_cn: { content: [[{ tag: 'md', text: '' }]] } });
  if (!content.includes('```')) {
    return JSON.stringify({ zh_cn: { content: [[{ tag: 'md', text: content }]] } });
  }
  const rows = [];
  let current = [];
  let inCode = false;
  const flush = () => {
    const seg = current.join('\n');
    if (seg.trim()) rows.push([{ tag: 'md', text: seg }]);
    current = [];
  };
  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    const isFence = inCode ? /^```\s*$/.test(trimmed) : /^```([^\n`]*)\s*$/.test(trimmed);
    if (isFence && !inCode) flush();
    current.push(rawLine);
    if (isFence) {
      inCode = !inCode;
      if (!inCode) flush();
    }
  }
  flush();
  return JSON.stringify({ zh_cn: { content: rows.length ? rows : [[{ tag: 'md', text: content }]] } });
}

function splitMessageChunks(text, maxLen = 3500) {
  if (text.length <= maxLen) return [text];
  const chunks = [];
  let cur = '';
  for (const line of text.split('\n')) {
    if (cur.length + line.length + 1 > maxLen && cur) {
      chunks.push(cur);
      cur = line;
    } else {
      cur = cur ? `${cur}\n${line}` : line;
    }
  }
  if (cur) chunks.push(cur);
  // Hard fallback if a single giant line exceeds maxLen
  const finalChunks = [];
  for (const c of chunks) {
    if (c.length <= maxLen) finalChunks.push(c);
    else for (let i = 0; i < c.length; i += maxLen) finalChunks.push(c.slice(i, i + maxLen));
  }
  return finalChunks;
}

async function sendText(chatId, text) {
  const preferPost = MARKDOWN_HINT_RE.test(text);
  for (const chunk of splitMessageChunks(text, 3500)) {
    if (preferPost || MARKDOWN_HINT_RE.test(chunk)) {
      try {
        await client.im.message.create({
          params: { receive_id_type: 'chat_id' },
          data: {
            receive_id: chatId,
            msg_type: 'post',
            content: buildMarkdownPostPayload(chunk),
          },
        });
        continue;
      } catch (e) {
        console.warn('post rich-text failed, falling back to plain text:', e?.message || e);
      }
    }
    await client.im.message.create({
      params: { receive_id_type: 'chat_id' },
      data: {
        receive_id: chatId,
        msg_type: 'text',
        content: JSON.stringify({ text: chunk }),
      },
    });
  }
}

async function sendImageOrFile(chatId, rawRelPath) {
  const cleanRel = rawRelPath.trim().replace(/^["']|["']$/g, '');
  const fullPath = path.resolve(SANDBOX_DIR, cleanRel);
  const relCheck = path.relative(SANDBOX_DIR, fullPath);
  if (relCheck.startsWith('..') || path.isAbsolute(relCheck) || !fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
    return `（附件发送跳过：沙盒内未找到 ${cleanRel}）`;
  }
  const ext = path.extname(fullPath).toLowerCase();
  const isImage = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp'].includes(ext);
  if (isImage) {
    const up = await client.im.image.create({
      data: { image_type: 'message', image: fs.createReadStream(fullPath) },
    });
    if (!up?.image_key) throw new Error('image upload returned empty image_key');
    await client.im.message.create({
      params: { receive_id_type: 'chat_id' },
      data: { receive_id: chatId, msg_type: 'image', content: JSON.stringify({ image_key: up.image_key }) },
    });
    return null;
  }
  const ftMap = { '.pdf': 'pdf', '.doc': 'doc', '.docx': 'doc', '.xls': 'xls', '.xlsx': 'xls', '.ppt': 'ppt', '.pptx': 'ppt' };
  const fileType = ftMap[ext] || 'stream';
  const up = await client.im.file.create({
    data: { file_type: fileType, file_name: path.basename(fullPath), file: fs.createReadStream(fullPath) },
  });
  if (!up?.file_key) throw new Error('file upload returned empty file_key');
  await client.im.message.create({
    params: { receive_id_type: 'chat_id' },
    data: { receive_id: chatId, msg_type: 'file', content: JSON.stringify({ file_key: up.file_key }) },
  });
  return null;
}

function sanitizeName(name) {
  return path.basename(String(name || 'file')).replace(/[\\/:*?"<>|\x00-\x1f]/g, '_') || 'file';
}

function extractDocument(filePath) {
  if (!fs.existsSync(EXTRACT_SCRIPT)) return Promise.resolve(null);
  return new Promise((resolve) => {
    const ext = path.extname(filePath).toLowerCase();
    if (!['.pdf', '.docx', '.xlsx', '.xlsm', '.pptx'].includes(ext)) return resolve(null);
    const outTxt = `${filePath}.extracted.txt`;
    execFile(PYTHON_TOOLS, [EXTRACT_SCRIPT, filePath, outTxt], { timeout: 30000 }, (err, stdout) => {
      if (err) return resolve(null);
      const out = String(stdout || '').trim();
      if (out.startsWith('TXT:')) {
        return resolve({ kind: 'txt', items: [`inbox/${out.slice(4)}`] });
      }
      if (out.startsWith('IMGS:')) {
        return resolve({ kind: 'imgs', items: out.slice(5).split('|').filter(Boolean).map((n) => `inbox/${n}`) });
      }
      resolve(null);
    });
  });
}

async function downloadResource(messageId, fileKey, type, targetName) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const safeName = `${stamp}_${sanitizeName(targetName)}`;
  const dest = path.join(INBOX_DIR, safeName);
  const resp = await client.im.messageResource.get({
    path: { message_id: messageId, file_key: fileKey },
    params: { type },
  });
  await resp.writeFile(dest);
  return {
    fullPath: dest,
    relPath: path.relative(SANDBOX_DIR, dest).replace(/\\/g, '/'),
  };
}

async function buildPromptFromMessage(msg) {
  const mtype = msg.message_type;
  const content = JSON.parse(msg.content || '{}');

  if (mtype === 'text') {
    return (content.text || '').trim();
  }

  if (mtype === 'image' && content.image_key) {
    const saved = await downloadResource(msg.message_id, content.image_key, 'image', `${content.image_key.slice(-8)}.png`);
    return `用户发来一张图片，已保存至 ${saved.relPath} 。请用 Read 工具查看该图片内容并回答用户。`;
  }

  if (mtype === 'file' && content.file_key) {
    const fname = content.file_name || `${content.file_key.slice(-8)}.bin`;
    const saved = await downloadResource(msg.message_id, content.file_key, 'file', fname);
    const ex = await extractDocument(saved.fullPath);
    if (ex?.kind === 'txt') {
      return `用户发来文件 ${saved.relPath} ，外壳已自动提取纯文本副本至 ${ex.items[0]} 。请优先用 Read 工具读取 ${ex.items[0]} 后概括并响应用户需求。`;
    }
    if (ex?.kind === 'imgs') {
      return `用户发来扫描版 PDF ${saved.relPath} ，外壳已将前几页转为图片：${ex.items.join('、')} 。请用 Read 工具逐张查看并回答用户。`;
    }
    return `用户发来文件 ${saved.relPath} 。请用 Read 工具查看该文件内容并回答用户。`;
  }

  if (mtype === 'post') {
    const title = content.title ? `标题：${content.title}\n` : '';
    const lines = [];
    const imgs = [];
    for (const para of content.content || []) {
      let line = '';
      for (const el of para || []) {
        if (el.tag === 'text') line += el.text || '';
        else if (el.tag === 'a') line += `${el.text || ''}(${el.href || ''})`;
        else if (el.tag === 'img' && el.image_key) {
          const saved = await downloadResource(msg.message_id, el.image_key, 'image', `${el.image_key.slice(-8)}.png`);
          imgs.push(saved.relPath);
          line += `[图片: ${saved.relPath}]`;
        }
      }
      if (line.trim()) lines.push(line.trim());
    }
    const imgHint = imgs.length ? `\n（其中包含图片：${imgs.join('、')}，请用 Read 工具查看）` : '';
    return `${title}${lines.join('\n')}${imgHint}`.trim();
  }

  return null;
}

// Claude Code tool patterns want absolute POSIX-style paths: //D:/work/** or //home/u/work/**
function claudePath(p) {
  const fwd = p.replace(/\\/g, '/').replace(/^\/+/, '');
  return '//' + fwd;
}

// 4. Run bare `claude -p` (headless, one-shot)
function runClaude(prompt, { dryRun = false } = {}) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const args = [
      '-p', prompt,
      '--output-format', 'json',
      '--permission-mode', 'acceptEdits',
      '--effort', state.effort || 'max',
      '--allowedTools', [
        ...['Read', 'Write', 'Edit', 'Glob', 'Grep'].map((t) => `${t}(${claudePath(SANDBOX_DIR)}/**)`),
        'WebFetch', 'WebSearch',
      ].join(','),
    ];
    if (!dryRun && state.session_id) args.push('--resume', state.session_id);

    const env = {
      ...process.env,
      ANTHROPIC_BASE_URL: ROUTER_URL,
      ANTHROPIC_AUTH_TOKEN: ROUTER_API_KEY,
      ANTHROPIC_MODEL: state.model,
      ANTHROPIC_DEFAULT_SONNET_MODEL: state.model,
      ANTHROPIC_DEFAULT_HAIKU_MODEL: state.model,
      ANTHROPIC_DEFAULT_OPUS_MODEL: state.model,
      NO_PROXY: '127.0.0.1,localhost',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      // Declare the true context window but compact earlier than it:
      // avoids both premature compaction (fake 200k) and attention dilution near 1M.
      CLAUDE_CODE_MAX_CONTEXT_TOKENS: process.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS || '1000000',
      CLAUDE_CODE_AUTO_COMPACT_WINDOW: process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW || '300000',
    };

    const child = spawn(CLAUDE_EXE, args, { cwd: SANDBOX_DIR, env, stdio: ['ignore', 'pipe', 'pipe'] });
    currentChild = child;
    child.on('close', () => { if (currentChild === child) currentChild = null; });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d.toString()));
    child.stderr.on('data', (d) => (stderr += d.toString()));

    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve({ ok: false, text: '超时（600秒）已终止本次执行。', sec: ((Date.now() - t0) / 1000).toFixed(1) });
    }, 600000);

    child.on('close', (code) => {
      clearTimeout(timer);
      const sec = ((Date.now() - t0) / 1000).toFixed(1);
      if (stopRequested) {
        stopRequested = false;
        resolve({ ok: false, text: '（已按 /stop 中止）', sec });
        return;
      }
      try {
        const data = JSON.parse(stdout);
        if (!dryRun && data.session_id && !data.is_error) {
          state.session_id = data.session_id;
          saveState(state);
        }
        const usage = data.usage || {};
        const outTok = Number(usage.output_tokens || 0);
        const thinkTok = Number(usage.output_tokens_details?.thinking_tokens || 0);
        const apiMs = Number(data.duration_api_ms || 0);
        const tokPerSec = outTok > 0 && apiMs > 0 ? (outTok / (apiMs / 1000)).toFixed(1) : null;
        const ctxTok = Number(usage.input_tokens || 0)
          + Number(usage.cache_read_input_tokens || 0)
          + Number(usage.cache_creation_input_tokens || 0);
        const reply = (data.result || '').trim() || `(无文本输出, exit=${code})`;
        resolve({ ok: !data.is_error, text: reply, sec, cost: data.total_cost_usd, outTok, thinkTok, tokPerSec, ctxTok });
      } catch {
        resolve({ ok: false, text: `解析失败 (exit=${code}): ${(stdout || stderr).slice(0, 600)}`, sec });
      }
    });
  });
}

// 5. Serial queue + message dedupe
const seenIds = new Set();
let queue = Promise.resolve();
let currentChild = null;
let stopRequested = false;

// ---- reminders ----
function loadReminders() {
  try {
    return JSON.parse(fs.readFileSync(REMIND_FILE, 'utf8')).items || [];
  } catch {
    return [];
  }
}
function saveReminders(items) {
  try {
    fs.writeFileSync(REMIND_FILE, JSON.stringify({ items }, null, 2), 'utf8');
  } catch (e) {
    console.error('saveReminders failed:', e?.message || e);
  }
}
function fmtTime(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
function nextAt(h, m) {
  const now = new Date();
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate(), h, m, 0, 0);
  if (d.getTime() <= now.getTime()) d.setDate(d.getDate() + 1);
  return d.getTime();
}

function checkReminders() {
  const items = loadReminders();
  if (!items.length || !state.chat_id) return;
  const now = Date.now();
  const GRACE = 10 * 60 * 1000; // 迟到超过 10 分钟就跳过，避免重启后把陈年提醒一次性倒出来
  let changed = false;
  for (const r of items) {
    if (r.due > now) continue;
    const late = now - r.due;
    if (late <= GRACE) {
      sendText(state.chat_id, `⏰ 提醒：${r.text}`).catch((e) => console.error('remind send failed:', e?.message || e));
      console.log(`[remind] fired: ${r.text} (late ${Math.round(late / 1000)}s)`);
    } else {
      console.log(`[remind] skipped stale: ${r.text} (late ${Math.round(late / 60000)}min)`);
    }
    if (r.repeat === 'daily') {
      while (r.due <= now) r.due += 86400000;
    } else {
      r.done = true;
    }
    changed = true;
  }
  if (changed) saveReminders(items.filter((r) => !r.done));
}


function handleCommand(text) {
  if (text === '/new') {
    state.session_id = null;
    saveState(state);
    return '已开启新会话（上下文已清空）。';
  }
  if (text === '/restart') {
    setTimeout(() => restartSelf(), 2500);
    return '正在重启桥接进程，约 5 秒后恢复。（会话与配置保留）';
  }
  if (text === '/stop') {
    if (currentChild) {
      stopRequested = true;
      try { currentChild.kill('SIGKILL'); } catch (e) { /* ignore */ }
      return '已中止当前任务。';
    }
    return '当前没有正在执行的任务。';
  }
  if (text === '/status') {
    return `模型: ${state.model}\n思考深度: ${state.effort}\n沙盒目录: ${SANDBOX_DIR}\n会话ID: ${state.session_id || '(未开始)'}\n进程PID: ${process.pid}\n支持类型: 文本 / 图文 / 图片 / PDF与Office文件 / 网页链接 / 回传附件\n可用模型别名: ${aliasList()}`;
  }
  if (text === '/help') {
    return '可用指令：\n/new — 开启新会话\n/stop — 中止当前任务\n/restart — 重启桥接进程\n/status — 查看状态\n/remind 18:30 喝水 — 一次提醒（可写完整日期）\n/remind daily 08:00 吃药 — 每日提醒\n/reminders — 查看提醒\n/unremind 1 — 删除第 1 条\n/model <别名或模型名> — 切换模型（当前别名: ${aliasList()}）\n/effort <low|medium|high|max> — 切换思考深度\n/help — 帮助';
  }
  if (text === '/reminders') {
    const items = loadReminders();
    if (!items.length) return '当前没有提醒。';
    return '提醒列表：\n' + items.map((r, i) => `${i + 1}. ${fmtTime(r.due)}${r.repeat === 'daily' ? '（每日）' : ''} — ${r.text}`).join('\n');
  }
  if (text.startsWith('/unremind')) {
    const n = parseInt(text.slice(9).trim(), 10);
    const items = loadReminders();
    if (!Number.isInteger(n) || n < 1 || n > items.length) return '用法：/unremind <序号>，序号见 /reminders';
    const [rm] = items.splice(n - 1, 1);
    saveReminders(items);
    return `已删除：${rm.text}`;
  }
  if (text.startsWith('/remind')) {
    const rest = text.slice(7).trim();
    let m, due;
    let repeat = 'none';
    let body = '';
    if ((m = rest.match(/^daily\s+(\d{1,2}):(\d{2})\s+([\s\S]+)$/i))) {
      repeat = 'daily';
      due = nextAt(Number(m[1]), Number(m[2]));
      body = m[3];
    } else if ((m = rest.match(/^(\d{4})-(\d{1,2})-(\d{1,2})\s+(\d{1,2}):(\d{2})\s+([\s\S]+)$/))) {
      due = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), 0, 0).getTime();
      body = m[6];
      if (due <= Date.now()) return '这个时间已经过去了，请给未来的时间。';
    } else if ((m = rest.match(/^(\d{1,2}):(\d{2})\s+([\s\S]+)$/))) {
      due = nextAt(Number(m[1]), Number(m[2]));
      body = m[3];
    } else {
      return '用法：\n/remind 18:30 喝水\n/remind 2026-12-03 09:00 开会\n/remind daily 08:00 吃药';
    }
    if (!state.chat_id) return '还没记录会话，先随便发一句再设提醒。';
    const items = loadReminders();
    items.push({ id: Date.now().toString(36), due, text: body.trim(), repeat });
    saveReminders(items);
    return `已设定：${fmtTime(due)}${repeat === 'daily' ? '（每日）' : ''} — ${body.trim()}`;
  }
  if (text.startsWith('/model')) {
    const arg = text.slice(6).trim();
    if (!arg) return `当前模型: ${state.model}\n用法: /model <别名> 或完整模型名，可用别名: ${aliasList()}`;
    state.model = MODEL_ALIASES[arg] || arg;
    state.session_id = null; // fresh session on model switch
    saveState(state);
    return `已切换模型为: ${state.model}（已重置会话）。`;
  }
  if (text.startsWith('/effort')) {
    const arg = text.slice(7).trim().toLowerCase();
    const valid = ['low', 'medium', 'high', 'max'];
    if (!arg || !valid.includes(arg)) {
      return `当前思考深度: ${state.effort}\n可选: ${valid.join(' / ')}`;
    }
    state.effort = arg;
    saveState(state);
    return `已切换思考深度为: ${state.effort}`;
  }
  return null;
}

function formatCtx(n) {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}

function buildFooter(res) {
  const parts = [state.model, state.effort];
  if (res.ctxTok > 0) parts.push(formatCtx(res.ctxTok));
  return `\n\n${parts.join(' · ')}`;
}

async function processMessage(msg) {
  const chatId = msg.chat_id;
  const messageId = msg.message_id;
  if (msg.message_type === 'text') {
    const rawText = (JSON.parse(msg.content || '{}').text || '').trim();
    if (!rawText) return;
    const cmdReply = handleCommand(rawText);
    if (cmdReply) {
      await sendText(chatId, cmdReply);
      return;
    }
  }

  const reactionId = await addTypingReaction(messageId);
  try {
    const prompt = await buildPromptFromMessage(msg);
    if (!prompt) {
      await sendText(chatId, `暂不支持该消息类型（${msg.message_type}），请发送文字、图文、图片或文档文件。`);
      return;
    }
    console.log(`[${new Date().toLocaleTimeString()}] -> claude (${msg.message_type}, ${state.model}, effort=${state.effort}): ${prompt.slice(0, 70).replace(/\n/g, ' ')}`);
    const finalPrompt = /(?:发我|发回|给我发|导出|生成.*(?:文件|图|表|pdf|doc|xlsx|csv|md))/i.test(prompt)
      ? `${prompt}\n\n（提示：若生成了需要回传到飞书的文件或图片，请在回复末尾另起一行写 [SEND_FILE:沙盒内相对路径]）`
      : prompt;
    const res = await runClaude(finalPrompt);

    const sendFiles = [];
    const cleanText = res.text.replace(/^\[SEND_FILE:([^\]]+)\]\s*$/gm, (_, p) => {
      sendFiles.push(p.trim());
      return '';
    }).trim();

    const extraNotes = [];
    for (const rel of sendFiles) {
      try {
        const warn = await sendImageOrFile(chatId, rel);
        if (warn) extraNotes.push(warn);
      } catch (e) {
        extraNotes.push(`（附件发送失败 ${rel}: ${e?.message || e}）`);
      }
    }

    const body = [cleanText || '（已回传附件）', ...extraNotes].join('\n');
    await sendText(chatId, body + buildFooter(res));
    console.log(`[${new Date().toLocaleTimeString()}] <- reply (${res.sec}s, tok/s=${res.tokPerSec || '-'}, files=${sendFiles.length}, ok=${res.ok})`);
  } finally {
    await removeReaction(messageId, reactionId);
  }
}

// 6. Start Feishu WebSocket Long Connection
const dispatcher = new lark.EventDispatcher({}).register({
  'im.message.receive_v1': async (data) => {
    try {
      const msg = data.message || {};
      const openId = data.sender?.sender_id?.open_id;
      console.log(`[event] type=${msg.message_type || '?'} id=...${(msg.message_id || '').slice(-8)} chat=${msg.chat_type} from=...${(openId || '').slice(-6)}`);
      if (msg.chat_type !== 'p2p' || openId !== ALLOWED_OPEN_ID) {
        console.log(`[skip] 非私聊或发送者不匹配 chat=${msg.chat_type} expect=...${(ALLOWED_OPEN_ID || '').slice(-6)} got=...${(openId || '').slice(-6)}`);
        return;
      }
      if (seenIds.has(msg.message_id)) return;
      seenIds.add(msg.message_id);
      if (seenIds.size > 500) seenIds.delete(seenIds.values().next().value);
      if (state.chat_id !== msg.chat_id) {
        state.chat_id = msg.chat_id;
        saveState(state);
      }
      queue = queue.then(() => processMessage(msg)).catch(console.error);
    } catch (e) {
      console.error('Dispatch error:', e);
    }
  },
});

if (process.argv.includes('--self-test')) {
  (async () => {
    const res = await runClaude('请用一句话确认你已收到 CLAUDE.md 工作守则', { dryRun: true });
    console.log('SELF-TEST:', res);
    console.log('FOOTER:', buildFooter(res).trim());
    process.exit(res.ok ? 0 : 1);
  })();
} else {
  ensureSingleInstance();
  const wsClient = new lark.WSClient({ appId: APP_ID, appSecret: APP_SECRET, loggerLevel: lark.LoggerLevel.info });
  wsClient.start({ eventDispatcher: dispatcher });
  setInterval(checkReminders, 20000);
  console.log(`Feishu Claude Bridge started | pid=${process.pid} | model=${state.model} | effort=${state.effort} | sandbox=${SANDBOX_DIR}`);
}
