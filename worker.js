// Cloudflare Worker для ОДНІЄЇ ESP32. Без бібліотек і npm install.
// Вставте файл у Workers & Pages -> light-monitor -> Edit code -> Deploy.
// D1 binding: DB. Secrets: DEVICE_SECRET, TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_IDS.
// TELEGRAM_CHAT_IDS — JSON-масив, наприклад [123456789,987654321].
// Cron: * * * * * (щохвилини).
// ESP32: POST /heartbeat, заголовок Authorization: Bearer <DEVICE_SECRET>.
// Тіло запиту не потрібне. Час визначає сервер, а не годинник ESP32.
// До першого heartbeat моніторинг не активний. Перша активація тиха.
// Відключення інтернету і живлення тут НЕ розрізняються.

const OFFLINE_AFTER_SECONDS = 120; // Тривога після 2 хвилин без сигналу.
const HEARTBEAT_SECONDS = 60; // Очікуваний інтервал сигналів ESP32.
const SEND_TIMEOUT_MS = 8000;
const MAX_DELIVERIES_PER_RUN = 8; // Решта отримувачів — у наступному циклі.

function json(body, status = 200) {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

function chatList(env, name) {
  const ids = JSON.parse(env[name] || "[]");
  if (!Array.isArray(ids) || ids.some(id => !/^-?[1-9]\d*$/.test(String(id)))) {
    throw new Error(name + ": потрібен JSON-масив числових chat ID");
  }
  return ids.map(String);
}

function recipients(env) {
  const simple = new Set(chatList(env, "TELEGRAM_SIMPLE_CHAT_IDS"));
  const ids = [...new Set([...chatList(env, "TELEGRAM_CHAT_IDS"), ...simple])];
  if (!ids.length || ids.length > 10) throw new Error("Потрібно від 1 до 10 різних отримувачів");
  return { ids, simple };
}

function validate(env) {
  if (!env.DB) throw new Error("Не додано D1 binding із назвою DB");
  if (!env.DEVICE_SECRET || env.DEVICE_SECRET.length < 32) {
    throw new Error("DEVICE_SECRET має містити щонайменше 32 символи");
  }
  if (!env.TELEGRAM_BOT_TOKEN) throw new Error("Не задано TELEGRAM_BOT_TOKEN");
  recipients(env);
}

// Хеші порівнюємо без дострокового виходу; ключ не передаємо в URL.
async function authorized(request, env) {
  if (!env.DEVICE_SECRET || env.DEVICE_SECRET.length < 32) return false;
  const supplied = request.headers.get("Authorization") || "";
  if (supplied.length > 256) return false;
  const enc = new TextEncoder();
  const hashes = await Promise.all([supplied, `Bearer ${env.DEVICE_SECRET}`]
    .map(value => crypto.subtle.digest("SHA-256", enc.encode(value))));
  const a = new Uint8Array(hashes[0]);
  const b = new Uint8Array(hashes[1]);
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a[i] ^ b[i];
  return difference === 0;
}

// Транзакція не дозволяє двом одночасним heartbeat створити дві події up.
async function heartbeat(env, now) {
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO events(kind, created_at)
      SELECT 'up', ? FROM monitor WHERE id=1 AND status='down'`).bind(now),
    env.DB.prepare(`INSERT INTO power_periods(event_id,kind,started_at)
      SELECT (SELECT MAX(id) FROM events),'up',? FROM monitor WHERE id=1 AND status='down'`).bind(now),
    env.DB.prepare(`INSERT OR IGNORE INTO power_periods(event_id,kind,started_at)
      SELECT 0,'up',? FROM monitor WHERE id=1 AND status='unknown'`).bind(now),
    env.DB.prepare(`UPDATE monitor SET status='up',
      last_seen=MAX(COALESCE(last_seen, 0), ?) WHERE id=1`).bind(now),
  ]);
}

// Два одночасні Cron також не створять повторне повідомлення down.
async function checkOffline(env, now) {
  const cutoff = now - OFFLINE_AFTER_SECONDS;
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO events(kind, created_at)
      SELECT 'down', ? FROM monitor
      WHERE id=1 AND status='up' AND last_seen<=?`).bind(now, cutoff),
    // Початок відключення оцінюємо за першим пропущеним сигналом.
    env.DB.prepare(`INSERT INTO power_periods(event_id,kind,started_at)
      SELECT (SELECT MAX(id) FROM events),'down',last_seen+? FROM monitor
      WHERE id=1 AND status='up' AND last_seen<=?`).bind(HEARTBEAT_SECONDS, cutoff),
    env.DB.prepare(`UPDATE monitor SET status='down'
      WHERE id=1 AND status='up' AND last_seen<=?`).bind(cutoff),
    env.DB.prepare("UPDATE monitor SET last_cron=? WHERE id=1").bind(now),
  ]);
}

// Постійні підписи; випадково змінюється лише GIF.
const POWER_ON_MESSAGES = ["💡 Світло повернулося, Фазенда кайфує!"];
const POWER_OFF_MESSAGES = ["🌚 Світло вимкнули через нашу недостатню русофобію!"];
const ANIMATIONS = {
  "up": [
    "power-on/cat.gif",
    "power-on/catlamp-catdetti.gif",
    "power-on/dog-smile.gif",
    "power-on/happy-birthday.gif",
    "power-on/happy-dance.gif",
    "power-on/happy-guy-dancing.gif",
    "power-on/happy-happy-happy.gif",
    "power-on/pointing-viralhog.gif",
    "power-on/pokemon-pikachu.gif",
    "power-on/the-weeknd-blinding-lights.gif"
  ],
  "down": [
    "power-off/bunny-rabbit.gif",
    "power-off/chappelle-dave.gif",
    "power-off/kermit-darkside.gif",
    "power-off/lights-out-power-outage.gif",
    "power-off/no-power-power-outage (1).gif",
    "power-off/no-power-power-outage.gif",
    "power-off/power-outage-moes-bar.gif",
    "power-off/sad-squidward-squidward.gif",
    "power-off/turn-off-shut-off.gif",
    "power-off/why-cat.gif"
  ]
};

function formatDuration(seconds) {
  const minutes = Math.max(0, Math.floor(seconds / 60));
  const hours = Math.floor(minutes / 60);
  return [hours && `${hours} год`, minutes % 60 && `${minutes % 60} хв`]
    .filter(Boolean).join(" ") || "менше хвилини";
}

const SIMPLE_ON = "💡 Світло є.";
const SIMPLE_OFF = "🌚 Світло зникло.";

async function eventTitle(event, simple) {
  if (simple && event.kind !== "test") return event.kind === "up" ? SIMPLE_ON : SIMPLE_OFF;
  const choices = event.kind === "test"
    ? [...POWER_ON_MESSAGES, ...POWER_OFF_MESSAGES]
    : event.kind === "up" ? POWER_ON_MESSAGES : POWER_OFF_MESSAGES;
  // Псевдовипадковий вибір за унікальною подією: однаковий для всіх чатів
  // та повторних спроб доставки. Схему бази змінювати не потрібно.
  const digest = await crypto.subtle.digest("SHA-256",
    new TextEncoder().encode(`${event.id}:${event.created_at}:${event.kind}`));
  const index = new DataView(digest).getUint32(0) % choices.length;
  const prefix = event.kind === "test" ? "🧪 ТЕСТ\n" : "";
  const title = simple ? (index < POWER_ON_MESSAGES.length ? SIMPLE_ON : SIMPLE_OFF) : choices[index];
  return prefix + title;
}

async function eventText(event, simple) {
  const main = await eventTitle(event, simple);
  if (event.started_at == null) return main; // Тест або ручне повідомлення.
  if (event.previous_start == null) return main + "\n⏱ Початок попереднього періоду невідомий.";
  const duration = formatDuration(event.started_at - event.previous_start);
  const up = event.kind === "up";
  const icon = simple ? "" : up ? "🌚 " : "💡 ";
  return main + "\n" + icon + (up ? "Без світла були " : "Світло було ") + duration + ".";
}

// Одна подія завжди отримує той самий GIF, зокрема при повторній доставці.
export async function buildNotification(event, simple = false) {
  const digest = await crypto.subtle.digest("SHA-256",
    new TextEncoder().encode(`${event.id}:${event.created_at}:${event.kind}`));
  const random = new DataView(digest).getUint32(0);
  const kind = event.kind === "test" ? (random % 2 === 0 ? "up" : "down") : event.kind;
  const resolved = { ...event, kind };
  const text = (event.kind === "test" ? "🧪 ТЕСТ\n" : "") + await eventText(resolved, simple);
  const choices = ANIMATIONS[kind];
  return { text, animationPath: simple ? null : choices[Math.floor(random / 2) % choices.length] };
}

// GIF читаємо з Cloudflare Static Assets і завантажуємо в Telegram з підписом.
// Без ASSETS або при недоступному файлі доставляємо текстове сповіщення.
async function telegramPayload(env, chatId, notification) {
  if (notification.animationPath && env.ASSETS) {
    try {
      const url = new URL(notification.animationPath, "https://assets.local/");
      const asset = await env.ASSETS.fetch(new Request(url));
      if (!asset.ok) throw new Error("GIF unavailable");
      const form = new FormData();
      form.set("chat_id", String(chatId));
      form.set("caption", notification.text);
      form.set("animation", new Blob([await asset.arrayBuffer()], { type: "image/gif" }),
        notification.animationPath.split("/").pop());
      return { method: "sendAnimation", options: { body: form }, timeout: 20000 };
    } catch {
      console.error("GIF asset unavailable; sending text", { chatId });
    }
  }
  return { method: "sendMessage", timeout: SEND_TIMEOUT_MS, options: {
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text: notification.text }),
  } };
}

// Помилка одного чату не перериває доставку іншим. HTTP 429 враховується.
async function sendTelegram(env, chatId, notification) {
  try {
    const payload = await telegramPayload(env, chatId, notification);
    const response = await fetch(
      `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${payload.method}`, {
        method: "POST",
        ...payload.options,
        signal: AbortSignal.timeout(payload.timeout),
      });
    const result = await response.json();
    if (response.ok && result.ok === true) return { ok: true };
    const retry = Number(result.parameters?.retry_after);
    console.error("Telegram delivery failed", { chatId, httpStatus: response.status });
    return { ok: false, delay: Number.isFinite(retry) ? Math.max(60, retry) : 60 };
  } catch {
    // Не виводимо URL запиту: він містить секретний токен Telegram.
    console.error("Telegram network failure", { chatId });
    return { ok: false, delay: 60 };
  }
}

async function flushOutbox(env) {
  const { ids, simple } = recipients(env);
  const { results: events } = await env.DB.prepare(
    "SELECT id FROM events WHERE queued=0 ORDER BY id LIMIT 3"
  ).all();
  for (const event of events) {
    // Унікальний ключ (event_id,chat_id) захищає від конкурентного додавання.
    const statements = ids.map(id => env.DB.prepare(
      "INSERT OR IGNORE INTO deliveries(event_id,chat_id) VALUES (?,?)"
    ).bind(event.id, id));
    statements.push(env.DB.prepare("UPDATE events SET queued=1 WHERE id=?").bind(event.id));
    await env.DB.batch(statements);
  }

  const now = Math.floor(Date.now() / 1000);
  const { results: pending } = await env.DB.prepare(`
    SELECT d.event_id, d.chat_id, e.kind, e.created_at, p.started_at,
      (SELECT prev.started_at FROM power_periods prev WHERE prev.event_id < p.event_id
       ORDER BY prev.event_id DESC LIMIT 1) AS previous_start
    FROM deliveries d JOIN events e ON e.id=d.event_id
    LEFT JOIN power_periods p ON p.event_id=e.id
    WHERE d.delivered_at IS NULL AND d.retry_at<=? AND d.lease_until<=?
      AND NOT EXISTS (
        SELECT 1 FROM deliveries older
        WHERE older.chat_id=d.chat_id AND older.delivered_at IS NULL
          AND older.event_id<d.event_id
      )
    ORDER BY d.event_id LIMIT ?
  `).bind(now, now, MAX_DELIVERIES_PER_RUN).all();

  // Цикл охоплює всіх вибраних отримувачів; надсилаємо паралельно, щоб
  // укластися у фоновий час HTTP Worker навіть при недоступності Telegram.
  const jobs = [];
  for (const row of pending) {
    jobs.push((async () => {
      const lease = crypto.randomUUID();
      const claim = await env.DB.prepare(`UPDATE deliveries
        SET lease_until=?, lease_token=?, attempts=attempts+1
        WHERE event_id=? AND chat_id=? AND delivered_at IS NULL
          AND lease_until<=? AND retry_at<=?
        RETURNING event_id
      `).bind(now + 90, lease, row.event_id, row.chat_id, now, now).first();
      if (!claim) return; // Цю доставку вже обробляє інший виклик Worker.
      const result = await sendTelegram(env, row.chat_id,
        await buildNotification({ ...row, id: row.event_id }, simple.has(String(row.chat_id))));
      const finished = Math.floor(Date.now() / 1000);
      if (result.ok) {
        await env.DB.prepare(`UPDATE deliveries
          SET delivered_at=?, lease_until=0, lease_token=NULL
          WHERE event_id=? AND chat_id=? AND lease_token=?
        `).bind(finished, row.event_id, row.chat_id, lease).run();
      } else {
        await env.DB.prepare(`UPDATE deliveries
          SET retry_at=?, lease_until=0, lease_token=NULL
          WHERE event_id=? AND chat_id=? AND lease_token=?
        `).bind(finished + result.delay, row.event_id, row.chat_id, lease).run();
      }
    })());
  }
  const results = await Promise.allSettled(jobs);
  const failed = results.find(result => result.status === "rejected");
  if (failed) throw failed.reason;
}

// Технічні помилки залишаються тільки в логах Cloudflare, без Telegram.
async function reportFailure(env, error) {
  let description = String(error?.message || error);
  for (const secret of [env.DEVICE_SECRET, env.TELEGRAM_BOT_TOKEN]) {
    if (secret) description = description.split(secret).join("[SECRET]");
  }
  description = description.slice(0, 1000);
  console.error("Monitor failure:", description);

}

// Підпис Telegram підтверджує джерело запиту, а тип чату визначає доступ.
async function telegramStatus(request, env) {
  if (request.method !== "POST") return new Response(null, { status: 405 });
  const secret = request.headers.get("X-Telegram-Bot-Api-Secret-Token") || "";
  const config = /^v2_([1-9]\d{0,15})_([a-z0-9_]{1,32})_([a-f0-9]{64})$/.exec(secret);
  // Старий webhook обслуговує тільки власника під час оновлення.
  if (!config && !/^[a-f0-9]{64}$/.test(secret)) return new Response(null, { status: 403 });
  const { message } = await request.json();
  const command = /^\/(status|random)(?:@([a-z0-9_]+))?$/i.exec(message?.text?.trim() || "");
  if (!command || !Number.isSafeInteger(message.chat?.id)) return new Response(null);

  const privateOwner = message.chat.type === "private" && message.from?.id === message.chat.id &&
    message.chat.id > 0 && (!config || String(message.chat.id) === config[1]);
  const group = message.chat.type === "group" || message.chat.type === "supergroup";
  if (!privateOwner && !(config && group)) return new Response(null);
  if (command[2] && command[2].toLowerCase() !== config?.[2]) return new Response(null);

  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(env.TELEGRAM_BOT_TOKEN),
    { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  const signature = config ? config[3] : secret;
  const bytes = Uint8Array.from(signature.match(/../g), pair => parseInt(pair, 16));
  const signed = config ? "light-monitor/status/v2:" + config[1] + ":" + config[2]
    : "light-monitor/status/v1:" + message.chat.id;
  if (!await crypto.subtle.verify("HMAC", key, bytes, enc.encode(signed))) return new Response(null);

  if (command[1].toLowerCase() === "random") {
    if (!privateOwner) return new Response(null);
    // Вибір прив'язаний до команди: повтор webhook зберігає GIF та категорію.
    const seed = { id: `${message.chat.id}:${message.message_id ?? crypto.randomUUID()}`,
      created_at: message.date ?? 0, kind: "test" };
    const sample = await buildNotification(seed);
    const kind = sample.animationPath.startsWith("power-on/") ? "up" : "down";
    // Тривалість беремо з останнього реального завершеного періоду цієї категорії.
    // Запит лише читає історію, подій і доставок не створює.
    const period = await env.DB.prepare(`
      SELECT p.started_at,
        (SELECT prev.started_at FROM power_periods prev WHERE prev.event_id < p.event_id
         ORDER BY prev.event_id DESC LIMIT 1) AS previous_start
      FROM power_periods p WHERE p.kind=? AND p.event_id>0
      ORDER BY p.event_id DESC LIMIT 1
    `).bind(kind).first();
    const notification = await buildNotification({ ...seed, ...period, kind });
    return telegramReply(env, message, notification);
  }

  const state = await env.DB.prepare(`
    SELECT m.last_seen, p.kind, p.started_at
    FROM monitor m LEFT JOIN power_periods p
      ON p.event_id=(SELECT MAX(event_id) FROM power_periods)
    WHERE m.id=1
  `).first();
  if (!state) throw new Error("База монітора не ініціалізована");
  let text = "Плата ще не надсилала сигналу.";
  let animationPath = null;
  if (state.last_seen != null) {
    const now = Math.floor(Date.now() / 1000);
    const online = now - state.last_seen < OFFLINE_AFTER_SECONDS;
    const when = new Intl.DateTimeFormat("uk-UA", {
      timeZone: "Europe/Kyiv", dateStyle: "short", timeStyle: "medium",
    }).format(new Date(state.last_seen * 1000));
    if (online) {
      text = state.kind === "up"
        ? "💡 Світло є вже " + formatDuration(now - state.started_at) + "."
        : "💡 Світло є. Початок цього періоду невідомий.";
    } else {
      // До запису Cron використовуємо ту саму оцінку першого пропущеного сигналу.
      const since = state.kind === "down" ? state.started_at : state.last_seen + HEARTBEAT_SECONDS;
      text = "🌚 Орієнтовно без світла вже " + formatDuration(now - since) + "."
        + "\nПлата не на зв’язку. Можлива також втрата інтернету.";
    }
    if (!chatList(env, "TELEGRAM_SIMPLE_CHAT_IDS").includes(String(message.chat.id))) {
      const kind = online ? "up" : "down";
      const start = state.kind === kind ? state.started_at : state.last_seen + HEARTBEAT_SECONDS;
      const notification = await buildNotification({
        id: `${message.chat.id}:${message.message_id ?? "status"}`,
        created_at: message.date ?? start, kind,
      });
      animationPath = notification.animationPath;
      text = notification.text + "\n" + text;
    }
    text += "\nОстанній сигнал: " + when + " (Київ).";
  }
  return telegramReply(env, message, { text, animationPath });
}

async function telegramReply(env, message, { text, animationPath }) {
  const reply = { method: "sendMessage", chat_id: message.chat.id, text };
  if (["group", "supergroup"].includes(message.chat.type) && message.is_topic_message && message.message_thread_id) {
    reply.message_thread_id = message.message_thread_id;
  }
  // Telegram виконає метод із відповіді webhook. Окремого запиту sendAnimation
  // тут немає: адресат і тема беруться лише з перевіреної вхідної команди.
  if (animationPath && env.ASSETS) {
    const payload = await telegramPayload(env, message.chat.id, { text, animationPath });
    if (payload.method === "sendAnimation") {
      const form = payload.options.body;
      form.set("method", "sendAnimation");
      if (reply.message_thread_id) form.set("message_thread_id", String(reply.message_thread_id));
      return new Response(form);
    }
  }
  return Response.json(reply);
}

export default {
  async fetch(request, env, ctx) {
    try {
      const path = new URL(request.url).pathname;
      if (path === "/telegram") return await telegramStatus(request, env);
      if (path === "/" && request.method === "GET") {
        // Це перевірка роботи HTTP, а не підтвердження налаштованого Cron.
        return json({ service: "light-monitor", ok: true });
      }
      if (!["/heartbeat", "/status", "/test"].includes(path)) {
        return json({ error: "Not found" }, 404);
      }
      const expectedMethod = path === "/status" ? "GET" : "POST";
      if (request.method !== expectedMethod) return json({ error: "Method not allowed" }, 405);
      if (!await authorized(request, env)) return json({ error: "Unauthorized" }, 401);
      validate(env);
      const now = Math.floor(Date.now() / 1000);
      if (path === "/status") {
        const state = await env.DB.prepare("SELECT status,last_seen,last_cron FROM monitor WHERE id=1").first();
        if (!state) throw new Error("База не ініціалізована: виконайте schema.sql");
        const queue = await env.DB.prepare(
          "SELECT COUNT(*) AS pending FROM deliveries WHERE delivered_at IS NULL"
        ).first();
        const unqueued = await env.DB.prepare(
          "SELECT COUNT(*) AS unqueued_events FROM events WHERE queued=0"
        ).first();
        return json({ ...state, ...queue, ...unqueued, server_time: now,
          offline_after_seconds: OFFLINE_AFTER_SECONDS });
      }
      if (path === "/heartbeat") {
        await heartbeat(env, now);
      } else {
        await env.DB.prepare("INSERT INTO events(kind,created_at) VALUES ('test',?)").bind(now).run();
      }
      // Стан уже на диску; фонову доставку за потреби продовжить наступний Cron.
      ctx.waitUntil(flushOutbox(env).catch(error => reportFailure(env, error)));
      return json({ ok: true, action: path.slice(1), server_time: now });
    } catch (error) {
      ctx.waitUntil(reportFailure(env, error));
      return json({ error: "Server error; check Worker logs" }, 500);
    }
  },

  async scheduled(controller, env, ctx) {
    try {
      validate(env);
      // Реальний час виконання: запланований запуск міг затриматися.
      await checkOffline(env, Math.floor(Date.now() / 1000));
      await flushOutbox(env);
    } catch (error) {
      await reportFailure(env, error);
      throw new Error("Monitor cron failed; check Worker logs");
    }
  },
};
