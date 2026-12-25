import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import worker, { buildNotification } from '../worker.js';

class D1 {
  constructor() { this.db = new DatabaseSync(':memory:'); this.db.exec(readFileSync('schema.sql','utf8')); }
  prepare(sql) {
    const db = this.db;
    const wrap = args => ({
      bind: (...values) => wrap(values),
      first: async () => db.prepare(sql).get(...args) ?? null,
      all: async () => ({results: db.prepare(sql).all(...args)}),
      run: async () => db.prepare(sql).run(...args),
      execute: () => db.prepare(sql).all(...args),
    });
    return wrap([]);
  }
  async batch(statements) {
    this.db.exec('BEGIN');
    try { const result=statements.map(s=>s.execute()); this.db.exec('COMMIT'); return result; }
    catch(e) { this.db.exec('ROLLBACK'); throw e; }
  }
}
const key='a'.repeat(48);
let now=2000000000;
Date.now=()=>now*1000;
let messages=[];
let rejectChat=null;
globalThis.fetch=async (_url,options)=>{
  const body = options.body instanceof FormData
    ? Object.fromEntries(options.body.entries()) : JSON.parse(options.body);
  body.apiMethod = _url.split('/').pop();
  messages.push(body);
  if(body.chat_id===rejectChat) return Response.json({ok:false,parameters:{retry_after:120}}, {status:429});
  return Response.json({ok:true});
};
function environment(){ messages=[]; rejectChat=null; now=2000000000; return {DB:new D1(),DEVICE_SECRET:key,TELEGRAM_BOT_TOKEN:'test-token',TELEGRAM_CHAT_IDS:'[111,222]'}; }
async function request(env,path,auth=key,method=path==='/status'?'GET':'POST'){
  const jobs=[];
  const response=await worker.fetch(new Request('https://example.test'+path,{method,headers:{Authorization:'Bearer '+auth}}),env,{waitUntil:p=>jobs.push(p)});
  await Promise.all(jobs);
  return response;
}
const cron=env=>worker.scheduled({},env,{});
const state=env=>env.DB.db.prepare('SELECT * FROM monitor').get();

test('initial Cron is silent; first heartbeat arms monitor',async()=>{
  const env=environment(); await cron(env); assert.equal(messages.length,0);
  await request(env,'/heartbeat'); assert.equal(state(env).status,'up'); assert.equal(messages.length,0);
});
test('threshold, repeated Cron and restoration send only transitions to all recipients',async()=>{
  const env=environment(); await request(env,'/heartbeat');
  now+=119; await cron(env); assert.equal(messages.length,0);
  now++; await cron(env); assert.equal(messages.length,2); assert.equal(state(env).status,'down');
  now+=60; await cron(env); assert.equal(messages.length,2);
  await request(env,'/heartbeat'); assert.equal(messages.length,4); assert.equal(state(env).status,'up');
  await request(env,'/heartbeat'); assert.equal(messages.length,4);
});
test('unauthorized heartbeat cannot change state',async()=>{
  const env=environment(); assert.equal((await request(env,'/heartbeat','wrong')).status,401);
  assert.equal(state(env).status,'unknown');
});
test('failed recipient retries without duplicating successful recipient',async()=>{
  const env=environment(); rejectChat='111'; await request(env,'/test');
  assert.equal(messages.length,2); now+=60; await cron(env); assert.equal(messages.length,2);
  rejectChat=null; now+=60; await cron(env); assert.equal(messages.length,3); assert.equal(messages[2].chat_id,'111');
});
test('concurrent restoration generates only one event and one delivery per chat',async()=>{
  const env=environment(); await request(env,'/heartbeat'); now+=120; await cron(env);
  await Promise.all([request(env,'/heartbeat'),request(env,'/heartbeat')]);
  assert.equal(messages.length,4);
  assert.equal(env.DB.db.prepare("SELECT count(*) AS n FROM events WHERE kind='up'").get().n,1);
});
test('pending outage is delivered before restoration to same chat',async()=>{
  const env=environment(); await request(env,'/heartbeat'); rejectChat='111'; now+=120; await cron(env);
  await request(env,'/heartbeat'); // 222 receives restoration, 111 must still wait.
  const firstCount=messages.filter(x=>x.chat_id==='111').length;
  assert.equal(firstCount,1); rejectChat=null; now+=120; await cron(env); await cron(env);
  const received=messages.filter(x=>x.chat_id==='111');
  assert.match(received[1].text,/^(🌚|🕯️|🔌)/);
  assert.match(received[2].text,/^(💡|⚡|🔋)/);
  assert.doesNotMatch(received[1].text + received[2].text,/Час події|Подія №|без сигналу|UTC/);
});
test('status exposes Cron timestamp only with authentication',async()=>{
  const env=environment(); await cron(env);
  assert.equal((await request(env,'/status','wrong')).status,401);
  const result=await (await request(env,'/status')).json(); assert.equal(result.last_cron,now);
});

test('D1 failures are logged without sending technical messages to Telegram',async()=>{
  const env=environment();
  env.DB.prepare=()=>{throw new Error('D1_ERROR: Network connection lost.');};
  env.DB.batch=async()=>{throw new Error('D1_ERROR: Network connection lost.');};
  assert.equal((await request(env,'/status')).status,500);
  await assert.rejects(cron(env),/Monitor cron failed/);
  assert.equal(messages.length,0);
});

test('second line measures physical signal intervals, independent of manual messages, late cron and retries',async()=>{
  const env=environment(); await request(env,'/heartbeat');
  now+=339*60; await request(env,'/heartbeat');
  now+=10; await env.DB.prepare("INSERT INTO events(kind,created_at) VALUES ('up',?)").bind(now).run();
  await request(env,'/test');
  assert.ok(messages.slice(0,2).every(x=>!x.text.includes('\n')));
  await cron(env); // Завершити доставку тесту до імітації збою одного чату.
  now+=170; rejectChat='111'; await cron(env); await cron(env);
  const down=messages.find(x=>x.text.endsWith('💡 Світло було 5 год 40 хв.'));
  assert.ok(down); assert.equal(down.text.split('\n').length,2);
  now+=133*60; rejectChat=null; await request(env,'/heartbeat'); await cron(env);
  assert.ok(messages.filter(x=>x.text===down.text).length>=2);
  assert.equal(messages.filter(x=>x.text.endsWith('🌚 Без світла були 2 год 15 хв.')).length,2);
});

test('private status verifies the owner, ignores other chats and reflects signal age', async () => {
  const env = environment();
  const { createHmac } = await import('node:crypto');
  const signature = createHmac('sha256', env.TELEGRAM_BOT_TOKEN)
    .update('light-monitor/status/v1:123').digest('hex');
  function ask(id, type='private', header=signature) {
    return worker.fetch(new Request('https://example.test/telegram', {
      method: 'POST', headers: {'X-Telegram-Bot-Api-Secret-Token':header},
      body: JSON.stringify({message:{text:'/status',chat:{id,type},from:{id}}}),
    }), env, {waitUntil(){}});
  }
  assert.equal((await ask(123,'private','')).status,403);
  assert.equal(await (await ask(123,'private','0'.repeat(64))).text(),'');
  assert.equal(await (await ask(124)).text(),'');
  assert.equal(await (await ask(-123,'group')).text(),'');
  assert.match((await (await ask(123)).json()).text,/ще не надсилала/);
  await request(env,'/heartbeat');
  const reply = await (await ask(123)).json();
  assert.equal(reply.chat_id,123); assert.equal(reply.method,'sendMessage');
  assert.match(reply.text,/Світло є.*\nОстанній сигнал:/s);
  now+=65*60;
  await request(env,'/heartbeat');
  assert.match((await (await ask(123)).json()).text,/Світло є вже 1 год 5 хв/);
  now+=120;
  const beforeCron = (await (await ask(123)).json()).text;
  assert.match(beforeCron,/без світла вже 1 хв/);
  assert.equal(messages.length,0);
  await cron(env);
  assert.equal((await (await ask(123)).json()).text,beforeCron);
  now+=60;
  assert.match((await (await ask(123)).json()).text,/без світла вже 2 хв/);
  await request(env,'/heartbeat');
  assert.match((await (await ask(123)).json()).text,/Світло є вже менше хвилини/);
});

test('status replies in the requesting group or topic for any member; only owner in private', async()=>{
  const env=environment();
  const {createHmac}=await import('node:crypto');
  const mac=createHmac('sha256',env.TELEGRAM_BOT_TOKEN).update('light-monitor/status/v2:123:my_bot').digest('hex');
  const secret='v2_123_my_bot_'+mac;
  async function ask(id,type,sender,text,extra={},header=secret) {
    const response=await worker.fetch(new Request('https://example.test/telegram',{
      method:'POST',headers:{'X-Telegram-Bot-Api-Secret-Token':header},
      body:JSON.stringify({message:{chat:{id,type},from:{id:sender},text,...extra}})
    }),env,{waitUntil(){}});
    return response.text();
  }
  env.TELEGRAM_SIMPLE_CHAT_IDS='[-81]';
  await request(env,'/heartbeat');
  const short=JSON.parse(await ask(-81,'group',456,'/status')).text;
  const normal=JSON.parse(await ask(-92,'supergroup',456,'/status')).text;
  assert.match(short,/^💡 Світло є вже/);
  assert.ok(normal.endsWith('\n'+short));
  assert.equal(JSON.parse(await ask(123,'private',123,'/status')).text,normal);
  for (const [id,type,cmd,extra] of [[-81,'group','/status',{}],
      [-92,'supergroup','/status@My_Bot',{is_topic_message:true,message_thread_id:37}]]) {
    const reply=JSON.parse(await ask(id,type,456,cmd,extra));
    assert.equal(reply.chat_id,id); assert.equal(reply.method,'sendMessage');
    assert.equal(reply.message_thread_id,extra.message_thread_id);
  }
  assert.equal(await ask(-81,'group',456,'/status@AnotherBot'),'');
  assert.equal(await ask(-81,'group',456,'/status',{},secret.replace(mac,'0'.repeat(64))),'');
  assert.equal(await ask(456,'private',456,'/status'),'');
  assert.equal(JSON.parse(await ask(123,'private',123,'/status')).chat_id,123);
  assert.equal(messages.length,0);
});

test('two-line simple transitions, standard jokes and no duplicates across lists', async()=>{
  const env=environment();
  env.TELEGRAM_CHAT_IDS='[-11,-22]';
  env.TELEGRAM_SIMPLE_CHAT_IDS='["-22",-33]';
  await request(env,'/heartbeat');
  now+=191*60; await request(env,'/heartbeat');
  now+=120; await cron(env);
  now+=45*60; await request(env,'/heartbeat');
  const texts=id=>messages.filter(x=>x.chat_id===id).map(x=>x.text);
  const preview=['🌚 Світло зникло.\nСвітло було 3 год 12 хв.',
                 '💡 Світло є.\nБез світла були 46 хв.'];
  for(const id of ['-22','-33']) assert.deepEqual(texts(id),preview);
  const standard=texts('-11');
  assert.equal(standard.length,2);
  assert.match(standard[0],/^🌚 .+\n💡 Світло було 3 год 12 хв\.$/);
  assert.match(standard[1],/^💡 .+\n🌚 Без світла були 46 хв\.$/);
  for(let i=0;i<2;i++) assert.notEqual(standard[i].split('\n')[0],preview[i].split('\n')[0]);
  assert.equal(messages.length,6);
});


test('GIF delivery uses real assets and captions; simple groups receive text; retry retains GIF', async () => {
  const env = environment();
  env.TELEGRAM_CHAT_IDS = '[111]';
  env.TELEGRAM_SIMPLE_CHAT_IDS = '[222]';
  env.ASSETS = { async fetch(request) {
    const path = decodeURIComponent(new URL(request.url).pathname);
    return new Response(readFileSync('media' + path));
  } };
  await request(env, '/heartbeat');
  now += 120;
  rejectChat = '111';
  await cron(env);
  const first = messages.find(m => m.chat_id === '111');
  assert.equal(first.apiMethod, 'sendAnimation');
  assert.equal(first.caption, '🌚 Світло вимкнули через нашу недостатню русофобію!\n💡 Світло було 1 хв.');
  assert.ok(first.animation.size > 0);
  assert.equal(first.animation.type, 'image/gif');
  const simple = messages.find(m => m.chat_id === '222');
  assert.equal(simple.apiMethod, 'sendMessage');
  assert.equal(simple.text, '🌚 Світло зникло.\nСвітло було 1 хв.');
  rejectChat = null;
  now += 120;
  await cron(env);
  assert.equal(messages.length, 3);
  assert.equal(messages[2].animation.name, first.animation.name);
  assert.equal(messages[2].caption, first.caption);
  await request(env, '/heartbeat');
  const restored = messages.find(m => m.caption?.startsWith('💡'));
  assert.equal(restored.caption, '💡 Світло повернулося, Фазенда кайфує!\n🌚 Без світла були 3 хв.');
});

test('missing asset falls back to text without losing alert', async () => {
  const env = environment();
  env.ASSETS = { async fetch() { return new Response(null, { status: 404 }); } };
  await request(env, '/test');
  assert.equal(messages.length, 2);
  assert.ok(messages.every(m => m.apiMethod === 'sendMessage' && m.text.startsWith('🧪 ТЕСТ\n')));
});

test('all selected GIF paths exist and test captions match the selected category', async () => {
  const paths = new Set();
  for (let id = 0; id < 300; id++) {
    const message = await buildNotification({ id, kind: 'test', created_at: 2000000000 });
    paths.add(message.animationPath);
    const bytes = readFileSync('media/' + message.animationPath);
    assert.match(bytes.subarray(0, 6).toString(), /^GIF8[79]a$/);
    assert.equal(message.text.startsWith('🧪 ТЕСТ\n💡'), message.animationPath.startsWith('power-on/'));
  }
  assert.equal(paths.size, 20);
});

test('/status returns current-state GIF only to requesting chat/topic, with text fallback', async () => {
  const env = environment();
  const { createHmac } = await import('node:crypto');
  const mac = createHmac('sha256', env.TELEGRAM_BOT_TOKEN)
    .update('light-monitor/status/v2:123:my_bot').digest('hex');
  const assetPaths = [];
  env.ASSETS = { async fetch(request) {
    const path = decodeURIComponent(new URL(request.url).pathname);
    assetPaths.push(path);
    return new Response(readFileSync('media' + path));
  } };
  env.TELEGRAM_SIMPLE_CHAT_IDS = '[-81]';
  async function ask(id, type, extra = {}) {
    return worker.fetch(new Request('https://example.test/telegram', {
      method: 'POST', headers: { 'X-Telegram-Bot-Api-Secret-Token': 'v2_123_my_bot_' + mac },
      body: JSON.stringify({ message: { text: '/status@my_bot', message_id: 29,
        date: now, chat: { id, type }, from: { id: 123 }, ...extra } }),
    }), env, { waitUntil() {} });
  }
  assert.match((await (await ask(123, 'private')).json()).text, /ще не надсилала/);
  await request(env, '/heartbeat');
  const positive = await (await ask(123, 'private')).formData();
  assert.equal(positive.get('method'), 'sendAnimation');
  assert.equal(positive.get('chat_id'), '123');
  assert.match(positive.get('caption'), /Світло є вже/);
  assert.ok(positive.get('animation').size > 0);
  assert.ok(assetPaths.at(-1).startsWith('/power-on/'));
  now += 120;
  const negative = await (await ask(-92, 'supergroup', {
    is_topic_message: true, message_thread_id: 37,
  })).formData();
  assert.equal(negative.get('chat_id'), '-92');
  assert.equal(negative.get('message_thread_id'), '37');
  assert.match(negative.get('caption'), /без світла вже 1 хв/);
  assert.ok(assetPaths.at(-1).startsWith('/power-off/'));
  const short = await (await ask(-81, 'group')).json();
  assert.equal(short.method, 'sendMessage');
  env.ASSETS = { async fetch() { throw new Error('asset unavailable'); } };
  assert.equal((await (await ask(123, 'private')).json()).method, 'sendMessage');
  assert.equal(await (await ask(456, 'private')).text(), '');
  assert.equal(messages.length, 0); // webhook-відповідь, жодної розсилки.
});

test('/random previews both categories only for owner without changing monitor or sending alerts', async () => {
  const env = environment();
  const { createHmac } = await import('node:crypto');
  const mac = createHmac('sha256', env.TELEGRAM_BOT_TOKEN)
    .update('light-monitor/status/v2:123:my_bot').digest('hex');
  env.ASSETS = { async fetch(request) {
    return new Response(readFileSync('media' + decodeURIComponent(new URL(request.url).pathname)));
  } };
  async function ask(id, type, messageId, command = '/random', signature = mac) {
    return worker.fetch(new Request('https://example.test/telegram', {
      method: 'POST', headers: { 'X-Telegram-Bot-Api-Secret-Token': 'v2_123_my_bot_' + signature },
      body: JSON.stringify({ message: { text: command, message_id: messageId, date: now,
        chat: { id, type }, from: { id } } }),
    }), env, { waitUntil() {} });
  }
  assert.equal(await (await ask(-92, 'group', 1)).text(), '');
  assert.equal(await (await ask(456, 'private', 1)).text(), '');
  assert.equal(await (await ask(123, 'private', 1, '/random@another_bot')).text(), '');
  assert.equal(await (await ask(123, 'private', 1, '/random', '0'.repeat(64))).text(), '');
  await request(env, '/heartbeat'); now += 120; await cron(env);
  now += 300; await request(env, '/heartbeat');
  const before = JSON.stringify(env.DB.db.prepare('SELECT * FROM monitor').all());
  const eventsBefore = env.DB.db.prepare('SELECT COUNT(*) AS n FROM events').get().n;
  messages = [];
  const categories = new Set();
  for (let id = 1; id <= 20; id++) {
    const reply = await (await ask(123, 'private', id)).formData();
    assert.equal(reply.get('method'), 'sendAnimation');
    assert.equal(reply.get('chat_id'), '123');
    const text = reply.get('caption');
    assert.doesNotMatch(text, /ТЕСТ|Останній сигнал/);
    const up = text.startsWith('💡');
    categories.add(up);
    assert.ok(text.endsWith(up ? '🌚 Без світла були 6 хв.' : '💡 Світло було 1 хв.'));
    assert.ok(readFileSync('media/' + (up ? 'power-on/' : 'power-off/') + reply.get('animation').name).length > 0);
    const repeated = await (await ask(123, 'private', id)).formData();
    assert.equal(repeated.get('caption'), text);
    assert.equal(repeated.get('animation').name, reply.get('animation').name);
  }
  assert.equal(categories.size, 2);
  assert.equal(JSON.stringify(env.DB.db.prepare('SELECT * FROM monitor').all()), before);
  assert.equal(env.DB.db.prepare('SELECT COUNT(*) AS n FROM events').get().n, eventsBefore);
  assert.equal(messages.length, 0);
});

// ---------- Два джерела: основна плата + підвал ----------
const basementKey = 'b'.repeat(48);
function twoSources() { const env = environment(); env.BASEMENT_SECRET = basementKey; return env; }
async function beat(env, uptime, { auth = basementKey, device = 'basement', path = '/heartbeat', body } = {}) {
  const headers = { Authorization: 'Bearer ' + auth, 'Content-Type': 'application/json' };
  if (device != null) headers['X-Device-Id'] = device;
  const jobs = [];
  const response = await worker.fetch(new Request('https://example.test' + path, {
    method: 'POST', headers, body: body ?? JSON.stringify({ uptime }),
  }), env, { waitUntil: p => jobs.push(p) });
  await Promise.all(jobs);
  return response;
}
async function ownerCommand(env, text, chat = { id: 123, type: 'private' }, from = 123) {
  const { createHmac } = await import('node:crypto');
  const mac = createHmac('sha256', env.TELEGRAM_BOT_TOKEN)
    .update('light-monitor/status/v2:123:my_bot').digest('hex');
  const response = await worker.fetch(new Request('https://example.test/telegram', {
    method: 'POST', headers: { 'X-Telegram-Bot-Api-Secret-Token': 'v2_123_my_bot_' + mac },
    body: JSON.stringify({ message: { text, message_id: 1, date: now, chat, from: { id: from } } }),
  }), env, { waitUntil() {} });
  const body = await response.text();
  return body ? JSON.parse(body).text : '';
}
const count = (env, sql) => env.DB.db.prepare(sql).get().n;
const site = env => env.DB.db.prepare('SELECT * FROM site').get();

test('existing database is migrated in place without losing history', async () => {
  const env = twoSources();
  const full = readFileSync('schema.sql', 'utf8');
  env.DB.db = new DatabaseSync(':memory:');
  env.DB.db.exec(full.slice(0, full.indexOf('-- Два джерела')));
  await request(env, '/heartbeat'); now += 120; await cron(env);
  const events = count(env, 'SELECT COUNT(*) AS n FROM events');
  const delivered = count(env, 'SELECT COUNT(*) AS n FROM deliveries WHERE delivered_at IS NOT NULL');
  await ownerCommand(env, '/generator_on'); await beat(env, 100);
  assert.equal(count(env, 'SELECT COUNT(*) AS n FROM events'), events);
  assert.equal(count(env, 'SELECT COUNT(*) AS n FROM deliveries WHERE delivered_at IS NOT NULL'), delivered);
  assert.equal(state(env).status, 'down');
  const reference = new DatabaseSync(':memory:'); reference.exec(full);
  const tables = db => db.prepare("SELECT name, sql FROM sqlite_master WHERE name IN ('devices','site') ORDER BY name").all()
    .map(row => ({ ...row }));
  assert.deepEqual(tables(env.DB.db), tables(reference));
  assert.equal(reference.prepare('SELECT generator FROM site').get().generator, 0);
});

test('basement authenticates with its own ID and secret and cannot arm the monitor', async () => {
  const env = twoSources();
  assert.equal((await beat(env, 5, { device: null })).status, 401);
  assert.equal((await beat(env, 5, { device: 'main' })).status, 401);
  assert.equal((await beat(env, 5, { auth: key })).status, 401); // main secret, basement ID
  assert.equal((await beat(env, 5, { path: '/test' })).status, 401);
  assert.equal((await beat(env, 5, { body: '{}' })).status, 400);
  assert.equal((await beat(env, -1)).status, 400);
  assert.equal((await beat(env, 5)).status, 200);
  delete env.BASEMENT_SECRET;
  assert.equal((await beat(env, 5)).status, 401);
  env.BASEMENT_SECRET = basementKey;
  assert.equal((await request(env, '/status', basementKey)).status, 401);
  assert.equal(state(env).status, 'unknown');
  assert.equal(count(env, 'SELECT COUNT(*) AS n FROM events'), 0);
  const row = env.DB.db.prepare('SELECT * FROM devices').get();
  assert.equal(row.id, 'basement'); assert.equal(row.boot_at, now - 5);
  await cron(env); assert.equal(messages.length, 0);
});

test('real outage: both boards fall silent, alert arrives on the usual schedule', async () => {
  const env = twoSources();
  await request(env, '/heartbeat'); await beat(env, 5000);
  now += 119; await cron(env); assert.equal(messages.length, 0);
  now += 1; await cron(env);
  assert.equal(messages.length, 2); assert.equal(state(env).status, 'down');
});

test('main Wi-Fi failure while basement stays powered sends nothing in either direction', async () => {
  const env = twoSources();
  await request(env, '/heartbeat'); await beat(env, 5000);
  const lastMain = now;
  for (let i = 0; i < 30; i++) { now += 60; await beat(env, 5000 + (now - lastMain)); await cron(env); }
  assert.equal(messages.length, 0); assert.equal(state(env).status, 'up');
  assert.equal(site(env).proof_at, now);
  const status = await ownerCommand(env, '/status');
  assert.match(status, /Світло є/);
  assert.match(status, /Основна плата: немає сигналу, сигнал 30 хв тому/);
  assert.match(status, /Підвал: живлення є, сигнал 0 с тому/);
  assert.match(status, /світло визначаємо за підвалом/);
  await request(env, '/heartbeat'); await cron(env);
  assert.equal(messages.length, 0);
});

test('alert waits two minutes after the last signal from either board', async () => {
  const env = twoSources();
  await request(env, '/heartbeat'); now += 50; await beat(env, 3000);
  now += 119; await cron(env); assert.equal(messages.length, 0);
  now += 1; await cron(env); assert.equal(messages.length, 2);
});

test('outage during main failure is announced once the basement loses power', async () => {
  const env = twoSources();
  await request(env, '/heartbeat'); await beat(env, 5000);
  const start = now;
  for (let i = 0; i < 10; i++) { now += 60; await beat(env, 5000 + (now - start)); await cron(env); }
  const lastBasement = now;
  now += 60; await cron(env); assert.equal(messages.length, 0);
  now += 60; await cron(env);
  assert.equal(messages.length, 2);
  const period = env.DB.db.prepare("SELECT started_at FROM power_periods WHERE kind='down'").get();
  assert.equal(period.started_at, lastBasement + 60);
  assert.ok(messages.every(m => m.text.endsWith('Світло було 11 хв.')));
});

const lastPeriod = env => ({ ...env.DB.db.prepare(
  'SELECT kind, started_at FROM power_periods ORDER BY event_id DESC LIMIT 1').get() });
async function outage(env) { // Обидві плати замовкли, тривогу доставлено.
  await request(env, '/heartbeat'); await beat(env, 5000);
  const start = now + 60;
  now += 120; await cron(env);
  assert.equal(state(env).status, 'down'); messages = [];
  return start;
}

test('main board disconnected for repairs: basement announces city power from its boot time', async () => {
  const env = twoSources();
  await outage(env);
  now += 13 * 3600; const boot = now;
  now += 45; await beat(env, 45); // Wi-Fi підключався 45 с.
  assert.equal(messages.length, 2);
  assert.ok(messages.every(m => /Світло повернулося[^]*Без світла були 13 год 1 хв/.test(m.text)));
  assert.deepEqual(lastPeriod(env), { kind: 'up', started_at: boot });
  now += 60; await beat(env, 105); await cron(env);
  await request(env, '/heartbeat'); // Основна повернулася після ремонту.
  assert.equal(messages.length, 2); assert.equal(state(env).status, 'up');
});

test('upgrade while the basement is already powered announces the real return time once', async () => {
  const env = twoSources();
  await outage(env);
  now += 9000; const boot = now - 8958; // Стара версія не створила подію при запуску.
  await Promise.all([beat(env, 8958), beat(env, 8958)]);
  assert.equal(messages.length, 2);
  assert.deepEqual(lastPeriod(env), { kind: 'up', started_at: boot });
});

test('generator marked in advance: basement stays ignored until generator_off', async () => {
  const env = twoSources();
  await outage(env);
  await ownerCommand(env, '/generator_on');
  const at = site(env).generator_at;
  now += 600; await ownerCommand(env, '/generator_on');
  assert.equal(site(env).generator_at, at);
  await beat(env, 8); await cron(env);
  assert.equal(messages.length, 0);
  const during = await ownerCommand(env, '/status');
  assert.match(during, /без світла/);
  assert.match(during, /Генератор: увімкнено вручну/);
  assert.match(during, /Підвал живиться від генератора/);
  now += 3600; await ownerCommand(env, '/generator_off'); const off = now;
  assert.equal(messages.length, 0);
  assert.match(await ownerCommand(env, '/status'), /без світла/);
  now += 30; await beat(env, 3638); // Без перезапуску: відлік від вимкнення позначки.
  assert.equal(messages.length, 2);
  assert.deepEqual(lastPeriod(env), { kind: 'up', started_at: off });
});

test('late generator_on silently retracts false power and keeps the outage start', async () => {
  const env = twoSources();
  const start = await outage(env);
  now += 1800; await beat(env, 8); assert.equal(messages.length, 2);
  now += 60; await beat(env, 67);
  const events = count(env, 'SELECT COUNT(*) AS n FROM events');
  const deliveries = count(env, 'SELECT COUNT(*) AS n FROM deliveries');
  now += 20; assert.match(await ownerCommand(env, '/generator_on'), /видаліть вручну/);
  assert.equal(state(env).status, 'down');
  assert.deepEqual(lastPeriod(env), { kind: 'down', started_at: start });
  now += 40; await beat(env, 127); await cron(env); now += 300; await cron(env);
  assert.equal(messages.length, 2);
  assert.equal(count(env, 'SELECT COUNT(*) AS n FROM events'), events);
  assert.equal(count(env, 'SELECT COUNT(*) AS n FROM deliveries'), deliveries);
  now = start + 7200; await request(env, '/heartbeat');
  assert.equal(messages.length, 4);
  assert.match(messages.at(-1).text, /Без світла були 2 год\./);
});

test('generator_on never hides an outage that followed real city power', async () => {
  const env = twoSources();
  await outage(env);
  now += 600; await beat(env, 5); // Світло повернулося за підвалом.
  for (let i = 1; i <= 10; i++) { now += 60; await beat(env, 5 + i * 60); }
  messages = [];
  now += 100; await beat(env, 3); // Відключення, і генератор за 100 с.
  assert.doesNotMatch(await ownerCommand(env, '/generator_on'), /видаліть/);
  now += 120; await cron(env);
  assert.equal(messages.length, 2); assert.equal(state(env).status, 'down');
});

test('generator flag makes the basement ignored, so main silence alerts as before', async () => {
  const env = twoSources();
  await request(env, '/heartbeat'); await beat(env, 5000);
  await ownerCommand(env, '/generator_on');
  const start = now;
  now += 60; await beat(env, 5060); now += 60; await beat(env, 5120);
  await cron(env);
  assert.equal(messages.length, 2); assert.equal(now - start, 120);
});

test('generator commands are owner-only, private-only and send nothing', async () => {
  const env = twoSources();
  assert.equal(await ownerCommand(env, '/generator_on', { id: -92, type: 'supergroup' }), '');
  assert.equal(await ownerCommand(env, '/generator_on', { id: 456, type: 'private' }, 456), '');
  assert.equal(site(env).generator, 0);
  assert.match(await ownerCommand(env, '/generator_on@my_bot'), /увімкнений/);
  assert.equal(site(env).generator, 1);
  assert.equal(count(env, 'SELECT COUNT(*) AS n FROM events'), 0);
  assert.equal(messages.length, 0);
});

test('basement fault while city power is on is shown only in /status', async () => {
  const env = twoSources();
  await request(env, '/heartbeat'); await beat(env, 100);
  for (let i = 0; i < 5; i++) { now += 60; await request(env, '/heartbeat'); await cron(env); }
  assert.equal(messages.length, 0);
  const status = await ownerCommand(env, '/status');
  assert.match(status, /^💡 Світло є/m);
  assert.match(status, /Підвал не на зв’язку/);
  const json = await (await request(env, '/status')).json();
  assert.equal(json.basement_last_seen, now - 300); assert.equal(json.generator, false);
});

// Telegram показує однокадровий GIF як файл, а не як анімацію.
function gifFrames(bytes) {
  let i = 13, frames = 0;
  if (bytes[10] & 0x80) i += 3 * 2 ** ((bytes[10] & 7) + 1);
  while (i < bytes.length && bytes[i] !== 0x3b) {
    if (bytes[i] === 0x21) i += 2;
    else if (bytes[i] === 0x2c) {
      frames++;
      const flags = bytes[i + 9];
      i += 10 + (flags & 0x80 ? 3 * 2 ** ((flags & 7) + 1) : 0) + 1;
    } else throw new Error('Пошкоджений GIF');
    while (bytes[i]) i += bytes[i] + 1;
    i++;
  }
  return frames;
}

test('every GIF in media is animated, so Telegram never sends it as a file', () => {
  for (const folder of ['power-on', 'power-off']) {
    for (const name of readdirSync('media/' + folder).filter(n => n.endsWith('.gif'))) {
      assert.ok(gifFrames(readFileSync(`media/${folder}/${name}`)) > 1, folder + '/' + name);
    }
  }
});
