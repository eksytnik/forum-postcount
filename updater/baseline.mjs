import fs from 'node:fs';
import path from 'node:path';

const env = process.env;
const FORUM_URL = (env.FORUM_URL || '').replace(/\/+$/, '');
const LOGIN = env.FORUM_LOGIN || '';
const PASSWORD = env.FORUM_PASSWORD || '';
const FORUMS = (env.FORUMS || '19,20,21,65').split(',').map(Number);
const FULL = env.FULL === 'true';
const DATA_DIR = env.DATA_DIR || 'data';
const MAX_REQUESTS = +env.MAX_REQUESTS || 400;
const MIN_INTERVAL_MS = +env.MIN_INTERVAL_MS || 1500;
const MAX_MINUTES = +env.MAX_MINUTES || 45; // запуск заканчивается сам, не дожидаясь таймаута GitHub
const DRY_RUN = env.DRY_RUN === 'true';
const STORAGE_KEY = env.STORAGE_KEY || 'gameposts';
// Служебные пометки об архиве («нет игры больше месяца, в архив») не считаются.
const NOTE_RE = new RegExp(env.NOTE_RE || 'нет\\s+игры\\s+больше\\s+месяца', 'i');
const CHECK_UIDS = (env.CHECK_UIDS || '').split(',').filter(Boolean);
const PAGE = 100;
const OVERLAP_S = 3600; // запас по времени при чтении «свежих» тем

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
  if (!Array.isArray(json.response)) throw new StopRun(`API ${params.method}: ожидался массив`);
  return json.response;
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

const MAX_SKIP = 10000;

function checkOrder(page, forumId, dir) {
  let prev = dir === 'asc' ? -Infinity : Infinity;
  for (const t of page) {
    if (String(t.sticky) === '1') continue; // закреплённые могут стоять вне сортировки
    const d = +t.last_post_date;
    if (dir === 'asc' ? d < prev : d > prev) {
      throw new StopRun(`Раздел ${forumId}: темы пришли не по дате последнего поста (${dir}).`);
    }
    prev = d;
  }
}

async function listTopics(forumId) {
  const seen = new Map();
  const params = { method: 'topic.get', forum_id: forumId, limit: PAGE, sort_by: 'last_post' };
  for (let skip = 0; ; skip += PAGE) {
    const page = await api({ ...params, sort_dir: 'asc', skip });
    checkOrder(page, forumId, 'asc');
    for (const t of page) seen.set(t.id, t);
    if (page.length < PAGE) return [...seen.values()]; // раздел прочитан целиком
    if (skip + PAGE > MAX_SKIP) break;
  }
  for (let skip = 0; ; skip += PAGE) {
    const page = await api({ ...params, sort_dir: 'desc', skip });
    checkOrder(page, forumId, 'desc');
    let met = false;
    for (const t of page) {
      if (seen.has(t.id)) { if (String(t.sticky) !== '1') met = true; } else seen.set(t.id, t);
    }
    if (met || page.length < PAGE) return [...seen.values()];
    if (skip + PAGE > MAX_SKIP) throw new StopRun(`Раздел ${forumId}: больше ${2 * (MAX_SKIP + PAGE)} тем, полная проверка невозможна.`);
  }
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

// Separate, resumable migration. Existing data/state.json is read only.
const date = env.CUTOFF_DATE || '';
if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('CUTOFF_DATE: YYYY-MM-DD');
const cutoff = Date.parse(date + 'T00:00:00+03:00') / 1000;
if (!Number.isSafeInteger(cutoff) || new Date((cutoff+10800)*1000).toISOString().slice(0,10)!==date || cutoff > Date.now()/1000) throw new Error('Invalid or future cutoff');
const seedPath = path.join(DATA_DIR,'state.json');
const progressPath = path.join(DATA_DIR,'baseline-progress.json');
const output = path.join(DATA_DIR,'baseline.json');
if (fs.existsSync(output)) fs.unlinkSync(output);
const seed = JSON.parse(fs.readFileSync(seedPath,'utf8'));
if (!seed.topics || !Object.keys(seed.topics).length) throw new Error('No historical state');
const previous = fs.existsSync(progressPath) ? JSON.parse(fs.readFileSync(progressPath,'utf8')) : null;
const progress = previous?.date===date && previous?.algorithm===2 ? previous : {date, algorithm:2, topics:{}};
const validCounts = c => c && typeof c==='object' && Object.entries(c).every(([u,n])=>Number(u)>1 && Number.isSafeInteger(n) && n>=0);
const same = (a,t) => a && +a.lp===t.lp && +a.nr===t.nr && validCounts(a.c);
async function fetchTopicPosts(t) {
  const params = {method:'post.get',topic_id:t.id,fields:'id,topic_id,user_id,posted,message',sort_by:'posted',sort_dir:'desc',limit:PAGE};
  const posts=[], seen=new Set(); let prev=Infinity;
  for(let skip=0;;skip+=PAGE){
    if(skip>2001) throw new StopRun('Тема '+t.id+': превышен предел пагинации API');
    const page=await api({...params,skip});
    for(const p of page){
      if(String(p.topic_id)!==t.id || !Number.isSafeInteger(+p.id) || +p.id<=0 || !Number.isSafeInteger(+p.posted) || +p.posted<=0 || +p.posted>prev || p.user_id==null || p.user_id==='' || !Number.isSafeInteger(+p.user_id) || typeof p.message!=='string' || seen.has(String(p.id))) throw new StopRun('Некорректные или повторные посты темы '+t.id);
      prev=+p.posted;seen.add(String(p.id));posts.push(p);
    }
    if(page.length<PAGE) break;
  }
  if(!posts.length) throw new StopRun('Пустая тема '+t.id+'; проверьте доступ/удаление');
  return posts;
}
async function readTopic(t) {
  let posts=await fetchTopicPosts(t);
  const maxId=Math.max(...posts.map(p=>+p.id));
  if(posts.length!==t.nr+1 || maxId!==t.lp){
    // Не верим ни старому num_replies, ни одному неполному ответу.
    // Повторный полный обход должен вернуть те же посты и их значимые поля.
    console.warn('Тема '+t.id+': метаданные '+(t.nr+1)+'/'+t.lp+', фактически '+posts.length+'/'+maxId+'; контрольное чтение');
    const again=await fetchTopicPosts(t);
    const fingerprint=list=>JSON.stringify(list.slice().sort((a,b)=>+a.id-+b.id).map(p=>[+p.id,+p.posted,+p.user_id,NOTE_RE.test(plainText(p.message))]));
    if(fingerprint(posts)!==fingerprint(again)) throw new StopRun('Тема '+t.id+' меняется при чтении; повторите запуск');
    posts=again;
    console.warn('Тема '+t.id+': устойчивое расхождение, принят фактический состав постов');
  }
  const first=Math.min(...posts.map(p=>+p.id)); const c={};
  for(const p of posts){
    if(+p.id===first || +p.user_id<=1 || +p.posted>=cutoff || NOTE_RE.test(plainText(p.message))) continue;
    c[p.user_id]=(c[p.user_id]||0)+1;
  }
  return {...t,c};
}
let complete=false; let reason='';
try{
  await login();
  const listed={}; const sizes={};
  for(const f of FORUMS){
    const topics=await listTopics(f); sizes[f]=topics.length;
    if(!sizes[f]) throw new StopRun('Нет доступа к разделу '+f);
    for(const t of topics){
      if(!Number.isSafeInteger(+t.last_post_date) || +t.last_post_date<=0 || !Number.isSafeInteger(+t.last_post_id) || !Number.isSafeInteger(+t.num_replies) || +t.num_replies<0) throw new StopRun('Некорректная мета темы '+t.id);
      if(listed[t.id]) throw new StopRun('Тема '+t.id+' повторилась в двух разделах');
      listed[t.id]={id:String(t.id), f, lp:+t.last_post_id, nr:+t.num_replies, last:+t.last_post_date};
    }
  }
  const oldTotal=Object.keys(seed.topics).length;
  if(oldTotal>50 && Object.keys(listed).length<oldTotal*.95) throw new StopRun('Слишком много тем пропало; проверьте доступ');
  for(const tid of Object.keys(progress.topics)) if(!listed[tid]) delete progress.topics[tid];
  for(const t of Object.values(listed)){
    const done=progress.topics[t.id], old=seed.topics[t.id];
    if(same(done,t) && done.last===t.last) continue;
    delete progress.topics[t.id];
    if(t.last<cutoff && same(old,t) && old.ok && +old.nc===t.lp) progress.topics[t.id]={...t,c:old.c};
  }
  const queue=Object.values(listed).filter(t=>!progress.topics[t.id]);
  console.log('Тем всего: '+Object.keys(listed).length+', требуется перечитать: '+queue.length);
  for(const t of queue) progress.topics[t.id]=await readTopic(t);
  complete=true;
}catch(e){reason=e instanceof BudgetExhausted ? 'Исчерпан лимит запросов/времени' : e.message;console.warn(reason);}
fs.mkdirSync(DATA_DIR,{recursive:true});
fs.writeFileSync(progressPath,JSON.stringify(progress));
if(complete){
  const totals={};
  for(const t of Object.values(progress.topics)) for(const [u,n] of Object.entries(t.c)) totals[u]=(totals[u]||0)+n;
  fs.writeFileSync(output,JSON.stringify({version:1,baseline_date:date,cutoff,pending:0,totals}));
  console.log('Готов baseline.json, пользователей: '+Object.keys(totals).length);
}else {console.warn('База не готова, прогресс сохранён. Повторите с той же датой. '+reason);process.exitCode=1;}
