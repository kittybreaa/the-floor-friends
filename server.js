require('dotenv').config();
const express = require('express');
const http = require('http');
const path = require('path');
const { Server } = require('socket.io');
const crypto = require('crypto');
const fs = require('fs');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 5e6 });
app.use(express.json({ limit: '2mb' }));

app.get('/', (_req, res) => res.sendFile(path.join(__dirname, 'index.html')));
app.get('/sample-pack.json', (_req, res) => res.sendFile(path.join(__dirname, 'sample-pack.json')));

// --- Галерея паков ---
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const IMG_DIR = path.join(DATA_DIR, 'images');
const PACKS_FILE = path.join(DATA_DIR, 'packs.json');
fs.mkdirSync(IMG_DIR, { recursive: true });
let packs = [], db = null, imageBytes = 0;

async function initStorage() {
  if (process.env.MONGODB_URI) {
    const { MongoClient } = require('mongodb');
    const client = new MongoClient(process.env.MONGODB_URI.trim());
    await client.connect();
    db = client.db('thefloor');
    packs = (await db.collection('packs').find().sort({ created: 1 }).toArray()).map(({ _id, ...p }) => p);
    const [total] = await db.collection('images').aggregate([{ $group: { _id: null, bytes: { $sum: '$size' } } }]).toArray();
    imageBytes = total?.bytes || 0;
    console.log(`Паки в MongoDB: ${packs.length}`);
    return;
  }
  console.warn('MONGODB_URI не задана: паки хранятся в файлах и на бесплатном Render пропадут.');
  try { packs = JSON.parse(fs.readFileSync(PACKS_FILE, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  imageBytes = fs.readdirSync(IMG_DIR).reduce((n, f) => n + fs.statSync(path.join(IMG_DIR, f)).size, 0);
}
function writePacksFile() { fs.writeFileSync(PACKS_FILE + '.tmp', JSON.stringify(packs)); fs.renameSync(PACKS_FILE + '.tmp', PACKS_FILE); }
async function storePack(pack) { if (db) await db.collection('packs').replaceOne({ _id: pack.id }, pack, { upsert: true }); }

async function saveJpegBuffer(body) {
  if (!body || body[0] !== 0xff || body[1] !== 0xd8) return { error: 'Это не картинка.' };
  if (body.length > 1e6) return { error: 'Картинка слишком большая.' };
  if (imageBytes + body.length > 400e6) return { error: 'На сервере закончилось место для картинок.' };
  const file = crypto.createHash('sha1').update(body).digest('hex') + '.jpg';
  const full = path.join(IMG_DIR, file);
  if (db) {
    const r = await db.collection('images').updateOne({ _id: file }, { $setOnInsert: { data: body, size: body.length } }, { upsert: true });
    if (r.upsertedCount) imageBytes += body.length;
  } else if (!fs.existsSync(full)) {
    imageBytes += body.length;
  }
  fs.writeFileSync(full, body);
  return { url: '/packimg/' + file };
}

app.get('/packimg/:id', async (req, res) => {
  const file = String(req.params.id);
  if (!/^[a-f0-9]+\.jpg$/.test(file)) return res.sendStatus(404);
  const full = path.join(IMG_DIR, file);
  try {
    if (!fs.existsSync(full)) {
      const doc = db && await db.collection('images').findOne({ _id: file });
      if (!doc) return res.sendStatus(404);
      fs.writeFileSync(full, Buffer.from(doc.data.buffer));
    }
    res.set('Cache-Control', 'public, max-age=86400');
    res.set('X-Content-Type-Options', 'nosniff');
    res.type('image/jpeg').send(fs.readFileSync(full));
  } catch (e) { console.error(e); res.sendStatus(500); }
});

const text = (v, n) => String(v || '').trim().slice(0, n);
function cleanPack(body) {
  const items = (Array.isArray(body?.items) ? body.items : []).slice(0, 1000)
    .map(x => ({ category: text(x?.category, 60), answer: text(x?.answer, 100), image: text(x?.image, 1000) }))
    .filter(x => x.category && x.answer && (x.image.startsWith('https://') || /^\/packimg\/[a-f0-9]+\.jpg$/.test(x.image)));
  const name = text(body?.name, 80), author = text(body?.author, 30) || 'Аноним';
  if (!name) return { error: 'Дай паку название.' };
  if (items.length < 2) return { error: 'Нужно минимум 2 слова с картинками.' };
  if (new Set(items.map(x => x.category)).size > 12) return { error: 'Максимум 12 категорий.' };
  return { pack: { name, author, items } };
}

app.post('/api/upload', async (req, res) => {
  const match = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(String(req.body?.data || ''));
  const body = match && Buffer.from(match[1], 'base64');
  try {
    const saved = await saveJpegBuffer(body);
    if (saved.error) return res.status(400).json({ error: saved.error });
    res.json({ url: saved.url });
  } catch (e) { console.error(e); res.status(502).json({ error: 'Не удалось сохранить картинку.' }); }
});

app.post('/api/cache-image', async (req, res) => {
  const raw = String(req.body?.url || '').trim();
  if (/^\/packimg\/[a-f0-9]+\.jpg$/.test(raw)) return res.json({ url: raw });
  if (!/^https:\/\//i.test(raw)) return res.status(400).json({ error: 'Нужна ссылка https://' });
  try {
    const r = await fetchWithTimeout(raw, {}, 12000);
    if (!r.ok) return res.status(502).json({ error: 'Не удалось скачать картинку.' });
    const buf = Buffer.from(await r.arrayBuffer());
    const saved = await saveJpegBuffer(buf);
    if (saved.error) return res.json({ url: raw });
    res.json({ url: saved.url });
  } catch {
    res.json({ url: raw });
  }
});

app.get('/api/packs', (_req, res) => res.json({ packs: packs.map(p => ({ id: p.id, name: p.name, author: p.author, words: p.items.length, categories: [...new Set(p.items.map(x => x.category))] })).reverse() }));
app.get('/api/packs/:id', (req, res) => { const p = packs.find(x => x.id === req.params.id); if (!p) return res.status(404).json({ error: 'Пак не найден.' }); res.json({ id: p.id, name: p.name, author: p.author, items: p.items }); });

app.post('/api/packs', async (req, res) => {
  const { pack, error } = cleanPack(req.body); if (error) return res.status(400).json({ error });
  const old = packs.find(x => x.id === req.body.id && x.key === req.body.key);
  if (!old && packs.length >= 500) return res.status(507).json({ error: 'Галерея заполнена.' });
  const saved = old ? { ...old, ...pack } : { id: crypto.randomBytes(8).toString('hex'), key: crypto.randomBytes(16).toString('hex'), created: Date.now(), ...pack };
  try {
    await storePack(saved);
    const i = packs.findIndex(x => x.id === saved.id); if (i < 0) packs.push(saved); else packs[i] = saved;
    if (!db) writePacksFile();
    res.json({ id: saved.id, key: saved.key });
  } catch (e) { console.error(e); res.status(502).json({ error: 'Не удалось сохранить пак.' }); }
});

app.delete('/api/packs/:id', async (req, res) => {
  const found = packs.find(x => x.id === req.params.id && x.key === req.body?.key);
  if (!found) return res.status(403).json({ error: 'Удалить пак может только его автор.' });
  try {
    if (db) await db.collection('packs').deleteOne({ _id: found.id });
    packs = packs.filter(x => x !== found); if (!db) writePacksFile();
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(502).json({ error: 'Не удалось удалить пак.' }); }
});

const rooms = new Map();
const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function makeCode() { let c; do { c = Array.from({ length: 5 }, () => alphabet[crypto.randomInt(alphabet.length)]).join(''); } while (rooms.has(c)); return c; }
function players(room) { return [...room.players.values()].map(p => ({ id: p.id, name: p.name, isHost: p.id === room.hostId, online: p.online !== false })); }
const RECONNECT_GRACE_MS = 120000;

function stopClock(room) { clearTimeout(room.passTimer); room.passing = false; if (room.clock) { clearInterval(room.clock); room.clock = null; } }
function settleActive(room) {
  if (!room.activeId || !room.turnStartedAt) return;
  const elapsed = Date.now() - room.turnStartedAt;
  room.remaining[room.activeId] = Math.max(0, room.remaining[room.activeId] - elapsed);
  room.turnStartedAt = null;
}
function startClockInterval(room) {
  if (room.clock) clearInterval(room.clock);
  room.clock = setInterval(() => {
    if (room.status !== 'playing' || room.paused || !room.activeId || !room.turnStartedAt) return;
    const left = room.remaining[room.activeId] - (Date.now() - room.turnStartedAt);
    if (left <= 0) { room.remaining[room.activeId] = 0; finish(room, room.activeId); }
    else io.to(room.code).emit('timer:tick', { activeId: room.activeId, remaining: { ...room.remaining, [room.activeId]: left } });
  }, 100);
}
function reconnectPlayer(room, oldId, socket) {
  const player = room.players.get(oldId); if (!player) return false;
  clearTimeout(player.disconnectTimer);
  room.players.delete(oldId);
  player.id = socket.id; player.online = true; player.disconnectTimer = null;
  room.players.set(socket.id, player);
  if (room.hostId === oldId) room.hostId = socket.id;
  room.duel = room.duel.map(id => id === oldId ? socket.id : id);
  if (room.activeId === oldId) room.activeId = socket.id;
  if (Object.prototype.hasOwnProperty.call(room.remaining || {}, oldId)) { room.remaining[socket.id] = room.remaining[oldId]; delete room.remaining[oldId]; }
  for (const key of ['wins', 'played']) if (room[key]?.[oldId] !== undefined) { room[key][socket.id] = room[key][oldId]; delete room[key][oldId]; }
  if (room.names?.[oldId]) { room.names[socket.id] = room.names[oldId]; delete room.names[oldId]; }
  socket.join(room.code);
  if (room.status === 'playing' && room.activeId === socket.id && !room.turnStartedAt && !room.paused) startTurn(room, socket.id, `Ход игрока ${player.name} — снова в игре!`);
  else emitRoom(room);
  return true;
}
function publicRoom(room) {
  const now = Date.now();
  let remaining = { ...room.remaining };
  if (room.status === 'playing' && !room.paused && room.activeId && room.turnStartedAt) {
    remaining[room.activeId] = Math.max(0, remaining[room.activeId] - (now - room.turnStartedAt));
  }
  return {
    code: room.code, name: room.name, visibility: room.visibility, paused: !!room.paused,
    hostId: room.hostId, players: players(room), categories: room.categories, status: room.status,
    passing: !!room.passing, category: room.category || '', round: (room.round || 0) + 1, totalRounds: room.rounds?.length || 0,
    scores: candidatesOf(room).map(id => ({ name: nameOf(room, id), wins: room.wins?.[id] || 0 })),
    credits: room.status === 'finished' ? room.credits || [] : [],
    playerMode: room.playerMode || 'auto',
    candidates: candidatesOf(room).map(id => ({ id, name: nameOf(room, id) })),
    imageIndex: room.imageIndex, winnerId: room.winnerId || null, loserId: room.loserId || null,
    deck: room.deck.map((x, i) => ({ id: x.id, category: x.category, image: x.image, ...(room.status === 'finished' ? { photographer: x.photographer, photoLink: x.photoLink, source: x.source } : {}), order: i + 1 })),
    duel: room.duel, activeId: room.activeId, remaining, passPenaltyMs: 3000, message: room.message
  };
}
function emitRoom(room) {
  io.to(room.code).emit('room:update', publicRoom(room));
  if (room.hostId) {
    const current = room.deck[room.imageIndex];
    io.to(room.hostId).emit('host:answer', { answer: current?.answer || null, imageIndex: room.imageIndex, status: room.status });
  }
}
function nameOf(room, id) { return room.players.get(id)?.name || room.names?.[id] || '—'; }
function candidatesOf(room) { return [...room.players.keys()].filter(id => id !== room.hostId); }

function prepareDuel(room, previous = '') {
  stopClock(room); room.paused = false;
  const ids = candidatesOf(room);
  if (ids.length < 2) { room.status = 'finished'; room.message = `${previous} Осталось меньше двух игроков.`; emitRoom(room); return; }
  if (room.playerMode === 'manual' && !room.nextDuel) {
    room.duel = []; room.status = 'selecting'; room.category = room.rounds[room.round];
    room.deck = room.allDeck.filter(x => x.category === room.category);
    room.imageIndex = 0; room.remaining = {}; room.activeId = null; room.turnStartedAt = null;
    room.message = previous || 'Ведущий выбирает игроков для раунда.'; emitRoom(room); return;
  }
  if (room.nextDuel) { room.duel = room.nextDuel; room.nextDuel = null; }
  else {
    const order = ids.map(id => ({ id, played: room.played[id] || 0, r: Math.random() })).sort((a, b) => a.played - b.played || a.r - b.r);
    room.duel = [order[0].id, order[1].id];
  }
  room.category = room.rounds[room.round];
  room.deck = room.allDeck.filter(x => x.category === room.category);
  room.imageIndex = 0; room.remaining = { [room.duel[0]]: 60000, [room.duel[1]]: 60000 };
  room.activeId = null; room.turnStartedAt = null; room.status = 'ready'; room.message = previous; emitRoom(room);
}
function endDuel(room, winnerId, msg) {
  stopClock(room); room.paused = false; room.activeId = null; room.turnStartedAt = null;
  room.winnerId = winnerId; room.loserId = room.duel.find(id => id !== winnerId);
  room.wins[winnerId] = (room.wins[winnerId] || 0) + 1;
  for (const id of room.duel) room.played[id] = (room.played[id] || 0) + 1;
  room.credits.push(...room.deck.slice(0, room.imageIndex + 1).map(x => ({ photographer: x.photographer, photoLink: x.photoLink, source: x.source })));
  const message = `${msg} Победитель дуэли: ${nameOf(room, winnerId)}!`;
  if (room.round + 1 < room.rounds.length) { room.round++; prepareDuel(room, message); return; }
  room.status = 'finished'; room.message = message; emitRoom(room);
}
function finish(room, loserId) { endDuel(room, room.duel.find(id => id !== loserId), `Время игрока ${nameOf(room, loserId)} закончилось.`); }
function startTurn(room, id, message) { room.activeId = id; room.turnStartedAt = Date.now(); room.message = message || `Ход игрока ${room.players.get(id)?.name || ''}`; emitRoom(room); }
function reveal(room, kind) { io.to(room.code).emit('reveal', { kind, answer: room.deck[room.imageIndex]?.answer || '' }); }
function endByDeck(room) { const [a, b] = room.duel; endDuel(room, room.remaining[a] >= room.remaining[b] ? a : b, 'Картинки категории закончились.'); }
function switchAfterAction(room, message) {
  const old = room.activeId; settleActive(room);
  if (room.remaining[old] <= 0) { finish(room, old); return; }
  const next = room.duel.find(id => id !== old);
  if (room.remaining[next] <= 0) { finish(room, next); return; }
  room.imageIndex++;
  if (room.imageIndex >= room.deck.length) { endByDeck(room); return; }
  startTurn(room, next, message);
}

const CATEGORY_ITEMS = {
  'овощи и фрукты': [['Банан','banana'],['Яблоко','apple'],['Огурец','cucumber'],['Морковь','carrot'],['Помидор','tomato'],['Апельсин','orange fruit'],['Груша','pear'],['Брокколи','broccoli'],['Ананас','pineapple'],['Баклажан','eggplant'],['Авокадо','avocado'],['Артишок','artichoke'],['Романеско','romanesco broccoli']],
  'фрукты': [['Банан','banana'],['Яблоко','apple'],['Апельсин','orange fruit'],['Груша','pear'],['Клубника','strawberry'],['Ананас','pineapple'],['Манго','mango'],['Гранат','pomegranate'],['Питахайя','dragon fruit'],['Рамбутан','rambutan']],
  'овощи': [['Огурец','cucumber'],['Морковь','carrot'],['Помидор','tomato'],['Брокколи','broccoli'],['Перец','bell pepper'],['Баклажан','eggplant'],['Цветная капуста','cauliflower'],['Артишок','artichoke'],['Романеско','romanesco broccoli']],
  'инструменты': [['Молоток','hammer tool'],['Отвёртка','screwdriver'],['Плоскогубцы','pliers'],['Дрель','power drill'],['Циркулярная пила','circular saw'],['Шлифовальная машинка','angle grinder'],['Рубанок','hand planer'],['Торцовочная пила','miter saw']],
  'животные': [['Кошка','cat'],['Собака','dog'],['Лошадь','horse'],['Жираф','giraffe'],['Енот','raccoon'],['Капибара','capybara'],['Аксолотль','axolotl'],['Утконос','platypus']],
  'транспорт': [['Машина','car'],['Автобус','bus'],['Велосипед','bicycle'],['Мотоцикл','motorcycle'],['Трактор','tractor'],['Экскаватор','excavator'],['Трамвай','tram'],['Монорельс','monorail']],
  'музыкальные инструменты': [['Гитара','guitar'],['Барабан','drum'],['Скрипка','violin'],['Труба','trumpet'],['Арфа','harp'],['Саксофон','saxophone'],['Аккордеон','accordion'],['Диджериду','didgeridoo']],
  'профессии': [['Врач','doctor'],['Пожарный','firefighter'],['Повар','chef'],['Строитель','construction worker'],['Полицейский','police officer'],['Парикмахер','hairdresser'],['Пилот','airline pilot'],['Ветеринар','veterinarian'],['Фотограф','photographer'],['Учитель','teacher'],['Пекарь','baker'],['Садовник','gardener'],['Сварщик','welder'],['Архитектор','architect']],
  'цветы': [['Роза','rose flower'],['Тюльпан','tulip'],['Подсолнух','sunflower'],['Орхидея','orchid'],['Ромашка','daisy'],['Пион','peony'],['Ирис','iris flower'],['Лотос','lotus flower']],
  'мебель': [['Стул','chair'],['Стол','table'],['Диван','sofa'],['Кресло','armchair'],['Шкаф','wardrobe'],['Книжная полка','bookshelf'],['Комод','dresser'],['Письменный стол','desk']],
  'посуда': [['Тарелка','plate'],['Чашка','cup'],['Стакан','drinking glass'],['Вилка','fork'],['Ложка','spoon'],['Чайник','teapot'],['Кастрюля','cooking pot'],['Сковорода','frying pan']],
  'одежда': [['Футболка','t-shirt'],['Джинсы','jeans'],['Куртка','jacket'],['Пальто','coat'],['Кроссовки','sneakers'],['Шляпа','hat'],['Шарф','scarf'],['Перчатки','gloves']],
  'бытовая техника': [['Тостер','toaster'],['Пылесос','vacuum cleaner'],['Микроволновка','microwave oven'],['Холодильник','refrigerator'],['Стиральная машина','washing machine'],['Фен','hair dryer'],['Кофемашина','coffee machine'],['Блендер','blender']],
  'школьные принадлежности': [['Карандаш','pencil'],['Ручка','ballpoint pen'],['Ластик','eraser'],['Линейка','ruler'],['Ножницы','scissors'],['Рюкзак','school backpack'],['Точилка','pencil sharpener'],['Циркуль','compass school tool']],
  'спорт': [['Футбольный мяч','soccer ball'],['Баскетбольный мяч','basketball'],['Теннисная ракетка','tennis racket'],['Волейбольный мяч','volleyball'],['Ракетка для бадминтона','badminton racket'],['Скейтборд','skateboard'],['Лыжи','skis'],['Клюшка','ice hockey stick'],['Гантель','dumbbell']],
  'сериалы': [['Во все тяжкие','Breaking Bad television series'],['Друзья','Friends sitcom television series'],['Игра престолов','Game of Thrones television series'],['Очень странные дела','Stranger Things television series'],['Шерлок','Sherlock BBC television series'],['Офис','The Office US television series'],['Доктор Хаус','House M.D. television series'],['Ход королевы','The Queens Gambit television miniseries'],['Бумажный дом','Money Heist television series'],['Уэнсдэй','Wednesday Netflix television series'],['Игра в кальмара','Squid Game television series'],['Симпсоны','The Simpsons television series'],['Теория большого взрыва','The Big Bang Theory television series'],['Чернобыль','Chernobyl HBO miniseries'],['Корона','The Crown television series'],['Мандалорец','The Mandalorian television series'],['Остаться в живых','Lost television series'],['Доктор Кто','Doctor Who television series'],['Пацаны','The Boys television series']]
};
function getItems(category) {
  const key = category.toLocaleLowerCase('ru').replace(/ё/g, 'е').trim();
  const normalized = Object.keys(CATEGORY_ITEMS).find(k => k.replace(/ё/g, 'е') === key);
  return normalized ? CATEGORY_ITEMS[normalized] : null;
}
function stripHtml(v = '') { return String(v).replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&#160;/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim(); }
function metaValue(meta, key) { return stripHtml(meta?.[key]?.value || ''); }
const USER_AGENT = `TheFloorFriends/3.2 (${process.env.CONTACT || 'https://github.com/'})`;
const sleep = ms => new Promise(r => setTimeout(r, ms));
let queue = Promise.resolve();
function fetchWithTimeout(url, options = {}, ms = 12000) {
  const run = async () => {
    for (let attempt = 0; ; attempt++) {
      await sleep(250);
      const res = await fetch(url, { ...options, signal: AbortSignal.timeout(ms), headers: { 'User-Agent': USER_AGENT, ...(options.headers || {}) } });
      if (res.status !== 429 || attempt >= 2) return res;
      const wait = Number(res.headers.get('retry-after')) || 3 * (attempt + 1);
      await sleep(Math.min(wait, 15) * 1000);
    }
  };
  const result = queue.then(run);
  queue = result.catch(() => {});
  return result;
}
function normalizeRu(v = '') { return String(v).toLocaleLowerCase('ru').replace(/ё/g, 'е').replace(/[^\p{L}\p{N}]+/gu, ' ').trim(); }
const pexelsCache = new Map();
async function searchPexels(answer, searchTerm, category, exclude) {
  if (!process.env.PEXELS_KEY || /сериал/i.test(category)) return [];
  let query = searchTerm || answer;
  if (/[а-яё]/i.test(query)) {
    const pair = Object.values(CATEGORY_ITEMS).flat().find(([ru]) => normalizeRu(ru) === normalizeRu(answer));
    if (pair) query = pair[1];
  }
  let photos = pexelsCache.get(query);
  if (!photos) {
    const url = new URL('https://api.pexels.com/v1/search');
    url.search = new URLSearchParams({ query, locale: /[а-яё]/i.test(query) ? 'ru-RU' : 'en-US', per_page: '10' });
    const res = await fetchWithTimeout(url, { headers: { Authorization: process.env.PEXELS_KEY.trim() } });
    if (!res.ok) throw new Error(`Pexels: HTTP ${res.status}`);
    photos = (await res.json()).photos || [];
    pexelsCache.set(query, photos);
  }
  return photos.map(p => ({ id: `pexels-${p.id}`, category, answer, searchTerm, image: p.src.large, photographer: p.photographer, photographerLink: p.photographer_url, photoLink: p.url, license: 'Pexels License', licenseLink: 'https://www.pexels.com/license/', source: 'Pexels', title: p.alt })).filter(x => !exclude.has(x.id));
}
async function searchWikipedia(lang, term, answer, searchTerm, category, exclude) {
  const api = `https://${lang}.wikipedia.org/w/api.php`;
  const url = new URL(api);
  url.search = new URLSearchParams({ action: 'query', format: 'json', generator: 'search', gsrsearch: term, gsrnamespace: '0', gsrlimit: '5', prop: 'pageimages|info', piprop: 'thumbnail|name', pithumbsize: '960', pilimit: '5', inprop: 'url' });
  const res = await fetchWithTimeout(url);
  if (!res.ok) throw new Error(`Википедия (${lang}): HTTP ${res.status}`);
  const data = await res.json();
  const exact = p => normalizeRu(p.title) === normalizeRu(term) ? 0 : 1;
  const found = Object.values(data.query?.pages || {}).sort((a, b) => exact(a) - exact(b) || a.index - b.index).filter(p => p.thumbnail && p.pageimage && !/\.svg$/i.test(p.pageimage)).map(p => {
    const fileUrl = `${api.replace('/w/api.php', '')}/wiki/File:${encodeURIComponent(p.pageimage)}`;
    return { id: `${lang}wiki-${p.pageid}`, category, answer, searchTerm, image: p.thumbnail.source, fileName: p.pageimage, photographer: 'Автор указан на странице файла', photographerLink: fileUrl, photoLink: fileUrl, license: 'Проверь на странице файла', licenseLink: fileUrl, source: 'Википедия', title: p.title, articleUrl: p.fullurl };
  }).filter(x => !exclude.has(x.id));
  if (!found.length) return [];
  const first = found[0];
  try {
    const metaUrl = new URL(api);
    metaUrl.search = new URLSearchParams({ action: 'query', format: 'json', titles: `File:${first.fileName}`, prop: 'imageinfo', iiprop: 'extmetadata' });
    const mr = await fetchWithTimeout(metaUrl, {}, 8000);
    if (mr.ok) {
      const meta = Object.values((await mr.json()).query?.pages || {})[0]?.imageinfo?.[0]?.extmetadata || {};
      first.photographer = metaValue(meta, 'Artist') || first.photographer;
      first.license = metaValue(meta, 'LicenseShortName') || first.license;
    }
  } catch {}
  return found.map(({ fileName, ...x }) => x);
}
const REJECT = /(?<![\p{L}\p{N}])(map|地图|карта|diagram|схема|logo|логотип|flag|флаг|poster|плакат|screenshot|скриншот|icon|иконка|drawing|рисунок|illustration|иллюстрация|chart|график)(?![\p{L}\p{N}])/iu;
const words = v => normalizeRu(v).split(' ').filter(Boolean);
async function searchCommons(searchTerm, answer, category, exclude = new Set()) {
  const url = new URL('https://commons.wikimedia.org/w/api.php');
  url.searchParams.set('action', 'query'); url.searchParams.set('generator', 'search'); url.searchParams.set('gsrsearch', `filetype:bitmap ${searchTerm}`);
  url.searchParams.set('gsrnamespace', '6'); url.searchParams.set('gsrlimit', '18'); url.searchParams.set('prop', 'imageinfo|categories');
  url.searchParams.set('iiprop', 'url|extmetadata'); url.searchParams.set('iiurlwidth', '960'); url.searchParams.set('cllimit', '10'); url.searchParams.set('format', 'json'); url.searchParams.set('origin', '*');
  const res = await fetchWithTimeout(url); if (!res.ok) throw new Error(`Wikimedia Commons: HTTP ${res.status}`);
  const pages = Object.values((await res.json()).query?.pages || {}).sort((a, b) => a.index - b.index);
  const generic = new Set(['tool', 'fruit', 'flower', 'worker', 'machine', 'school', 'equipment', 'object']);
  const tokens = words(searchTerm).filter(t => t.length > 2 && !generic.has(t));
  return pages.map(page => {
    const info = page.imageinfo?.[0]; if (!info?.thumburl && !info?.url) return null;
    const meta = info.extmetadata || {};
    const title = page.title.replace(/^File:/, '').replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim();
    const titleWords = words(title);
    const titleMatch = tokens.length ? tokens.every(t => titleWords.some(w => w === t || w === t + 's' || w === t + 'es')) : normalizeRu(title).includes(normalizeRu(searchTerm));
    const matched = titleMatch && !REJECT.test(title + ' ' + page.categories?.map(c => c.title).join(' '));
    const filePage = info.descriptionurl || `https://commons.wikimedia.org/wiki/${encodeURIComponent(page.title.replace(/ /g, '_'))}`;
    return { id: `commons-${page.pageid}`, category, answer, searchTerm, image: info.thumburl || info.url, photographer: metaValue(meta, 'Artist') || metaValue(meta, 'Credit') || 'Автор указан в источнике', photographerLink: filePage, photoLink: filePage, license: metaValue(meta, 'LicenseShortName') || 'Условия указаны на странице файла', licenseLink: metaValue(meta, 'LicenseUrl') || filePage, source: 'Wikimedia Commons', match: matched, title };
  }).filter(x => x && !exclude.has(x.id) && x.match).slice(0, 5);
}
async function searchOpenverse(searchTerm, answer, category, exclude = new Set()) {
  const url = new URL('https://api.openverse.org/v1/images/');
  url.searchParams.set('q', searchTerm); url.searchParams.set('page_size', '20'); url.searchParams.set('mature', 'false');
  const res = await fetchWithTimeout(url, {}, 10000); if (!res.ok) throw new Error(`Openverse: HTTP ${res.status}`);
  const tokens = words(searchTerm).filter(t => t.length > 2 && !['tool', 'fruit', 'flower', 'worker', 'machine', 'school', 'equipment', 'object'].includes(t));
  return ((await res.json()).results || []).map(item => ({
    id: `openverse-${item.id}`, category, answer, searchTerm, image: item.thumbnail || item.url, photographer: item.creator || 'Автор не указан', photographerLink: item.creator_url || item.foreign_landing_url, photoLink: item.foreign_landing_url || item.detail_url, license: item.license || 'Лицензия не указана', licenseLink: item.license_url || item.foreign_landing_url, source: 'Openverse', match: true, title: item.title, searchText: [item.title, ...(item.tags || []).map(t => t.name)].join(' ')
  })).filter(x => x.image && !exclude.has(x.id) && !REJECT.test(x.searchText) && tokens.every(t => normalizeRu(x.searchText).includes(t))).slice(0, 5);
}
async function searchForItem(answer, searchTerm, category, exclude = new Set(), all = false) {
  const errors = [];
  const pair = /[а-яё]/i.test(searchTerm) && Object.values(CATEGORY_ITEMS).flat().find(([ru]) => normalizeRu(ru) === normalizeRu(answer));
  if (pair) searchTerm = pair[1];
  const isRu = /[а-яё]/i.test(searchTerm);
  const sources = [
    () => searchPexels(answer, searchTerm, category, exclude),
    ...(isRu ? [] : [() => searchWikipedia('en', searchTerm, answer, searchTerm, category, exclude)]),
    () => searchWikipedia('ru', isRu ? searchTerm : answer, answer, searchTerm, category, exclude),
    () => searchCommons(searchTerm, answer, category, exclude),
    () => searchOpenverse(searchTerm, answer, category, exclude)
  ];
  if (all) {
    const lists = await Promise.all(sources.map(s => s().catch(e => { errors.push(e.message); return []; })));
    const seen = new Set();
    return { images: lists.flatMap(list => list.slice(0, 4)).filter(x => !seen.has(x.image) && seen.add(x.image)), errors };
  }
  for (const s of sources) {
    try { const images = await s(); if (images.length) return { images, errors }; }
    catch (e) { errors.push(e.message); }
  }
  return { images: [], errors };
}

app.get('/api/images', async (req, res) => {
  const category = String(req.query.q || '').trim().slice(0, 100);
  if (!category) return res.status(400).json({ error: 'Укажи категорию для поиска.' });
  const items = getItems(category);
  if (!items) return res.status(400).json({ error: `Для категории «${category}» пока нет готового списка.` });
  try {
    const images = [];
    for (let offset = 0; offset < items.length; offset += 3) {
      const batch = await Promise.all(items.slice(offset, offset + 3).map(async ([answer, searchTerm], j) => {
        const { images: results } = await searchForItem(answer, searchTerm, category);
        return results.length ? { ...results[0], difficulty: offset + j + 1 } : null;
      }));
      images.push(...batch.filter(Boolean));
    }
    const unique = images.filter((item, idx, self) => self.findIndex(o => o.image === item.image) === idx);
    res.json({ images: unique, requested: items.length, found: unique.length });
  } catch (e) { console.error(e); res.status(502).json({ error: 'Не удалось получить фотографии.' }); }
});

app.post('/api/pack-images', async (req, res) => {
  const raw = Array.isArray(req.body?.items) ? req.body.items : [];
  const items = raw.slice(0, 20).map(x => ({ category: String(x?.category || 'Пак').trim().slice(0, 60), answer: String(x?.answer || '').trim().slice(0, 100), searchTerm: String(x?.searchTerm || x?.answer || '').trim().slice(0, 120) })).filter(x => x.answer && x.searchTerm);
  if (!items.length) return res.status(400).json({ error: 'В паке не найдено слов для поиска.' });
  try {
    const images = [], errors = [];
    for (const [i, item] of items.entries()) {
      const found = await searchForItem(item.answer, item.searchTerm, item.category);
      if (found.images.length) images.push({ ...found.images[0], difficulty: i + 1 });
      errors.push(...found.errors);
    }
    res.json({ images, errors: [...new Set(errors)], requested: items.length, found: images.length });
  } catch (e) { console.error(e); res.status(502).json({ error: 'Не удалось найти фотографии для части пака.' }); }
});

app.post('/api/alternatives', async (req, res) => {
  const q = String(req.body?.q || '').trim().slice(0, 120), answer = String(req.body?.answer || '').trim().slice(0, 100);
  const exclude = new Set((Array.isArray(req.body?.exclude) ? req.body.exclude : []).map(String).slice(0, 100));
  if (!q || !answer) return res.status(400).json({ error: 'Не хватает данных для замены фотографии.' });
  try { res.json(await searchForItem(answer, q, String(req.body?.category || 'Замена').slice(0, 60), exclude, true)); }
  catch (e) { console.error(e); res.status(502).json({ error: 'Не удалось найти замену фотографии.' }); }
});

io.on('connection', socket => {
  socket.on('rooms:list', ({ query } = {}, cb) => {
    const q = String(query || '').trim().toLocaleLowerCase('ru');
    const list = [...rooms.values()]
      .filter(r => r.visibility === 'public')
      .filter(r => !q || r.name.toLocaleLowerCase('ru').includes(q) || r.code.toLowerCase().includes(q))
      .map(r => ({ code: r.code, name: r.name, players: r.players.size, status: r.status }));
    cb?.({ rooms: list });
  });

  socket.on('room:create', ({ name, roomName, visibility, categories, packItems, playerMode }, cb) => {
    const n = String(name || '').trim().slice(0, 20);
    const cats = [...new Set((Array.isArray(categories) ? categories : []).map(x => String(x).trim().slice(0, 60)).filter(Boolean))].slice(0, 12);
    if (!n || !cats.length) return cb?.({ error: 'Введи имя ведущего и хотя бы одну категорию.' });
    const safePack = Array.isArray(packItems) ? packItems.slice(0, 1000).map(x => ({ category: String(x.category || 'Пак').slice(0, 60), answer: String(x.answer || '').slice(0, 100), searchTerm: String(x.searchTerm || x.answer || '').slice(0, 120) })).filter(x => x.answer && x.searchTerm) : [];
    const code = makeCode(), token = crypto.randomBytes(24).toString('hex');
    const room = {
      name: String(roomName || `Комната ${n}`).trim().slice(0, 60) || `Комната ${n}`,
      visibility: visibility === 'public' ? 'public' : 'private',
      playerMode: playerMode === 'manual' ? 'manual' : 'auto',
      code, hostId: socket.id, players: new Map(), categories: cats, packItems: safePack,
      deck: [], status: 'lobby', paused: false, duel: [], imageIndex: 0, remaining: {}, activeId: null, turnStartedAt: null, clock: null, message: 'Ждём игроков'
    };
    room.players.set(socket.id, { id: socket.id, name: n, token, online: true });
    rooms.set(code, room);
    socket.join(code);
    cb?.({ code, token, role: 'host' });
    emitRoom(room);
  });

  socket.on('room:join', ({ code, name, token }, cb) => {
    const room = rooms.get(String(code || '').trim().toUpperCase());
    const n = String(name || '').trim().slice(0, 20), resumeToken = String(token || '');
    if (!room) return cb?.({ error: 'Комната не найдена.' });
    if (!n) return cb?.({ error: 'Введи имя.' });
    const existing = [...room.players.entries()].find(([, p]) => resumeToken && p.token === resumeToken);
    if (existing) {
      if (existing[1].name.toLowerCase() !== n.toLowerCase()) return cb?.({ error: 'Имя не совпадает с сохранённым участником.' });
      reconnectPlayer(room, existing[0], socket);
      return cb?.({ ok: true, code: room.code, token: resumeToken, role: room.hostId === socket.id ? 'host' : 'player' });
    }
    if (room.status !== 'lobby') return cb?.({ error: 'Игра уже началась.' });
    if (room.players.size >= 11) return cb?.({ error: 'Максимум 10 игроков плюс ведущий.' });
    if ([...room.players.values()].some(p => p.name.toLowerCase() === n.toLowerCase())) return cb?.({ error: 'Это имя уже занято.' });
    const newToken = crypto.randomBytes(24).toString('hex');
    room.players.set(socket.id, { id: socket.id, name: n, token: newToken, online: true });
    socket.join(room.code);
    cb?.({ ok: true, code: room.code, token: newToken, role: 'player' });
    emitRoom(room);
  });

  socket.on('room:leave', (_, cb) => {
    for (const [code, room] of rooms) {
      const player = room.players.get(socket.id);
      if (!player) continue;
      clearTimeout(player.disconnectTimer);
      room.players.delete(socket.id);
      socket.leave(code);
      if (room.players.size === 0) { stopClock(room); rooms.delete(code); continue; }
      if (room.hostId === socket.id) {
        const nextHost = [...room.players.keys()][0];
        room.hostId = nextHost;
      }
      const inDuel = room.duel.includes(socket.id);
      if (room.status === 'playing' && inDuel) {
        settleActive(room);
        endDuel(room, room.duel.find(id => id !== socket.id), `Игрок ${player.name} вышел из комнаты.`);
      } else {
        emitRoom(room);
      }
    }
    cb?.({ ok: true });
  });

  socket.on('deck:set', ({ deck }, cb) => {
    const room = [...rooms.values()].find(r => r.hostId === socket.id);
    if (!room || room.status !== 'lobby') return cb?.({ error: 'Только ведущий может подготовить картинки.' });
    if (!Array.isArray(deck)) return cb?.({ error: 'Некорректный список картинок.' });
    const clean = deck.slice(0, 1000).filter(x => x && typeof x.image === 'string' && (x.image.startsWith('https://') || x.image.startsWith('/img/') || x.image.startsWith('/packimg/'))).map((x, i) => ({
      id: String(x.id || i), category: String(x.category || 'Категория').slice(0, 60), answer: String(x.answer || x.category || 'Ответ').slice(0, 100),
      image: x.image, photographer: String(x.photographer || 'Источник').slice(0, 100),
      photographerLink: String(x.photographerLink || x.photoLink || 'https://commons.wikimedia.org').slice(0, 500),
      photoLink: String(x.photoLink || 'https://commons.wikimedia.org').slice(0, 500),
      license: String(x.license || 'Проверь лицензию').slice(0, 120),
      licenseLink: String(x.licenseLink || x.photoLink || 'https://commons.wikimedia.org').slice(0, 500),
      source: String(x.source || 'Wikimedia Commons').slice(0, 60), title: String(x.title || '').slice(0, 180), difficulty: Number(x.difficulty || i + 1)
    }));
    if (clean.length < 2) return cb?.({ error: 'Оставь хотя бы 2 подходящие картинки.' });
    room.deck = clean; room.message = `Подготовлено картинок: ${clean.length}`; emitRoom(room); cb?.({ ok: true, count: clean.length });
  });

  socket.on('game:start', (_, cb) => {
    const room = [...rooms.values()].find(r => r.hostId === socket.id);
    if (!room || room.status !== 'lobby') return cb?.({ error: 'Начать игру может только ведущий.' });
    if (candidatesOf(room).length < 2) return cb?.({ error: 'Нужны ведущий и минимум два игрока для дуэли.' });
    if (room.deck.length < 2) return cb?.({ error: 'Сначала найди и одобри минимум 2 картинки.' });
    room.allDeck = room.deck; room.rounds = [...new Set(room.allDeck.map(x => x.category))];
    room.round = 0; room.wins = {}; room.played = {}; room.credits = []; room.paused = false;
    room.names = Object.fromEntries([...room.players.values()].map(p => [p.id, p.name]));
    room.nextDuel = null; prepareDuel(room); cb?.({ ok: true });
  });

  socket.on('game:pause', (_, cb) => {
    const room = [...rooms.values()].find(r => r.hostId === socket.id && r.status === 'playing');
    if (!room) return cb?.({ error: 'Пауза доступна только ведущему во время дуэли.' });
    if (!room.paused) {
      settleActive(room); room.paused = true; room.message = 'Игра на паузе.';
    } else {
      room.paused = false; room.turnStartedAt = Date.now(); room.message = `Ход игрока ${nameOf(room, room.activeId)}`;
    }
    emitRoom(room); cb?.({ ok: true, paused: room.paused });
  });

  socket.on('game:skip-round', (_, cb) => {
    const room = [...rooms.values()].find(r => r.hostId === socket.id && (r.status === 'playing' || r.status === 'ready' || r.status === 'selecting'));
    if (!room) return cb?.({ error: 'Пропустить раунд может только ведущий.' });
    stopClock(room); room.paused = false; room.activeId = null; room.turnStartedAt = null;
    const msg = `Раунд «${room.category || ''}» пропущен ведущим.`;
    if (room.round + 1 < room.rounds.length) { room.round++; prepareDuel(room, msg); }
    else { room.status = 'finished'; room.message = msg; emitRoom(room); }
    cb?.({ ok: true });
  });

  socket.on('duel:select', ({ players: selected }, cb) => {
    const room = [...rooms.values()].find(r => r.hostId === socket.id && r.status === 'selecting');
    if (!room) return cb?.({ error: 'Сейчас нельзя выбирать игроков.' });
    const ids = Array.isArray(selected) ? selected.map(String) : [];
    if (ids.length !== 2 || ids[0] === ids[1] || ids.some(id => !candidatesOf(room).includes(id))) return cb?.({ error: 'Выбери двух разных игроков из списка.' });
    room.nextDuel = ids; prepareDuel(room, `Ведущий выбрал: ${nameOf(room, ids[0])} и ${nameOf(room, ids[1])}.`); cb?.({ ok: true });
  });

  socket.on('duel:begin', (_, cb) => {
    const room = [...rooms.values()].find(r => r.hostId === socket.id && r.status === 'ready');
    if (!room) return cb?.({ error: 'Сейчас нельзя начать дуэль.' });
    room.status = 'playing'; room.paused = false;
    const [a] = room.duel;
    startTurn(room, a, `Первый ход — ${nameOf(room, a)}!`);
    startClockInterval(room);
    cb?.({ ok: true });
  });

  socket.on('duel:correct', (_, cb) => {
    const room = [...rooms.values()].find(r => r.hostId === socket.id);
    if (!room || room.status !== 'playing' || !room.activeId || room.paused) return cb?.({ error: 'Сейчас нельзя подтвердить ответ.' });
    if (room.passing) return cb?.({ error: 'Подожди, идёт пас.' });
    reveal(room, 'correct'); switchAfterAction(room, 'Верно! Следующая картинка. Ход переходит сопернику.'); cb?.({ ok: true });
  });

  socket.on('duel:incorrect', (_, cb) => {
    const room = [...rooms.values()].find(r => r.hostId === socket.id);
    if (!room || room.status !== 'playing' || !room.activeId || room.paused) return cb?.({ error: 'Сейчас нельзя отметить ответ.' });
    if (room.passing) return cb?.({ error: 'Подожди, идёт пас.' });
    reveal(room, 'wrong'); switchAfterAction(room, 'Ответ неверный. Следующая картинка — ход соперника.'); cb?.({ ok: true });
  });

  socket.on('duel:pass', (_, cb) => {
    const room = [...rooms.values()].find(r => r.hostId === socket.id && r.status === 'playing' && !room.paused);
    if (!room || !room.activeId) return cb?.({ error: 'Пас может нажать только ведущий во время дуэли.' });
    if (room.passing) return cb?.({ error: 'Пас уже идёт.' });
    room.passing = true; room.message = 'Пас! 3 секунды…'; reveal(room, 'pass'); emitRoom(room);
    room.passTimer = setTimeout(() => {
      if (room.status !== 'playing') return;
      room.passing = false;
      const left = room.paused ? room.remaining[room.activeId] : room.remaining[room.activeId] - (Date.now() - room.turnStartedAt);
      if (left <= 0) { room.remaining[room.activeId] = 0; finish(room, room.activeId); return; }
      room.imageIndex++;
      if (room.imageIndex >= room.deck.length) { settleActive(room); endByDeck(room); return; }
      room.message = `Ход игрока ${room.players.get(room.activeId)?.name || ''}`; emitRoom(room);
    }, 3000);
    cb?.({ ok: true });
  });

  socket.on('disconnect', () => {
    for (const [code, room] of rooms) {
      const player = room.players.get(socket.id); if (!player) continue;
      player.online = false;
      if (room.status === 'playing' && room.activeId === socket.id) settleActive(room);
      player.disconnectTimer = setTimeout(() => {
        if (player.online || room.players.get(socket.id) !== player) return;
        room.players.delete(socket.id);
        if (room.players.size === 0) { stopClock(room); rooms.delete(code); return; }
        const inDuel = room.duel.includes(socket.id);
        if (room.status === 'playing' && inDuel) { settleActive(room); endDuel(room, room.duel.find(id => id !== socket.id), `Игрок ${player.name} не вернулся в течение 2 минут.`); }
        else if (room.status === 'ready' && inDuel) prepareDuel(room, `Игрок ${player.name} не вернулся.`);
        else emitRoom(room);
      }, RECONNECT_GRACE_MS);
      emitRoom(room);
    }
  });
});

const port = process.env.PORT || 3000;
initStorage().then(() => server.listen(port, () => console.log(`THE FLOOR: FRIENDS listening on ${port}`)))
  .catch(e => { console.error('Не удалось открыть хранилище паков:', e.message); process.exit(1); });