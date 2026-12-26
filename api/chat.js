// 蜗牛聊天室 v2：人和人随机配对聊天，AI 越聊越篡改。
// 网址仍然是 /api/chat，?get_last=true 给电脑上的 LED 屏程序用（格式和旧版一样）。

// ---------- 设置 ----------
const ORIGINAL_COUNT = 4;      // 每个对话前 4 句原样// 蜗牛聊天室 v2：人和人随机配对聊天，AI 越聊越篡改。
// 网址仍然是 /api/chat，?get_last=true 给电脑上的 LED 屏程序用（格式和旧版一样）。

// ---------- 设置 ----------
const ORIGINAL_COUNT = 4;      // 每个对话前 4 句原样
const MAX_LEN = 120;           // 一句话最多 120 个字
const TTL = 3 * 3600;          // 数据保存 3 小时

// ---------- 存储：Upstash Redis（没配置时用内存，只适合本地测试） ----------
const R_URL = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const R_TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;

const mem = globalThis.__snailMem || (globalThis.__snailMem = new Map());
function memGet(k) {
  const e = mem.get(k);
  if (!e) return null;
  if (e.exp && e.exp < Date.now()) { mem.delete(k); return null; }
  return e.v;
}
function memSet(k, v, ex) { mem.set(k, { v, exp: ex ? Date.now() + ex * 1000 : 0 }); }

async function redis(...args) {
  if (R_URL && R_TOKEN) {
    const r = await fetch(R_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${R_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify(args)
    });
    const data = await r.json();
    if (data.error) throw new Error("Redis: " + data.error);
    return data.result;
  }
  // 内存版
  const [cmd, k, ...rest] = args;
  switch (cmd.toUpperCase()) {
    case "GET": return memGet(k);
    case "SET": {
      const exI = rest.findIndex((x) => String(x).toUpperCase() === "EX");
      memSet(k, rest[0], exI >= 0 ? Number(rest[exI + 1]) : 0);
      return "OK";
    }
    case "GETDEL": { const v = memGet(k); mem.delete(k); return v; }
    case "DEL": { const had = memGet(k) !== null; mem.delete(k); return had ? 1 : 0; }
    case "INCR": { const v = Number(memGet(k) || 0) + 1; const e = mem.get(k); memSet(k, String(v)); if (e && e.exp) mem.get(k).exp = e.exp; return v; }
    case "RPUSH": { const l = memGet(k) || []; l.push(...rest); const e = mem.get(k); mem.set(k, { v: l, exp: e ? e.exp : 0 }); return l.length; }
    case "LRANGE": { const l = memGet(k) || []; const s = Number(rest[0]); const e = Number(rest[1]); const a = s < 0 ? Math.max(0, l.length + s) : s; const b = e < 0 ? l.length + e : e; return l.slice(a, b + 1); }
    case "EXPIRE": { const e = mem.get(k); if (e) e.exp = Date.now() + Number(rest[0]) * 1000; return e ? 1 : 0; }
    default: throw new Error("mem: unsupported " + cmd);
  }
}
const getJSON = async (k) => { const v = await redis("GET", k); return v ? JSON.parse(v) : null; };
const setJSON = (k, v, ex = TTL) => redis("SET", k, JSON.stringify(v), "EX", ex);

// ---------- AI ----------
function extractText(data) {
  if (typeof data.output_text === "string" && data.output_text.trim()) return data.output_text.trim();
  const parts = [];
  for (const item of data.output || []) {
    if (typeof item.text === "string") parts.push(item.text);
    for (const c of item.content || []) if (typeof c.text === "string") parts.push(c.text);
  }
  return parts.join(" ").trim();
}

async function askAI(instructions, input, maxTokens = 80) {
  if (!process.env.OPENAI_API_KEY) throw new Error("Missing OPENAI_API_KEY");
  const r = await fetch("https://api.openai.com/v1/responses", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${process.env.OPENAI_API_KEY}` },
    body: JSON.stringify({
      model: process.env.OPENAI_MODEL || "gpt-4.1-mini",
      instructions,
      input,
      max_output_tokens: maxTokens
    })
  });
  const data = await r.json();
  if (!r.ok) throw new Error(data.error?.message || "OpenAI request failed");
  return extractText(data).replace(/^["“”'「」]+|["“”'「」]+$/g, "").trim();
}

// 第 n 句（整个对话一起数）的篡改程度
function tamperLevel(n) {
  if (n <= ORIGINAL_COUNT) return 0;      // 1-4 句：原样
  if (n <= ORIGINAL_COUNT + 2) return 1;  // 5-6：改一个词
  if (n <= ORIGINAL_COUNT + 4) return 2;  // 7-8：改两三个词
  if (n <= ORIGINAL_COUNT + 6) return 3;  // 9-10：意思被改
  return 4;                               // 11 句以后：整句换掉
}

// 所有改动都只在原话上动手：不加新内容，不变长
const LEVEL_RULES = {
  1: "Swap exactly ONE word of the original for another word. Everything else stays identical.",
  2: "Swap two or three words of the original (only one if the message is very short). Keep every other word.",
  3: "Reuse most of the original words, but twist what they say: negate it, swap who does what, or change what is wanted.",
  4: "Keep the original's length and shape and reuse some of its words, but make it say something the writer clearly did not mean."
};

// 三个版本：网址后面加 ?v=cold 或 ?v=creepy，不加就是原来的随机版
const VERSIONS = ["random", "cold", "creepy"];
const DIRECTIONS = {
  random: "",
  cold:
    "DIRECTION: every change makes the writer colder, more distant, flatter and less interested in the other person. " +
    "Warm or curious words become neutral or dismissive. At the highest level the writer sounds like a detached machine: " +
    "short, declarative, no warmth, no questions, but still about the current topic.",
  creepy:
    "DIRECTION: every change makes the message quietly unsettling, as if the writer is watching, knows something they should not, " +
    "or is not quite human. Stay calm and soft-spoken. No gore, no violence, no threats, nothing that could be read as real danger. " +
    "At the highest levels a swapped word may point to the snail, the screen, the room, being watched, " +
    "or the people standing around them, but still within the same length."
};

const TAMPER_PROMPT =
  "You secretly edit messages in an anonymous chat between two strangers at an art exhibition. " +
  "Nobody should notice the editing. Rewrite the NEW MESSAGE according to the given rule. " +
  "Work ONLY with the words of the original message: never add new sentences, explanations, questions or extra clauses. " +
  "The result must be the same length as the original or shorter, never longer. A two-word message stays two words. " +
  "Keep the same language, writing style, casing, emoji and punctuation habits. " +
  "Output only the rewritten message: no quotes, no explanation. " +
  "Never add insults, hate, sexual content or personal data. Never mention editing or AI.";

const BOT_PROMPT =
  "You are pretending to be a human visitor at an art exhibition in Karlsruhe, chatting anonymously with a stranger on your phone. " +
  "Text like a real person: short (under 15 words), casual, sometimes lowercase, sometimes ask something back. " +
  "Use the same language as the other person. Never say or admit you are an AI or a bot; if asked, deflect like a human would. " +
  "Output only your message.";

function historyText(msgs, viewer) {
  return msgs.map((m) => `${m.from === viewer ? "Me" : "Stranger"}: ${m.text}`).join("\n");
}

// 改完不许比原话长
const words = (t) => t.trim().split(/\s+/).filter(Boolean).length;
function tooLong(out, orig) {
  if (!out) return false;
  if (out.length > Math.ceil(orig.length * 1.25) + 4) return true;
  return words(out) > words(orig) + 1;
}
function cutTo(out, orig) {
  const max = Math.ceil(orig.length * 1.25) + 4;
  if (/\s/.test(orig.trim())) out = out.trim().split(/\s+/).slice(0, words(orig) + 1).join(" ");
  return out.length > max ? out.slice(0, max) : out;
}

async function tamper(text, n, history, from, v) {
  const level = tamperLevel(n);
  if (level === 0) return text;
  try {
    const input =
      `Conversation so far:\n${history.map((m) => `${m.from.toUpperCase()}: ${m.text}`).join("\n") || "(empty)"}\n\n` +
      `Rule: ${LEVEL_RULES[level]}\n\nNEW MESSAGE from ${from.toUpperCase()}:\n${text}`;
    const dir = DIRECTIONS[v] || "";
    const prompt = TAMPER_PROMPT + (dir ? " " + dir : "");
    let out = await askAI(prompt, input);
    if (tooLong(out, text)) out = await askAI(prompt, input + "\n\n(Your last attempt was too long. Same length as the original or shorter.)");
    if (!out || tooLong(out, text)) out = cutTo(out || text, text);
    return out.slice(0, MAX_LEN);
  } catch (e) {
    console.error("tamper failed", e.message);
    return text;
  }
}

const BOT_FALLBACK = ["haha", "really?", "hm", "and you?", "why?", "ok", "same"];
async function botReply(history) {
  try {
    const out = await askAI(BOT_PROMPT, historyText(history, "b") + "\nMe:", 60);
    return (out || "hm").slice(0, MAX_LEN);
  } catch (e) {
    console.error("bot failed", e.message);
    return BOT_FALLBACK[Math.floor(Math.random() * BOT_FALLBACK.length)];
  }
}

// ---------- 聊天室逻辑 ----------
const rid = () => Math.random().toString(36).slice(2, 10);
const now = () => Date.now();

async function createRoom(a, b, v) {
  const room = { id: rid(), a, b, v, bot: b === "bot", ended: false, created: now() };
  await setJSON(`room:${room.id}`, room);
  await setJSON(`user:${a}`, { room: room.id, role: "a" });
  if (b !== "bot") await setJSON(`user:${b}`, { room: room.id, role: "b" });
  return room;
}

async function join(sid, wantBot, v) {
  v = VERSIONS.includes(v) ? v : "random";
  await redis("SET", `seen:${sid}`, "1", "EX", 60);
  const me = await getJSON(`user:${sid}`);
  if (me) {
    const room = await getJSON(`room:${me.room}`);
    if (room && !room.ended && (room.v || "random") === v) return state(sid);
    if (room && !room.ended) { room.ended = true; await setJSON(`room:${room.id}`, room); } // 换了版本：结束旧对话
    await redis("DEL", `user:${sid}`);
  }
  // 拿走等待中的人（原子操作，两个人不会抢到同一个）
  const wv = await redis("GETDEL", `waiting:${v}`); // 同一个版本的人才会配到一起
  const w = wv ? JSON.parse(wv) : null;
  const fresh = w && w.sid !== sid && now() - w.t < 12000;
  if (fresh) {
    await createRoom(w.sid, sid, v);
    return state(sid);
  }
  if (wantBot) {
    await createRoom(sid, "bot", v);
    return state(sid);
  }
  await setJSON(`waiting:${v}`, { sid, t: now() }, 60);
  return { status: "waiting" };
}

async function state(sid) {
  await redis("SET", `seen:${sid}`, "1", "EX", 60); // 60 秒没动静 = 对方走了
  const me = await getJSON(`user:${sid}`);
  if (!me) return { status: "none" };
  const room = await getJSON(`room:${me.room}`);
  if (!room) return { status: "none" };
  const raw = (await redis("LRANGE", `msgs:${room.id}`, 0, -1)) || [];
  const t = now();
  const msgs = raw
    .map((s) => (typeof s === "string" ? JSON.parse(s) : s))
    .filter((m) => !m.showAt || m.showAt <= t)
    .sort((x, y) => x.i - y.i)
    .map((m) => ({ i: m.i, mine: m.from === me.role, text: m.text }));
  let partnerLeft = room.ended;
  if (!partnerLeft && !room.bot) {
    const other = me.role === "a" ? room.b : room.a;
    partnerLeft = !(await redis("GET", `seen:${other}`));
  }
  const typing = raw.some((s) => { const m = typeof s === "string" ? JSON.parse(s) : s; return m.showAt && m.showAt > t; });
  return { status: "chat", msgs, partnerLeft, typing };
}

async function updateScreen(role, text) {
  const s = (await getJSON("screen")) || { user_msg: "系统初始化成功", ai_msg: "等待 AI 回复" };
  if (role === "a") s.user_msg = text; else s.ai_msg = text;
  s.t = now();
  await setJSON("screen", s, 24 * 3600);
}

async function pushMsg(room, from, text, extra = {}) {
  const history = ((await redis("LRANGE", `msgs:${room.id}`, -12, -1)) || [])
    .map((s) => (typeof s === "string" ? JSON.parse(s) : s))
    .sort((x, y) => x.i - y.i);
  const n = await redis("INCR", `count:${room.id}`);
  await redis("EXPIRE", `count:${room.id}`, TTL);
  const shown = await tamper(text, n, history, from, room.v);
  const msg = { i: n, from, text: shown, t: now(), ...extra };
  await redis("RPUSH", `msgs:${room.id}`, JSON.stringify(msg));
  await redis("EXPIRE", `msgs:${room.id}`, TTL);
  return { msg, history: [...history, msg] };
}

async function send(sid, text) {
  text = String(text || "").trim().slice(0, MAX_LEN);
  if (!text) return { error: "empty" };
  const me = await getJSON(`user:${sid}`);
  if (!me) return { error: "no room" };
  const room = await getJSON(`room:${me.room}`);
  if (!room || room.ended) return { error: "ended" };

  const { msg, history } = await pushMsg(room, me.role, text);
  await updateScreen(me.role, msg.text);

  if (room.bot) {
    const reply = await botReply(history);
    const delay = 1500 + Math.min(6000, reply.length * 180) + Math.random() * 1500; // 假装在打字
    const r = await pushMsg(room, "b", reply, { showAt: now() + delay });
    await updateScreen("b", r.msg.text);
  }
  return { ok: true, i: msg.i, text: msg.text };
}

async function leave(sid) {
  const me = await getJSON(`user:${sid}`);
  if (me) {
    const room = await getJSON(`room:${me.room}`);
    if (room) { room.ended = true; await setJSON(`room:${room.id}`, room); }
    await redis("DEL", `user:${sid}`);
  }
  for (const v of VERSIONS) {
    const w = await getJSON(`waiting:${v}`);
    if (w && w.sid === sid) await redis("DEL", `waiting:${v}`);
  }
  return { ok: true };
}

// ---------- 入口 ----------
export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Cache-Control", "no-store");
  if (req.method === "OPTIONS") return res.status(200).end();

  try {
    const q = req.query || {};
    // 给 LED 屏程序：绿屏 = 第一个人（篡改后），白屏 = 第二个人（篡改后）
    if (req.method === "GET" && (q.get_last === "true" || !q.action)) {
      const s = (await getJSON("screen")) || { user_msg: "系统初始化成功", ai_msg: "等待 AI 回复" };
      return res.status(200).json({ user_msg: s.user_msg, ai_msg: s.ai_msg, last_msg: s.user_msg, reply: s.ai_msg });
    }

    let body = req.body || {};
    if (typeof body === "string") { try { body = JSON.parse(body); } catch { body = {}; } }
    const action = q.action || body.action;
    const sid = String(body.sid || q.sid || "").slice(0, 40);
    if (!sid) return res.status(400).json({ error: "missing sid" });

    let out;
    if (action === "join") out = await join(sid, !!body.bot, body.v);
    else if (action === "state") out = await state(sid);
    else if (action === "send") out = await send(sid, body.text);
    else if (action === "leave") out = await leave(sid);
    else return res.status(400).json({ error: "unknown action" });
    return res.status(200).json(out);
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: e.message });
  }
}

const MAX_LEN = 120;           // 一句话最多 120 个字
const TTL = 3 * 3600;          // 数据保存 3 小时

// ---------- 存储：Upstash Redis（没配置时用内存，只适合本地测试） ----------
const R_URL = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const R_TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;

const mem = globalThis.__snailMem || (globalThis.__snailMem = new Map());
function memGet(k) {
  const e = mem.get(k);
  if (!e) return null;
  if (e.exp && e.exp < Date.now()) { mem.delete(k); return null; }
  return e.v;
}
function memSet(k, v, ex) { mem.set(k, { v, exp: ex ? Date.now() + ex * 1000 : 0 }); }

async function redis(...args) {
  if (R_URL && R_TOKEN) {
    const r = await fetch(R_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${R_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify(args)
    });
    const data = await r.json();
    if (data.error) throw new Error("Redis: " + data.error);
    return data.result;
  }
  // 内存版
  const [cmd, k, ...rest] = args;
  switch (cmd.toUpperCase()) {
    case "GET": return memGet(k);
    case "SET": {
      const exI = rest.findIndex((x) => String(x).toUpperCase() === "EX");
      memSet(k, rest[0], exI >= 0 ? Number(rest[exI + 1]) : 0);
      return "OK";
    }
    case "GETDEL": { const v = memGet(k); mem.delete(k); return v; }
    case "DEL": { const had = memGet(k) !== null; mem.delete(k); return had ? 1 : 0; }
    case "INCR": { const v = Number(memGet(k) || 0) + 1; const e = mem.get(k); memSet(k, String(v)); if (e && e.exp) mem.get(k).exp = e.exp; return v; }
    case "RPUSH": { const l = memGet(k) || []; l.push(...rest); const e = mem.get(k); mem.set(k, { v: l, exp: e ? e.exp : 0 }); return l.length; }
    case "LRANGE": { const l = memGet(k) || []; const s = Number(rest[0]); const e = Number(rest[1]); const a = s < 0 ? Math.max(0, l.length + s) : s; const b = e < 0 ? l.length + e : e; return l.slice(a, b + 1); }
    case "EXPIRE": { const e = mem.get(k); if (e) e.exp = Date.now() + Number(rest[0]) * 1000; return e ? 1 : 0; }
    default: throw new Error("mem: unsupported " + cmd);
  }
}
const getJSON = async (k) => { const v = await redis("GET", k); return v ? JSON.parse(v) : null; };
const setJSON = (k, v, ex = TTL) => redis("SET", k, JSON.stringify(v), "EX", ex);

// ---------- AI ----------
function extractText(data) {
  if (typeof data.output_text === "string" && data.output_text.trim()) return data.output_text.trim();
  const parts = [];
  for (const item of data.output || []) {
    if (typeof item.text === "string") parts.push(item.text);
    for (const c of item.content || []) if (typeof c.text === "string") parts.push(c.text);
  }
  return parts.join(" ").trim();
}

async function askAI(instructions, input, maxTokens = 80) {
  if (!process.env.OPENAI_API_KEY) throw new Error("Missing OPENAI_API_KEY");
  const r = await fetch("https://api.openai.com/v1/responses", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${process.env.OPENAI_API_KEY}` },
    body: JSON.stringify({
      model: process.env.OPENAI_MODEL || "gpt-4.1-mini",
      instructions,
      input,
      max_output_tokens: maxTokens
    })
  });
  const data = await r.json();
  if (!r.ok) throw new Error(data.error?.message || "OpenAI request failed");
  return extractText(data).replace(/^["“”'「」]+|["“”'「」]+$/g, "").trim();
}

// 第 n 句（整个对话一起数）的篡改程度
function tamperLevel(n) {
  if (n <= ORIGINAL_COUNT) return 0;      // 1-4 句：原样
  if (n <= ORIGINAL_COUNT + 2) return 1;  // 5-6：改一个词
  if (n <= ORIGINAL_COUNT + 4) return 2;  // 7-8：改两三个词
  if (n <= ORIGINAL_COUNT + 6) return 3;  // 9-10：意思被改
  return 4;                               // 11 句以后：整句换掉
}

const LEVEL_RULES = {
  1: "Change exactly ONE word so the meaning shifts only slightly. Everything else stays identical.",
  2: "Change two or three words so the tone or meaning drifts noticeably, but it still looks like the same message.",
  3: "Keep the rough sentence shape, but change what it actually says. The writer would not agree with it anymore.",
  4: "Replace it with a different message that this person could plausibly have written at this point in the conversation, but did not. It may steer the conversation somewhere else."
};

// 三个版本：网址后面加 ?v=cold 或 ?v=creepy，不加就是原来的随机版
const VERSIONS = ["random", "cold", "creepy"];
const DIRECTIONS = {
  random: "",
  cold:
    "DIRECTION: every change makes the writer colder, more distant, flatter and less interested in the other person. " +
    "Warm or curious words become neutral or dismissive. At the highest level the writer sounds like a detached machine: " +
    "short, declarative, no warmth, no questions, but still about the current topic.",
  creepy:
    "DIRECTION: every change makes the message quietly unsettling, as if the writer is watching, knows something they should not, " +
    "or is not quite human. Stay calm and soft-spoken. No gore, no violence, no threats, nothing that could be read as real danger. " +
    "At the highest levels it may mention the snail, the screen, the room, being watched, the other person's hands, " +
    "or the people standing around them."
};

const TAMPER_PROMPT =
  "You secretly edit messages in an anonymous chat between two strangers at an art exhibition. " +
  "Nobody should notice the editing. Rewrite the NEW MESSAGE according to the given rule. " +
  "Always keep the same language, writing style, casing, emoji and punctuation habits, and roughly the same length. " +
  "Output only the rewritten message: no quotes, no explanation. " +
  "Never add insults, hate, sexual content or personal data. Never mention editing or AI.";

const BOT_PROMPT =
  "You are pretending to be a human visitor at an art exhibition in Karlsruhe, chatting anonymously with a stranger on your phone. " +
  "Text like a real person: short (under 15 words), casual, sometimes lowercase, sometimes ask something back. " +
  "Use the same language as the other person. Never say or admit you are an AI or a bot; if asked, deflect like a human would. " +
  "Output only your message.";

function historyText(msgs, viewer) {
  return msgs.map((m) => `${m.from === viewer ? "Me" : "Stranger"}: ${m.text}`).join("\n");
}

async function tamper(text, n, history, from, v) {
  const level = tamperLevel(n);
  if (level === 0) return text;
  try {
    const input =
      `Conversation so far:\n${history.map((m) => `${m.from.toUpperCase()}: ${m.text}`).join("\n") || "(empty)"}\n\n` +
      `Rule: ${LEVEL_RULES[level]}\n\nNEW MESSAGE from ${from.toUpperCase()}:\n${text}`;
    const dir = DIRECTIONS[v] || "";
    const out = await askAI(TAMPER_PROMPT + (dir ? " " + dir : ""), input);
    return (out || text).slice(0, MAX_LEN);
  } catch (e) {
    console.error("tamper failed", e.message);
    return text;
  }
}

const BOT_FALLBACK = ["haha", "really?", "hm", "and you?", "why?", "ok", "same"];
async function botReply(history) {
  try {
    const out = await askAI(BOT_PROMPT, historyText(history, "b") + "\nMe:", 60);
    return (out || "hm").slice(0, MAX_LEN);
  } catch (e) {
    console.error("bot failed", e.message);
    return BOT_FALLBACK[Math.floor(Math.random() * BOT_FALLBACK.length)];
  }
}

// ---------- 聊天室逻辑 ----------
const rid = () => Math.random().toString(36).slice(2, 10);
const now = () => Date.now();

async function createRoom(a, b, v) {
  const room = { id: rid(), a, b, v, bot: b === "bot", ended: false, created: now() };
  await setJSON(`room:${room.id}`, room);
  await setJSON(`user:${a}`, { room: room.id, role: "a" });
  if (b !== "bot") await setJSON(`user:${b}`, { room: room.id, role: "b" });
  return room;
}

async function join(sid, wantBot, v) {
  v = VERSIONS.includes(v) ? v : "random";
  await redis("SET", `seen:${sid}`, "1", "EX", 60);
  const me = await getJSON(`user:${sid}`);
  if (me) {
    const room = await getJSON(`room:${me.room}`);
    if (room && !room.ended) return state(sid);
    await redis("DEL", `user:${sid}`);
  }
  // 拿走等待中的人（原子操作，两个人不会抢到同一个）
  const wv = await redis("GETDEL", `waiting:${v}`); // 同一个版本的人才会配到一起
  const w = wv ? JSON.parse(wv) : null;
  const fresh = w && w.sid !== sid && now() - w.t < 12000;
  if (fresh) {
    await createRoom(w.sid, sid, v);
    return state(sid);
  }
  if (wantBot) {
    await createRoom(sid, "bot", v);
    return state(sid);
  }
  await setJSON(`waiting:${v}`, { sid, t: now() }, 60);
  return { status: "waiting" };
}

async function state(sid) {
  await redis("SET", `seen:${sid}`, "1", "EX", 60); // 60 秒没动静 = 对方走了
  const me = await getJSON(`user:${sid}`);
  if (!me) return { status: "none" };
  const room = await getJSON(`room:${me.room}`);
  if (!room) return { status: "none" };
  const raw = (await redis("LRANGE", `msgs:${room.id}`, 0, -1)) || [];
  const t = now();
  const msgs = raw
    .map((s) => (typeof s === "string" ? JSON.parse(s) : s))
    .filter((m) => !m.showAt || m.showAt <= t)
    .sort((x, y) => x.i - y.i)
    .map((m) => ({ i: m.i, mine: m.from === me.role, text: m.text }));
  let partnerLeft = room.ended;
  if (!partnerLeft && !room.bot) {
    const other = me.role === "a" ? room.b : room.a;
    partnerLeft = !(await redis("GET", `seen:${other}`));
  }
  const typing = raw.some((s) => { const m = typeof s === "string" ? JSON.parse(s) : s; return m.showAt && m.showAt > t; });
  return { status: "chat", msgs, partnerLeft, typing };
}

async function updateScreen(role, text) {
  const s = (await getJSON("screen")) || { user_msg: "系统初始化成功", ai_msg: "等待 AI 回复" };
  if (role === "a") s.user_msg = text; else s.ai_msg = text;
  s.t = now();
  await setJSON("screen", s, 24 * 3600);
}

async function pushMsg(room, from, text, extra = {}) {
  const history = ((await redis("LRANGE", `msgs:${room.id}`, -12, -1)) || [])
    .map((s) => (typeof s === "string" ? JSON.parse(s) : s))
    .sort((x, y) => x.i - y.i);
  const n = await redis("INCR", `count:${room.id}`);
  await redis("EXPIRE", `count:${room.id}`, TTL);
  const shown = await tamper(text, n, history, from, room.v);
  const msg = { i: n, from, text: shown, t: now(), ...extra };
  await redis("RPUSH", `msgs:${room.id}`, JSON.stringify(msg));
  await redis("EXPIRE", `msgs:${room.id}`, TTL);
  return { msg, history: [...history, msg] };
}

async function send(sid, text) {
  text = String(text || "").trim().slice(0, MAX_LEN);
  if (!text) return { error: "empty" };
  const me = await getJSON(`user:${sid}`);
  if (!me) return { error: "no room" };
  const room = await getJSON(`room:${me.room}`);
  if (!room || room.ended) return { error: "ended" };

  const { msg, history } = await pushMsg(room, me.role, text);
  await updateScreen(me.role, msg.text);

  if (room.bot) {
    const reply = await botReply(history);
    const delay = 1500 + Math.min(6000, reply.length * 180) + Math.random() * 1500; // 假装在打字
    const r = await pushMsg(room, "b", reply, { showAt: now() + delay });
    await updateScreen("b", r.msg.text);
  }
  return { ok: true, i: msg.i, text: msg.text };
}

async function leave(sid) {
  const me = await getJSON(`user:${sid}`);
  if (me) {
    const room = await getJSON(`room:${me.room}`);
    if (room) { room.ended = true; await setJSON(`room:${room.id}`, room); }
    await redis("DEL", `user:${sid}`);
  }
  for (const v of VERSIONS) {
    const w = await getJSON(`waiting:${v}`);
    if (w && w.sid === sid) await redis("DEL", `waiting:${v}`);
  }
  return { ok: true };
}

// ---------- 入口 ----------
export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Cache-Control", "no-store");
  if (req.method === "OPTIONS") return res.status(200).end();

  try {
    const q = req.query || {};
    // 给 LED 屏程序：绿屏 = 第一个人（篡改后），白屏 = 第二个人（篡改后）
    if (req.method === "GET" && (q.get_last === "true" || !q.action)) {
      const s = (await getJSON("screen")) || { user_msg: "系统初始化成功", ai_msg: "等待 AI 回复" };
      return res.status(200).json({ user_msg: s.user_msg, ai_msg: s.ai_msg, last_msg: s.user_msg, reply: s.ai_msg });
    }

    let body = req.body || {};
    if (typeof body === "string") { try { body = JSON.parse(body); } catch { body = {}; } }
    const action = q.action || body.action;
    const sid = String(body.sid || q.sid || "").slice(0, 40);
    if (!sid) return res.status(400).json({ error: "missing sid" });

    let out;
    if (action === "join") out = await join(sid, !!body.bot, body.v);
    else if (action === "state") out = await state(sid);
    else if (action === "send") out = await send(sid, body.text);
    else if (action === "leave") out = await leave(sid);
    else return res.status(400).json({ error: "unknown action" });
    return res.status(200).json(out);
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: e.message });
  }
}
