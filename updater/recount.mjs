// Полный пересчёт базы игровых постов по новым правилам. Продолжается с места остановки.
// Не считаются: шапка темы (наименьший id), гости и удалённые (user_id <= 1), посты с даты базы,
// посты короче MIN_TEXT (300) символов текста без разметки, пометки «нет игры больше месяца»
// и «игрок(и) удален(ы), в архив». Посты под [hide] («Скрытый текст: Вам нужно набрать еще…») считаются.
// Темы берутся из data/baseline-progress.json; темы, где в базе не было ни одного засчитанного поста,
// пропускаются (новые правила только убирают посты). Прогресс — data/recount-progress.json.
// Когда все темы прочитаны: baseline-recount.json (новая база), recount-diff.csv (было/стало по игрокам),
// recount-excluded.csv (все незасчитанные короткие посты и пометки). Ничего на форуме не меняет.

import fs from 'node:fs';
import path from 'node:path';

const env = process.env;
const FORUM_URL = (env.FORUM_URL || '').replace(/\/+$/, '');
const LOGIN = env.FORUM_LOGIN || '';
const PASSWORD = env.FORUM_PASSWORD || '';
const FORUMS = (env.FORUMS || '19,20,21,65').split(',').map(Number);
const DATA_DIR = env.DATA_DIR || 'data';
const MAX_REQUESTS = +env.MAX_REQUESTS || 6000;
const MIN_INTERVAL_MS = +env.MIN_INTERVAL_MS || 1500;
const MAX_MINUTES = +env.MAX_MINUTES || 170;
const PAGE = 100;
const CUTOFF_DATE = env.CUTOFF_DATE || '';
const MIN_TEXT = +env.MIN_TEXT || 300;
const OLD_RE = new RegExp(env.NOTE_RE || 'нет\\s+игры\\s+больше\\s+месяца', 'i');
const NEW_RE = /игрок(и)?\s+удален(ы)?[\s,.:;!—–-]*в\s+архив/i;
const HIDDEN_RE = /скрытый\s+текст|нужно\s+набрать\s+еще/i;

if (!FORUM_URL || !LOGIN || !PASSWORD) {
  console.error('Нужны FORUM_URL, FORUM_LOGIN, FORUM_PASSWORD');
  process.exit(1);
}

// ---------- HTTP с ограничением частоты ----------

const cookies = new Map();
let requestsUsed = 0;
let budget = MAX_REQUESTS;
let deadline = Date.now() + MAX_MINUTES * 60000;
let loggedIn = false;
let lastRequestAt = 0;

class BudgetExhausted extends Error {}
class StopRun extends Error {}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function saveCookies(res) {
  const list = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
  for (const c of list) {
    const [pair] = c.split(';');
    const i = pair.indexOf('=');
    if (i > 0) cookies.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim());
  }
}

async function request(url, options = {}) {
  let failures = 0;
  for (;;) {
    if (requestsUsed >= budget || Date.now() > deadline) throw new BudgetExhausted();
    const wait = lastRequestAt + MIN_INTERVAL_MS - Date.now();
    if (wait > 0) await sleep(wait);
    lastRequestAt = Date.now();
    requestsUsed++;

    let res;
    try {
      if (requestsUsed % 100 === 0) console.log(`…запросов: ${requestsUsed}, минут: ${Math.round((Date.now() - deadline) / 60000 + MAX_MINUTES)}`);
      res = await fetch(url, {
        ...options,
        redirect: 'manual',
        signal: AbortSignal.timeout(30000), // зависший ответ считается ошибкой через 30 с
        headers: {
          'User-Agent': 'gamepost-counter (GitHub Actions)',
          Cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join('; '),
          ...(options.headers || {}),
        },
      });
      saveCookies(res);
      if (res.status === 429 || res.status >= 500) throw new Error('HTTP ' + res.status);
      return res;
    } catch (e) {
      failures++;
      if (failures >= 3) throw new StopRun('Три ошибки подряд: ' + e.message);
      const retryAfter = res && +res.headers.get('retry-after');
      const pause = retryAfter ? retryAfter * 1000 : 10000 * 3 ** (failures - 1); // 10 с, 30 с
      console.warn(`${e.message}, пауза ${pause / 1000} с`);
      await sleep(pause);
    }
  }
}

async function api(params) {
  const url = `${FORUM_URL}/api.php?` + new URLSearchParams(params);
  const res = await request(url);
  const json = JSON.parse(await res.text());
  if (json.error) throw new StopRun(`API ${params.method}: ${json.error.message}`);
  return json.response || [];
}

// ---------- Вход под аккаунтом-читателем ----------

async function login() {
  // Берём скрытые поля формы входа, чтобы не зависеть от их состава.
  const page = await (await request(`${FORUM_URL}/login.php`)).text();
  const form = (page.match(/<form[^>]*id="login"[\s\S]*?<\/form>/i) || [page])[0];
  const body = new URLSearchParams();
  for (const m of form.matchAll(/<input[^>]*type="hidden"[^>]*>/gi)) {
    const name = (m[0].match(/name="([^"]*)"/) || [])[1];
    const value = (m[0].match(/value="([^"]*)"/) || [, ''])[1];
    if (name) body.set(name, value);
  }
  body.set('form_sent', '1');
  body.set('req_username', LOGIN);
  body.set('req_password', PASSWORD);
  await request(`${FORUM_URL}/login.php?action=in`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });
  const probe = await api({ method: 'topic.get', forum_id: FORUMS[0], limit: 1 });
  if (!probe.length) throw new StopRun('Вход не удался или у читателя нет доступа к разделу ' + FORUMS[0]);
  loggedIn = true;
}

// Текст поста без разметки, для сравнения с NOTE_RE.
function plainText(html) {
  return String(html || '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;|&#160;/g, ' ')
    .replace(/&[a-z#0-9]+;/gi, ' ')
    .replace(/ё/gi, 'е')
    .replace(/\s+/g, ' ')
    .trim();
}


function packBatches(queue) {
  const batches = [];
  let cur = [], sum = 0;
  for (const t of queue) {
    const n = t.nr + 1;
    if (n > PAGE) { batches.push([t]); continue; }
    if (sum + n > PAGE) { batches.push(cur); cur = []; sum = 0; }
    cur.push(t); sum += n;
  }
  if (cur.length) batches.push(cur);
  return batches;
}

// ---------- Пересчёт ----------

// Причина, по которой пост не считается; '' — считается
function excludeReason(text) {
  if (HIDDEN_RE.test(text)) return '';
  if (OLD_RE.test(text) || NEW_RE.test(text)) return 'пометка';
  if (text.length < MIN_TEXT) return 'короче ' + MIN_TEXT;
  return '';
}

async function fetchPosts(topicIds, expectedTotal) {
  const params = { method: 'post.get', topic_id: topicIds.join(','), fields: 'id,topic_id,user_id,posted,message', limit: PAGE };
  if (expectedTotal <= PAGE) return api(params);
  const out = [];
  for (let skip = 0; ; skip += PAGE) {
    const page = await api({ ...params, skip });
    out.push(...page);
    if (page.length < PAGE) return out;
  }
}

if (!/^\d{4}-\d{2}-\d{2}$/.test(CUTOFF_DATE)) throw new Error('CUTOFF_DATE: YYYY-MM-DD');
const cutoff = Date.parse(CUTOFF_DATE + 'T00:00:00+03:00') / 1000;
const base = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'baseline-progress.json'), 'utf8'));
if (base.date !== CUTOFF_DATE) throw new Error(`baseline-progress.json собран на ${base.date}, а не на ${CUTOFF_DATE}`);

const progressPath = path.join(DATA_DIR, 'recount-progress.json');
let progress = fs.existsSync(progressPath) ? JSON.parse(fs.readFileSync(progressPath, 'utf8')) : null;
if (!progress || progress.date !== CUTOFF_DATE || progress.minText !== MIN_TEXT || progress.version !== 1) {
  if (progress) console.log('Прогресс от других настроек — начинаем заново');
  progress = { version: 1, date: CUTOFF_DATE, minText: MIN_TEXT, topics: {} };
}

const all = Object.values(base.topics).filter((t) => t.c && Object.keys(t.c).length);
const queue = all.filter((t) => !progress.topics[t.id]).map((t) => ({ ...t, tid: t.id }));
console.log(`Тем с засчитанными постами: ${all.length}, уже пересчитано: ${all.length - queue.length}, осталось: ${queue.length}`);

const day = (s) => new Date((+s + 10800) * 1000).toISOString().replace('T', ' ').slice(0, 16);

function countTopic(t, list) {
  const first = Math.min(...list.map((p) => +p.id));
  const c = {}, x = [];
  for (const p of list) {
    const uid = +p.user_id;
    if (+p.id === first || +p.posted >= cutoff || !(uid > 1)) continue;
    const text = plainText(p.message);
    const why = excludeReason(text);
    if (why) { x.push([+p.id, uid, +p.posted, text.length, why, text.slice(0, 80)]); continue; }
    c[uid] = (c[uid] || 0) + 1;
  }
  return { c, x, n: list.length };
}

let stopReason = '';
try {
  if (queue.length) await login();
  for (const batch of packBatches(queue)) {
    const expected = batch.reduce((s, t) => s + t.nr + 1, 0);
    let posts = await fetchPosts(batch.map((t) => t.tid), expected);
    // темы могли вырасти после базы: пачка упёрлась в лимит — читаем каждую тему отдельно, целиком
    if (batch.length > 1 && posts.length >= PAGE && expected < PAGE) {
      posts = [];
      for (const t of batch) posts.push(...await fetchPosts([t.tid], Infinity));
    }
    for (const t of batch) {
      const list = posts.filter((p) => String(p.topic_id) === String(t.tid));
      // тему удалили или нет доступа — оставляем как было в базе и отмечаем
      progress.topics[t.id] = list.length ? countTopic(t, list) : { c: t.c, x: [], n: 0, kept: true };
    }
  }
} catch (e) {
  if (e instanceof BudgetExhausted) stopReason = 'исчерпан лимит запросов или времени — запустите ещё раз, продолжит с места остановки';
  else if (e instanceof StopRun) stopReason = e.message;
  else throw e;
}
fs.writeFileSync(progressPath, JSON.stringify(progress));

const left = all.filter((t) => !progress.topics[t.id]).length;
console.log(`Запросов: ${requestsUsed}. Пересчитано тем: ${all.length - left} из ${all.length}.`);
if (left) {
  console.log(`Не закончено (${stopReason}). Осталось тем: ${left}.`);
  process.exit(0);
}

// ---------- Итоги ----------
const oldTotals = {}, newTotals = {}, cut = {};
for (const t of Object.values(base.topics)) for (const [u, n] of Object.entries(t.c || {})) oldTotals[u] = (oldTotals[u] || 0) + n;
const excludedRows = [], kept = [];
for (const [tid, r] of Object.entries(progress.topics)) {
  for (const [u, n] of Object.entries(r.c)) newTotals[u] = (newTotals[u] || 0) + n;
  for (const [id, uid, posted, len, why, text] of r.x) {
    cut[uid] = (cut[uid] || 0) + 1;
    excludedRows.push([id, tid, uid, day(posted), len, why, text, `${FORUM_URL}/viewtopic.php?pid=${id}#p${id}`]);
  }
  if (r.kept) kept.push(tid);
}
const sortObj = (o) => Object.fromEntries(Object.keys(o).sort((a, b) => a - b).filter((k) => o[k] > 0).map((k) => [k, o[k]]));
const totals = sortObj(newTotals);
const sum = (o) => Object.values(o).reduce((a, b) => a + b, 0);
fs.writeFileSync(path.join(DATA_DIR, 'baseline-recount.json'),
  JSON.stringify({ version: 1, baseline_date: CUTOFF_DATE, cutoff, pending: 0, min_text: MIN_TEXT, totals }));
const csv = (v) => '"' + String(v).replace(/"/g, '""') + '"';
const uids = [...new Set([...Object.keys(oldTotals), ...Object.keys(newTotals)])].sort((a, b) => a - b);
fs.writeFileSync(path.join(DATA_DIR, 'recount-diff.csv'), '\ufeff' + ['игрок;было;стало;разница;не засчитано коротких и пометок']
  .concat(uids.map((u) => [u, oldTotals[u] || 0, newTotals[u] || 0, (newTotals[u] || 0) - (oldTotals[u] || 0), cut[u] || 0].map(csv).join(';'))).join('\n') + '\n');
excludedRows.sort((a, b) => a[0] - b[0]);
fs.writeFileSync(path.join(DATA_DIR, 'recount-excluded.csv'), '\ufeff' + ['id поста;тема;игрок;дата (МСК);символов;причина;начало текста;ссылка']
  .concat(excludedRows.map((r) => r.map(csv).join(';'))).join('\n') + '\n');

console.log(`\nГОТОВО. Было постов в базе: ${sum(oldTotals)}, стало: ${sum(totals)}; не засчитано коротких и пометок: ${excludedRows.length}.`);
if (kept.length) console.log(`Темы не получены (удалены или нет доступа), оставлены как в базе: ${kept.join(', ')}`);
console.log('Было → стало по игрокам (с разницей):');
for (const u of uids) { const a = oldTotals[u] || 0, b = newTotals[u] || 0; if (a !== b) console.log(`  ${u}: ${a} → ${b} (${b - a})`); }
console.log('\nНОВАЯ БАЗА — totals (для ячейки B строки BASELINE):');
console.log(JSON.stringify(totals));
