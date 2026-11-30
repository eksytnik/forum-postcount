// Разовая проверка базы: служебные пометки в последних постах тем.
// Пометкой считается короткий последний пост: текст без разметки < SHORT_TEXT (100) символов
// и вместе с разметкой < SHORT_HTML (500), а также любой пост с фразой «игрок(и) удален(ы), в архив».
// Читает data/baseline-progress.json (темы, из которых собрана база) и последний пост каждой темы
// (пачками по 100 постов, около 190 запросов). Пометки, которых база ещё не исключала,
// собираются в поправку {id игрока: сколько вычесть}. Ничего на форуме не меняет.
// Результат: в журнале запуска и в артефакте notes-correction (notes-report.txt, notes-correction.json,
// baseline-fixed.json — новая база в формате baseline.json).

import fs from 'node:fs';
import path from 'node:path';

const env = process.env;
const FORUM_URL = (env.FORUM_URL || '').replace(/\/+$/, '');
const LOGIN = env.FORUM_LOGIN || '';
const PASSWORD = env.FORUM_PASSWORD || '';
const FORUMS = (env.FORUMS || '19,20,21,65').split(',').map(Number);
const DATA_DIR = env.DATA_DIR || 'data';
const MAX_REQUESTS = +env.MAX_REQUESTS || 300;
const MIN_INTERVAL_MS = +env.MIN_INTERVAL_MS || 1500;
const MAX_MINUTES = +env.MAX_MINUTES || 45;
const PAGE = 100;
const CUTOFF_DATE = env.CUTOFF_DATE || '';
// Уже исключённые базой пометки (как в baseline.mjs) и новые, которые нужно вычесть.
const OLD_RE = new RegExp(env.NOTE_RE || 'нет\\s+игры\\s+больше\\s+месяца', 'i');
const NEW_RE = new RegExp(env.NEW_NOTE_RE || 'игрок(и)?\\s+удален(ы)?[\\s,.:;!—–-]*в\\s+архив', 'i');
const SHORT_TEXT = +env.SHORT_TEXT || 100;
const SHORT_HTML = +env.SHORT_HTML || 500;
// Пост под [hide]: читателю видна только заглушка «Скрытый текст: Вам нужно набрать еще…»,
// а внутри обычный игровой пост — такие пометкой не считаем.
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


// ---------- Проверка ----------

if (!/^\d{4}-\d{2}-\d{2}$/.test(CUTOFF_DATE)) throw new Error('CUTOFF_DATE: YYYY-MM-DD');
const cutoff = Date.parse(CUTOFF_DATE + 'T00:00:00+03:00') / 1000;
const progress = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'baseline-progress.json'), 'utf8'));
if (progress.date !== CUTOFF_DATE) throw new Error(`baseline-progress.json собран на ${progress.date}, а не на ${CUTOFF_DATE}`);

// Темы, где в базе есть хоть один засчитанный пост и есть ответы (тема не из одной шапки)
const topics = Object.values(progress.topics).filter((t) => t.nr > 0 && t.lp && t.c && Object.keys(t.c).length);
console.log(`Тем в базе: ${Object.keys(progress.topics).length}, проверяем последних постов: ${topics.length}`);

const correction = {};
const notes = [], skipped = [], review = [];
let missing = 0, afterCutoff = 0, oldNotes = 0;
const hidden = [];
const link = (p) => `${FORUM_URL}/viewtopic.php?pid=${p.id}#p${p.id}`;
const day = (p) => new Date((+p.posted + 10800) * 1000).toISOString().slice(0, 10);

try {
  await login();
  for (let i = 0; i < topics.length; i += PAGE) {
    const chunk = topics.slice(i, i + PAGE);
    const posts = await api({ method: 'post.get', post_id: chunk.map((t) => t.lp).join(','),
      fields: 'id,topic_id,user_id,username,posted,message', limit: PAGE });
    const byId = new Map(posts.map((p) => [String(p.id), p]));
    for (const t of chunk) {
      const p = byId.get(String(t.lp));
      if (!p || String(p.topic_id) !== String(t.id)) { missing++; continue; }
      if (+p.posted >= cutoff) { afterCutoff++; continue; }   // пост после даты базы — в базу не входил
      const text = plainText(p.message);
      if (OLD_RE.test(text)) { oldNotes++; continue; }         // уже исключена при подсчёте базы
      const uid = +p.user_id;
      const html = String(p.message || '');
      const row = { topic: t.id, forum: t.f, post: +p.id, user: uid, name: p.username, date: day(p),
        len: text.length, html: html.length, text: text.slice(0, 120), link: link(p) };
      if (HIDDEN_RE.test(text)) { hidden.push(row); continue; }   // скрытый текст — внутри игровой пост
      const short = text.length < SHORT_TEXT && html.length < SHORT_HTML;
      if (short || NEW_RE.test(text)) {
        row.why = short ? 'короткий' : 'фраза';
        if (uid > 1 && t.c[uid] > 0) { correction[uid] = (correction[uid] || 0) + 1; notes.push(row); }
        else skipped.push({ ...row, why: uid <= 1 ? 'гость/удалённый — в базе не считался' : 'в базе у автора в этой теме 0' });
      } else if (text.length < SHORT_TEXT * 2 || (text.length < SHORT_TEXT && html.length < SHORT_HTML * 3)) review.push(row);
    }
  }
} catch (e) {
  console.error(e instanceof BudgetExhausted ? `Исчерпан лимит запросов (${MAX_REQUESTS}) или времени — увеличьте max_requests и запустите снова` : e.message);
  process.exit(1);
}

const sorted = Object.fromEntries(Object.keys(correction).sort((a, b) => a - b).map((k) => [k, correction[k]]));
const total = notes.length;
const lines = [];
lines.push(`База на ${CUTOFF_DATE}. Проверено последних постов: ${topics.length}, запросов: ${requestsUsed}.`);
lines.push(`Пометка = последний пост короче ${SHORT_TEXT} символов текста и ${SHORT_HTML} с разметкой, или фраза «игрок удалён, в архив».`);
lines.push(`Уже исключено базой («нет игры больше месяца»): ${oldNotes}. После даты базы: ${afterCutoff}. Не найдено: ${missing}.`);
lines.push('');
lines.push(`Новые пометки к вычитанию: ${total}, игроков: ${Object.keys(sorted).length}`);
lines.push('ПОПРАВКА (вставить в B7 листа «управление счетчиком»):');
lines.push(JSON.stringify(sorted));
lines.push('');
lines.push('--- Пометки, которые вычитаются ---');
for (const r of notes) lines.push(`${r.date}  ${r.name} (${r.user})  [${r.why}, ${r.len}/${r.html}]  «${r.text}»  ${r.link}`);
if (skipped.length) {
  lines.push('', '--- Подходят под правило, но не вычитаются ---');
  for (const r of skipped) lines.push(`${r.date}  ${r.name} (${r.user})  ${r.why}  «${r.text}»  ${r.link}`);
}
lines.push('', `--- Скрытый текст ([hide]), считаются игровыми, НЕ вычитаются (${hidden.length}) ---`);
for (const r of hidden) lines.push(`${r.date}  ${r.name} (${r.user})  «${r.text}»  ${r.link}`);
lines.push('', `--- Посмотреть: чуть длиннее порога, НЕ вычитаются (текст < ${SHORT_TEXT * 2} или много разметки) (${review.length}) ---`);
for (const r of review) lines.push(`${r.date}  ${r.name} (${r.user})  [${r.len}/${r.html}]  «${r.text}»  ${r.link}`);
// Новая база: суммы по тем же темам, что и baseline.json, минус найденные пометки.
const baseTotals = {};
for (const t of Object.values(progress.topics)) for (const [u, n] of Object.entries(t.c || {})) baseTotals[u] = (baseTotals[u] || 0) + n;
const fixed = {};
for (const u of Object.keys(baseTotals).sort((a, b) => a - b)) {
  const n = baseTotals[u] - (sorted[u] || 0);
  if (n < 0) throw new Error('Поправка больше базы у игрока ' + u);
  if (n > 0) fixed[u] = n;
}
const sum = (o) => Object.values(o).reduce((a, b) => a + b, 0);
const newBase = { version: 1, baseline_date: CUTOFF_DATE, cutoff, pending: 0, totals: fixed };
fs.writeFileSync(path.join(DATA_DIR, 'baseline-fixed.json'), JSON.stringify(newBase));
lines.push('', `--- НОВАЯ БАЗА: было постов ${sum(baseTotals)}, стало ${sum(fixed)} (−${total}); игроков ${Object.keys(fixed).length} ---`);
lines.push('Только totals (для ячейки B строки BASELINE):');
lines.push(JSON.stringify(fixed));
const report = lines.join('\n');
console.log(report);
fs.writeFileSync(path.join(DATA_DIR, 'notes-report.txt'), report + '\n');
fs.writeFileSync(path.join(DATA_DIR, 'notes-correction.json'), JSON.stringify({ cutoff_date: CUTOFF_DATE, correction: sorted, notes, skipped, review }, null, 1));
