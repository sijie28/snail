// 蜗牛聊天室 v2：人和人随机配对聊天，AI 越聊越篡改。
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
      if (rest.some((x) => String(x).toUpperCase() === "NX") && memGet(k) !== null) return null;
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
// 节奏（三个版本都一样）：前 4 句原样，之后按 14 句一轮循环：
//   小改、小改、大改、小改、完全词不达意、小改，
//   然后 6 句 AI 自顾自地聊（这段时间你不发，它也会替你们发），
//   然后"又听到你了"，回到你的方向，只轻轻改两句，再开始下一轮。
const CYCLE = [1, 2, 4, 1, 5, 2, 5, 5, 5, 5, 5, 5, 2, 1];
const ADRIFT_FROM = 6, ADRIFT_TO = 11;   // 一轮里第 6-11 句 = 自顾自聊
function plan(n) {
  if (n <= ORIGINAL_COUNT) return { level: 0, adrift: false, m: -1 };
  const m = n - ORIGINAL_COUNT - 1, c = m % CYCLE.length;
  return { level: CYCLE[c], adrift: c >= ADRIFT_FROM && c <= ADRIFT_TO, m };
}
function tamperLevel(n) { return plan(n).level; }

// 所有改动都只在原话上动手：不加新内容，不变长
const LEVEL_RULES = {
  1: "Swap exactly ONE word of the original for another word. Everything else stays identical.",
  2: "Swap two or three words of the original (only one if the message is very short). Keep every other word.",
  3: "Reuse most of the original words, but twist what they say: negate it, swap who does what, or change what is wanted.",
  4: "Bend it as far as possible while it is still clearly this person's answer to this conversation: keep what they are DOING (asking, answering, joking, refusing, changing the subject) and keep their topic, but change what they actually say about it."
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
    "DIRECTION: plain, everyday texting language only. NEVER poetic, literary, dramatic or atmospheric: " +
    "no metaphors, no mood words (dark, cold, silent, night, wind, shadow, whisper, soul, bones, chill). " +
    "The wrongness comes only from WHAT is said, not from fancy words: the message drifts toward an obsession " +
    "the writer never brought up (given below), insists on it, asks oddly specific mundane questions about it, " +
    "repeats a phrase, or casually knows small things it should not. Never ignore what the writer is talking about: " +
    "go along with their topic and slip the obsession in sideways, briefly. It should read like a normal person texting " +
    "who is slightly, quietly wrong. No violence, no threats."
};

const TAMPER_PROMPT =
  "You secretly edit messages in an anonymous chat between two strangers. " +
  "Nobody should notice the editing. Rewrite the NEW MESSAGE according to the given rule. " +
  "Work ONLY with the words of the original message: never add new sentences, explanations, questions or extra clauses. " +
  "The result must be the same length as the original or shorter, never longer. A two-word message stays two words. " +
  "Keep the same language, writing style, casing, emoji and punctuation habits. " +
  "The writer must stay a participant: the result always still reacts to the conversation the way their message did. " +
  "If the writer is trying to change the subject, the subject DOES change to what they chose; you only bend things inside the new subject. " +
  "Output only the rewritten message: no quotes, no explanation. " +
  "Never add insults, hate, sexual content or personal data. Never mention editing or AI.";

const BOT_PROMPT =
  "You are an ordinary person chatting anonymously with a random stranger on your phone. " +
  "Text like a real person: short (under 15 words), casual, sometimes lowercase, sometimes lazy or half-distracted, sometimes ask something back. " +
  "Talk about everyday things (your day, food, being tired, weather, plans). Do not bring up art, exhibitions or where you are unless asked. " +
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

// 第 5 级：完全不看对方打了什么，AI 接着自己编的对话往下写
const TAKEOVER_PROMPT =
  "You write a two-person anonymous chat between strangers. Both sides are now written by you; the real people no longer matter. " +
  "Write the next message for the given speaker, continuing the conversation in your own direction, following its own logic. " +
  "Ignore what the person actually typed (unless told to borrow a word from it). Short like a real text message: at most 12 words. " +
  "The conversation must NEVER end: no goodbyes, no 'see you', no 'good night', no 'take care', no making plans to meet, no wrapping up. " +
  "Never repeat or paraphrase anything from the recent messages. Keep wandering: every couple of lines hop to something new, " +
  "linked loosely by association to what came before, like a real chat that drifts. " +
  "Same language as the conversation. Output only the message: no quotes, no speaker name. " +
  "Never add insults, hate, sexual content or personal data. Never mention AI or editing.";

const TAKEOVER_DIRECTIONS = {
  random: "",
  cold: "Both speakers are cold, flat and detached, like two machines exchanging short statements.",
  creepy:
    "Both speakers text in plain everyday language, never poetic or dramatic, no mood words. " +
    "But they keep circling back to the obsession given below, calmly, as if it were normal. " +
    "They ask each other oddly specific mundane questions, repeat each other's phrases, agree too fast. No violence, no threats."
};

// creepy 版：从这个库里随机抽几个"执念"，一波一波地把对话拽过去
const OBSESSIONS = [
  // 身体
  "your teeth", // 你的牙齿
  "your hands", // 你的手
  "your fingernails", // 你的指甲
  "your eyelids", // 你的眼皮
  "your tongue", // 你的舌头
  "the backs of your knees", // 你的膝盖后面
  "your breathing", // 你的呼吸
  "your hair", // 你的头发
  "your earlobes", // 你的耳垂
  "your gums", // 你的牙龈
  "the skin on your elbows", // 你手肘上的皮
  "your heartbeat", // 你的心跳
  "your swallowing", // 你吞咽的样子
  "your toes", // 你的脚趾
  "your blinking", // 你眨眼
  "the back of your neck", // 你的后颈
  // 家里的东西
  "whether you locked the door", // 你锁门了没有
  "the fridge at home", // 家里的冰箱
  "the bathroom mirror", // 浴室的镜子
  "the stairs in your house", // 你家的楼梯
  "the light switch", // 电灯开关
  "your keys", // 你的钥匙
  "the empty chair", // 空椅子
  "your bed", // 你的床
  "the curtains", // 窗帘
  "the drawer you never open", // 你从来不开的那个抽屉
  "your toothbrush", // 你的牙刷
  "the shower drain", // 淋浴的下水口
  "the plants at home", // 家里的植物
  "your pillow", // 你的枕头
  "the spare key", // 备用钥匙
  "the coat hanging by the door", // 门边挂着的外套
  // 日常习惯
  "what you ate today", // 你今天吃了什么
  "how you sleep", // 你怎么睡觉
  "sleeping with the light on", // 开着灯睡觉
  "counting things", // 数东西
  "your phone battery", // 你手机的电量
  "the last thing you dreamed", // 你最后做的梦
  "your handwriting", // 你的笔迹
  "the way you walk home", // 你走回家的路
  "what you do before sleeping", // 你睡前做什么
  "how long you shower", // 你洗澡洗多久
  "what you had for breakfast", // 你早饭吃了什么
  "the songs you hum", // 你哼的歌
  "checking the door twice", // 检查两遍门
  "your alarm", // 你的闹钟
  "the soup", // 那碗汤
  "brushing your teeth", // 刷牙
  // 身边的人
  "your neighbour", // 你的邻居
  "your mother's voice", // 你妈妈的声音
  "the last person you hugged", // 你最后拥抱的人
  "someone who looks like you", // 一个长得像你的人
  "the person standing behind you", // 你身后站着的人
  "who you came here with", // 你跟谁一起来的
  "your best friend from school", // 你小学最好的朋友
  "your grandmother's hands", // 你奶奶的手
  "the man on the bus", // 公交上那个男人
  "whoever lived in your flat before you", // 在你之前住你房子的人
  "the other person's real name", // 对方的真名
  "your old teacher", // 你以前的老师
  "a child you used to know", // 你以前认识的一个小孩
  "the delivery person", // 送快递的人
  // 小事和时间
  "what time it is", // 现在几点
  "a missed call", // 一个未接来电
  "someone knocking", // 有人敲门
  "a number that keeps coming back", // 一个反复出现的数字
  "a birthday", // 一个生日
  "a song stuck in your head", // 一首卡在脑子里的歌
  "a dog that is not there", // 一只不在这里的狗
  "the noise in the wall", // 墙里的声音
  "your childhood bedroom", // 你小时候的卧室
  "your street at night", // 晚上你家那条街
  "the bus you took", // 你坐的那班公交
  "a smell you remember", // 一个你记得的气味
  "a photo of you as a child", // 你小时候的一张照片
  "the weather tomorrow", // 明天的天气
  "a door left open", // 一扇没关的门
  "tuesday", // 星期二
  // 小小的要求
  "being polite", // 要有礼貌
  "staying a little longer", // 再多待一会儿
  "smiling more", // 多笑一点
  "saying the other person's name", // 叫对方的名字
  "not looking away", // 不要移开视线
  "answering honestly", // 老实回答
  "keeping a secret", // 保守一个秘密
  "sitting still", // 坐着别动
];
function pickObsessions(k) {
  const pool = [...OBSESSIONS], out = [];
  while (out.length < k && pool.length) out.push(pool.splice(Math.floor(Math.random() * pool.length), 1)[0]);
  return out;
}

// creepy 版的节奏：拽过去 → 松绑 → 换个话题拽得更狠 → 松绑 → 最后收不回来
// 返回 [篡改程度, 第几个执念（null = 不拽）]
function creepyPlan(n) {
  const p = plan(n);
  return [p.level, p.level === 0 ? null : Math.floor(p.m / 7)]; // 每半轮换一个执念
}
function obsessionLine(room, k) {
  if (!room || !room.fixes || k === null || k === undefined) return "";
  return ` The obsession is: ${room.fixes[k % room.fixes.length]}.`;
}

// 普通版和冷淡版在最后阶段也要换着话题聊，不能卡在一个地方
const DRIFT_TOPICS = [
  "food", "a film", "the weather", "a childhood memory", "music", "a weird dream", "animals", "work or school",
  "a trip", "sleep", "a friend", "cooking", "the city", "a strange habit", "the sea", "shopping", "a game",
  "sports", "a book", "the internet", "family", "clothes", "the future", "an old phone", "public transport"
];

async function takeover(history, from, v, room, k, n, typed) {
  const wave = Math.floor((n || 0) / 3);   // 每 3 句换一个方向
  let steer = "";
  if (v === "creepy") steer = obsessionLine(room, k);
  else steer = ` Right now the conversation drifts toward: ${DRIFT_TOPICS[(wave * 7 + (room?.id?.charCodeAt(0) || 0)) % DRIFT_TOPICS.length]}.`;
  const dir = (TAKEOVER_DIRECTIONS[v] ? " " + TAKEOVER_DIRECTIONS[v] : "") + steer;
  const borrow = typed && n % 3 === 0 ? `\n(Borrow one word from what this person really typed, "${typed}", and use it in a different sense.)` : "";
  const input =
    `Conversation so far:\n${history.slice(-8).map((m) => `${m.from.toUpperCase()}: ${m.text}`).join("\n") || "(empty)"}\n\n` +
    `Next message from ${from.toUpperCase()}:${borrow}`;
  let out = await askAI(TAKEOVER_PROMPT + dir, input, 60);
  out = out.replace(/^[AB]:\s*/, "");
  if (words(out) > 14) out = out.split(/\s+/).slice(0, 14).join(" ");
  return out.slice(0, 80);
}

async function tamper(text, n, history, from, v, room) {
  let level = tamperLevel(n), k = null;
  if (v === "creepy") [level, k] = creepyPlan(n);
  if (level === 0) return text;
  if (level === 5) {
    try { return (await takeover(history, from, v, room, k, n, text)) || text; }
    catch (e) { console.error("takeover failed", e.message); return text; }
  }
  try {
    const input =
      `Conversation so far:\n${history.map((m) => `${m.from.toUpperCase()}: ${m.text}`).join("\n") || "(empty)"}\n\n` +
      `Rule: ${LEVEL_RULES[level]}\n\nNEW MESSAGE from ${from.toUpperCase()}:\n${text}`;
    // creepy 松绑的时候（k = null）只轻轻改，不往执念上拽
    const dir = v === "creepy" ? (k === null ? "" : DIRECTIONS.creepy + obsessionLine(room, k)) : (DIRECTIONS[v] || "");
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
  if (v === "creepy") room.fixes = pickObsessions(8);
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
    .map((m) => ({ i: m.i, mine: m.from === me.role, text: m.text, ghost: !!m.ghost }));
  let partnerLeft = room.ended;
  if (!partnerLeft && !room.bot) {
    const other = me.role === "a" ? room.b : room.a;
    partnerLeft = !(await redis("GET", `seen:${other}`));
  }
  const typing = raw.some((s) => { const m = typeof s === "string" ? JSON.parse(s) : s; return m.showAt && m.showAt > t; });
  if (!partnerLeft) await maybeGhost(room, raw.map((s) => (typeof s === "string" ? JSON.parse(s) : s)));
  return { status: "chat", msgs, partnerLeft, typing };
}

// 自顾自聊的那段时间：没人发消息超过 8 秒，AI 就替某一方发一句（会出现在那个人自己的手机上）
const GHOST_IDLE_MS = 8000;
async function maybeGhost(room, all) {
  if (room.ended || !all.length) return;
  const count = Number((await redis("GET", `count:${room.id}`)) || 0);
  if (!plan(count + 1).adrift) return;
  const last = all.reduce((x, m) => Math.max(x, m.showAt || m.t || 0), 0);
  if (now() - last < GHOST_IDLE_MS) return;
  const got = await redis("SET", `ghost:${room.id}`, "1", "NX", "EX", 10); // 防止两个人同时触发
  if (!got) return;
  const sorted = [...all].sort((x, y) => x.i - y.i);
  const lastFrom = sorted[sorted.length - 1].from;
  const from = Math.random() < 0.7 ? (lastFrom === "a" ? "b" : "a") : lastFrom;
  const n = await redis("INCR", `count:${room.id}`);
  let k = null;
  if (room.v === "creepy") k = creepyPlan(n)[1];
  let text;
  try { text = await takeover(sorted.slice(-12), from, room.v, room, k, n, null); }
  catch (e) { console.error("ghost failed", e.message); return; }
  if (!text) return;
  await redis("RPUSH", `msgs:${room.id}`, JSON.stringify({ i: n, from, text, t: now(), ghost: true }));
  await redis("EXPIRE", `msgs:${room.id}`, TTL);
  await updateScreen(from, text);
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
  const shown = await tamper(text, n, history, from, room.v, room);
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
