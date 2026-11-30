// Все посты игрока в игровых разделах до даты базы — с пометкой, засчитан пост или нет и почему.
// Правила те же, что у базы и проверки пометок (notesfix): не считаются шапка темы (наименьший id),
// гости, «нет игры больше месяца», последний пост темы, если он короткий (текст < 100 и с разметкой < 500)
// или с фразой «игрок(и) удален(ы), в архив»; посты под [hide] считаются.
// Темы берутся из data/baseline-progress.json (те, где у игрока есть засчитанные посты).
// Результат: в журнале и в артефакте user-posts (user-<id>.csv). Ничего на форуме не меняет.

import fs from 'node:fs';
import path from 'node:path';

const env = process.env;
const FORUM_URL = (env.FORUM_URL || '').replace(/\/+$/, '');
const LOGIN = env.FORUM_LOGIN || '';
const PASSWORD = env.FORUM_PASSWORD || '';
const FORUMS = (env.FORUMS || '19,20,21,65').split(',').map(Number);
const DATA_DIR = env.DATA_DIR || 'data';
const MAX_REQUESTS = +env.MAX_REQUESTS || 400;
const MIN_INTERVAL_MS = +env.MIN_INTERVAL_MS || 1500;
const MAX_MINUTES = +env.MAX_MINUTES || 45;
const PAGE = 100;
const CUTOFF_DATE = env.CUTOFF_DATE || '';
const UIDS = (env.UIDS || '').split(/[\s,]+/).filter((x) => /^\d+$/.test(x));
const OLD_RE = new RegExp(env.NOTE_RE || 'нет\\s+игры\\s+больше\\s+месяца', 'i');
const NEW_RE = new RegExp(env.NEW_NOTE_RE || 'игрок(и)?\\s+удален(ы)?[\\s,.:;!—–-]*в\\s+архив', 'i');
const SHORT_TEXT = +env.SHORT_TEXT || 100;
const SHORT_HTML = +env.SHORT_HTML || 500;
const HIDDEN_RE = /скрытый\s+текст|нужно\s+набрать\s+еще/i;

if (!FORUM_URL || !LOGIN || !PASSWORD) {
  console.error('Нужны FORUM_URL, FORUM_LOGIN, FORUM_PASSWORD');
  process.exit(1);
}
if (!UIDS.length) { console.error('Укажите id игроков (UIDS)'); process.exit(1); }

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

// ---------- Список постов ----------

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
const progress = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'baseline-progress.json'), 'utf8'));
if (progress.date !== CUTOFF_DATE) throw new Error(`baseline-progress.json собран на ${progress.date}, а не на ${CUTOFF_DATE}`);

const day = (s) => new Date((+s + 10800) * 1000).toISOString().replace('T', ' ').slice(0, 16);
const csv = (v) => '"' + String(v).replace(/"/g, '""') + '"';

try {
  await login();
  for (const uid of UIDS) {
    const topics = Object.values(progress.topics).filter((t) => t.c && t.c[uid] > 0)
      .map((t) => ({ ...t, tid: t.id }));
    const inBase = topics.reduce((s, t) => s + t.c[uid], 0);
    console.log(`\n===== Игрок ${uid}: тем с засчитанными постами ${topics.length}, в базе постов ${inBase} =====`);
    const rows = [], mismatch = [];
    let counted = 0, countedBeforeNotes = 0;
    for (const batch of packBatches(topics)) {
      const expected = batch.reduce((s, t) => s + t.nr + 1, 0);
      let posts = await fetchPosts(batch.map((t) => t.tid), expected);
      // темы могли вырасти после базы: если пачка упёрлась в лимит, читаем каждую тему отдельно, целиком
      if (batch.length > 1 && posts.length >= PAGE) {
        posts = [];
        for (const t of batch) posts.push(...await fetchPosts([t.tid], Infinity));
      }
      for (const t of batch) {
        const list = posts.filter((p) => String(p.topic_id) === String(t.tid));
        if (!list.length) { mismatch.push(`тема ${t.tid}: постов не получено (удалена или нет доступа), в базе ${t.c[uid]}`); continue; }
        const first = Math.min(...list.map((p) => +p.id));
        const last = Math.max(...list.filter((p) => +p.posted < cutoff).map((p) => +p.id));
        let topicBase = 0;
        for (const p of list) {
          if (String(p.user_id) !== uid) continue;
          const text = plainText(p.message), html = String(p.message || '');
          let why = '';
          if (+p.id === first) why = 'шапка темы';
          else if (+p.posted >= cutoff) why = 'после ' + CUTOFF_DATE + ' (в ночных подсчётах)';
          else if (OLD_RE.test(text)) why = 'пометка «нет игры больше месяца»';
          else {
            topicBase++;
            if (+p.id === last && +p.id === t.lp && !HIDDEN_RE.test(text) &&
                ((text.length < SHORT_TEXT && html.length < SHORT_HTML) || NEW_RE.test(text)))
              why = 'пометка: последний пост, короткий или «удален, в архив»';
          }
          if (!why) counted++;
          rows.push([p.id, t.tid, t.f, day(p.posted), why ? 'нет' : 'да', why, text.length, text.slice(0, 80),
            `${FORUM_URL}/viewtopic.php?pid=${p.id}#p${p.id}`]);
        }
        countedBeforeNotes += topicBase;
        if (topicBase !== t.c[uid]) mismatch.push(`тема ${t.tid}: в базе ${t.c[uid]}, сейчас на форуме ${topicBase} — ${FORUM_URL}/viewtopic.php?id=${t.tid}`);
      }
    }
    rows.sort((a, b) => a[0] - b[0]);
    const file = path.join(DATA_DIR, `user-${uid}.csv`);
    fs.writeFileSync(file, '\ufeff' + ['id поста;тема;раздел;дата (МСК);засчитан;почему нет;символов;начало текста;ссылка']
      .concat(rows.map((r) => r.map(csv).join(';'))).join('\n') + '\n');
    console.log(`Засчитано сейчас: ${counted} (без учёта пометок-последних: ${countedBeforeNotes}; в базе было ${inBase})`);
    if (mismatch.length) { console.log('Расхождения с базой по темам:'); mismatch.forEach((m) => console.log('  ' + m)); }
    else console.log('Расхождений с базой по темам нет');
    const notCounted = rows.filter((r) => r[4] === 'нет');
    console.log(`Не засчитаны (${notCounted.length}):`);
    notCounted.forEach((r) => console.log(`  ${r[3]}  ${r[5]}  «${r[7]}»  ${r[8]}`));
    console.log(`Полный список: артефакт user-posts → user-${uid}.csv`);
  }
} catch (e) {
  console.error(e instanceof BudgetExhausted ? `Исчерпан лимит запросов (${MAX_REQUESTS}) — увеличьте max_requests` : e.message);
  process.exit(1);
}
