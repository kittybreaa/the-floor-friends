require('dotenv').config();
const express = require('express');
const http = require('http');
const path = require('path');
const { Server } = require('socket.io');
const crypto = require('crypto');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.json({ limit: '2mb' }));

// Static files from project root
app.get('/', (_req, res) => res.sendFile(path.join(__dirname, 'index.html')));
app.get('/sample-pack.json', (_req, res) => res.sendFile(path.join(__dirname, 'sample-pack.json')));

const rooms = new Map();
const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function makeCode() {
  let c;
  do {
    c = Array.from({ length: 5 }, () => alphabet[crypto.randomInt(alphabet.length)]).join('');
  } while (rooms.has(c));
  return c;
}

function players(room) {
  return [...room.players.values()].map(p => ({
    id: p.id,
    name: p.name,
    isHost: p.id === room.hostId
  }));
}

function publicRoom(room) {
  const now = Date.now();
  const remaining = { ...room.remaining };
  if (room.status === 'playing' && room.activeId && room.turnStartedAt) {
    remaining[room.activeId] = Math.max(0, remaining[room.activeId] - (now - room.turnStartedAt));
  }
  return {
    code: room.code,
    hostId: room.hostId,
    players: players(room),
    categories: room.categories,
    status: room.status,
    imageIndex: room.imageIndex,
    winnerId: room.winnerId || null,
    loserId: room.loserId || null,
    deck: room.deck.map((x, i) => ({
      id: x.id,
      category: x.category,
      image: x.image,
      photographer: x.photographer,
      photoLink: x.photoLink,
      source: x.source,
      order: i + 1
    })),
    duel: room.duel,
    activeId: room.activeId,
    remaining,
    passPenaltyMs: 3000,
    message: room.message
  };
}

function emitRoom(room) {
  io.to(room.code).emit('room:update', publicRoom(room));
  if (room.hostId) {
    const current = room.deck[room.imageIndex];
    io.to(room.hostId).emit('host:answer', {
      answer: current?.answer || null,
      imageIndex: room.imageIndex,
      status: room.status
    });
  }
}

function stopClock(room) {
  if (room.clock) {
    clearInterval(room.clock);
    room.clock = null;
  }
}

function finish(room, loserId) {
  stopClock(room);
  room.status = 'finished';
  room.loserId = loserId;
  room.winnerId = room.duel.find(id => id !== loserId);
  room.activeId = null;
  room.turnStartedAt = null;
  const loser = room.players.get(loserId);
  const winner = room.players.get(room.winnerId);
  room.message = `Время ${loser?.name || 'игрока'} закончилось. Победитель: ${winner?.name || '—'}!`;
  emitRoom(room);
}

function settleActive(room) {
  if (!room.activeId || !room.turnStartedAt) return;
  const elapsed = Date.now() - room.turnStartedAt;
  room.remaining[room.activeId] = Math.max(0, room.remaining[room.activeId] - elapsed);
  room.turnStartedAt = null;
}

function startTurn(room, id, message) {
  room.activeId = id;
  room.turnStartedAt = Date.now();
  room.message = message || `Ход игрока ${room.players.get(id)?.name || ''}`;
  emitRoom(room);
}

function switchAfterAction(room, message) {
  const old = room.activeId;
  settleActive(room);
  if (room.remaining[old] <= 0) {
    finish(room, old);
    return;
  }
  const next = room.duel.find(id => id !== old);
  if (room.remaining[next] <= 0) {
    finish(room, next);
    return;
  }
  room.imageIndex++;
  if (room.imageIndex >= room.deck.length) {
    room.status = 'finished';
    stopClock(room);
    room.activeId = null;
    room.turnStartedAt = null;
    room.message = 'Картинки закончились! Победитель определяется по оставшемуся времени.';
    room.winnerId = room.remaining[room.duel[0]] >= room.remaining[room.duel[1]] ? room.duel[0] : room.duel[1];
    room.loserId = room.winnerId === room.duel[0] ? room.duel[1] : room.duel[0];
    emitRoom(room);
    return;
  }
  startTurn(room, next, message);
}

const CATEGORY_ITEMS = {
  'овощи и фрукты': [
    ['Банан', 'banana'], ['Яблоко', 'apple'], ['Огурец', 'cucumber'], ['Морковь', 'carrot'],
    ['Помидор', 'tomato'], ['Апельсин', 'orange fruit'], ['Груша', 'pear'], ['Брокколи', 'broccoli'],
    ['Ананас', 'pineapple'], ['Баклажан', 'eggplant'], ['Авокадо', 'avocado'],
    ['Артишок', 'artichoke'], ['Романеско', 'romanesco broccoli']
  ],
  'фрукты': [
    ['Банан', 'banana'], ['Яблоко', 'apple'], ['Апельсин', 'orange fruit'], ['Груша', 'pear'],
    ['Клубника', 'strawberry'], ['Ананас', 'pineapple'], ['Манго', 'mango'],
    ['Гранат', 'pomegranate'], ['Питахайя', 'dragon fruit'], ['Рамбутан', 'rambutan']
  ],
  'овощи': [
    ['Огурец', 'cucumber'], ['Морковь', 'carrot'], ['Помидор', 'tomato'], ['Брокколи', 'broccoli'],
    ['Перец', 'bell pepper'], ['Баклажан', 'eggplant'], ['Цветная капуста', 'cauliflower'],
    ['Артишок', 'artichoke'], ['Романеско', 'romanesco broccoli']
  ],
  'инструменты': [
    ['Молоток', 'hammer tool'], ['Отвёртка', 'screwdriver'], ['Плоскогубцы', 'pliers'],
    ['Дрель', 'power drill'], ['Циркулярная пила', 'circular saw'],
    ['Шлифовальная машинка', 'angle grinder'], ['Рубанок', 'hand planer'],
    ['Торцовочная пила', 'miter saw']
  ],
  'животные': [
    ['Кошка', 'cat'], ['Собака', 'dog'], ['Лошадь', 'horse'], ['Жираф', 'giraffe'],
    ['Енот', 'raccoon'], ['Капибара', 'capybara'], ['Аксолотль', 'axolotl'], ['Утконос', 'platypus']
  ],
  'транспорт': [
    ['Машина', 'car'], ['Автобус', 'bus'], ['Велосипед', 'bicycle'], ['Мотоцикл', 'motorcycle'],
    ['Трактор', 'tractor'], ['Экскаватор', 'excavator'], ['Трамвай', 'tram'], ['Монорельс', 'monorail']
  ],
  'музыкальные инструменты': [
    ['Гитара', 'guitar'], ['Барабан', 'drum'], ['Скрипка', 'violin'], ['Труба', 'trumpet'],
    ['Арфа', 'harp'], ['Саксофон', 'saxophone'], ['Аккордеон', 'accordion'], ['Диджериду', 'didgeridoo']
  ],
  'профессии': [
    ['Врач', 'doctor'], ['Пожарный', 'firefighter'], ['Повар', 'chef'],
    ['Строитель', 'construction worker'], ['Полицейский', 'police officer'],
    ['Парикмахер', 'hairdresser'], ['Пилот', 'airline pilot'], ['Ветеринар', 'veterinarian'],
    ['Фотограф', 'photographer'], ['Учитель', 'teacher'], ['Пекарь', 'baker'],
    ['Садовник', 'gardener'], ['Сварщик', 'welder'], ['Архитектор', 'architect']
  ],
  'цветы': [
    ['Роза', 'rose flower'], ['Тюльпан', 'tulip'], ['Подсолнух', 'sunflower'],
    ['Орхидея', 'orchid'], ['Ромашка', 'daisy'], ['Пион', 'peony'],
    ['Ирис', 'iris flower'], ['Лотос', 'lotus flower']
  ],
  'мебель': [
    ['Стул', 'chair'], ['Стол', 'table'], ['Диван', 'sofa'], ['Кресло', 'armchair'],
    ['Шкаф', 'wardrobe'], ['Книжная полка', 'bookshelf'], ['Комод', 'dresser'], ['Письменный стол', 'desk']
  ],
  'посуда': [
    ['Тарелка', 'plate'], ['Чашка', 'cup'], ['Стакан', 'drinking glass'], ['Вилка', 'fork'],
    ['Ложка', 'spoon'], ['Чайник', 'teapot'], ['Кастрюля', 'cooking pot'], ['Сковорода', 'frying pan']
  ],
  'одежда': [
    ['Футболка', 't-shirt'], ['Джинсы', 'jeans'], ['Куртка', 'jacket'], ['Пальто', 'coat'],
    ['Кроссовки', 'sneakers'], ['Шляпа', 'hat'], ['Шарф', 'scarf'], ['Перчатки', 'gloves']
  ],
  'бытовая техника': [
    ['Тостер', 'toaster'], ['Пылесос', 'vacuum cleaner'], ['Микроволновка', 'microwave oven'],
    ['Холодильник', 'refrigerator'], ['Стиральная машина', 'washing machine'],
    ['Фен', 'hair dryer'], ['Кофемашина', 'coffee machine'], ['Блендер', 'blender']
  ],
  'школьные принадлежности': [
    ['Карандаш', 'pencil'], ['Ручка', 'ballpoint pen'], ['Ластик', 'eraser'],
    ['Линейка', 'ruler'], ['Ножницы', 'scissors'], ['Рюкзак', 'school backpack'],
    ['Точилка', 'pencil sharpener'], ['Циркуль', 'compass school tool']
  ],
  'спорт': [
    ['Футбольный мяч', 'soccer ball'], ['Баскетбольный мяч', 'basketball'],
    ['Теннисная ракетка', 'tennis racket'], ['Волейбольный мяч', 'volleyball'],
    ['Ракетка для бадминтона', 'badminton racket'], ['Скейтборд', 'skateboard'],
    ['Лыжи', 'skis'], ['Клюшка', 'ice hockey stick'], ['Гантель', 'dumbbell']
  ],
  'сериалы': [
    ['Во все тяжкие', 'Breaking Bad television series'],
    ['Друзья', 'Friends sitcom television series'],
    ['Игра престолов', 'Game of Thrones television series'],
    ['Очень странные дела', 'Stranger Things television series'],
    ['Шерлок', 'Sherlock BBC television series'],
    ['Офис', 'The Office US television series'],
    ['Доктор Хаус', 'House M.D. television series'],
    ['Ход королевы', 'The Queens Gambit television miniseries'],
    ['Бумажный дом', 'Money Heist television series'],
    ['Уэнсдэй', 'Wednesday Netflix television series'],
    ['Игра в кальмара', 'Squid Game television series'],
    ['Симпсоны', 'The Simpsons television series'],
    ['Теория большого взрыва', 'The Big Bang Theory television series'],
    ['Чернобыль', 'Chernobyl HBO miniseries'],
    ['Корона', 'The Crown television series'],
    ['Мандалорец', 'The Mandalorian television series'],
    ['Остаться в живых', 'Lost television series'],
    ['Доктор Кто', 'Doctor Who television series'],
    ['Пацаны', 'The Boys television series']
  ]
};

function getItems(category) {
  const key = normalizeQuery(category);
  const matchedKey = Object.keys(CATEGORY_ITEMS).find(k => normalizeQuery(k) === key);
  return matchedKey ? CATEGORY_ITEMS[matchedKey] : null;
}

function stripHtml(value = '') {
  return String(value)
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&#160;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

function metaValue(meta, key) {
  return stripHtml(meta?.[key]?.value || '');
}

function normalizeQuery(value = '') {
  return String(value)
    .toLocaleLowerCase('ru')
    .replace(/ё/g, 'е')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

const REJECT_RE = /\b(map|карта|diagram|схема|logo|логотип|flag|флаг|icon|иконка|chart|график)\b/i;

async function fetchWithTimeout(url, options = {}, ms = 12000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await fetch(url, {
      ...options,
      signal: controller.signal,
      headers: {
        'User-Agent': 'TheFloorFriends/10.0 (photo guessing game)',
        ...(options.headers || {})
      }
    });
  } finally {
    clearTimeout(timer);
  }
}

async function searchRussianWikipedia(answer, searchTerm, category, exclude = '') {
  const api = 'https://ru.wikipedia.org/w/api.php';
  const queries = [...new Set([answer, searchTerm].map(s => String(s || '').trim()).filter(Boolean))];

  for (const q of queries) {
    const searchUrl = new URL(api);
    searchUrl.searchParams.set('action', 'query');
    searchUrl.searchParams.set('list', 'search');
    searchUrl.searchParams.set('srsearch', q);
    searchUrl.searchParams.set('srnamespace', '0');
    searchUrl.searchParams.set('srlimit', '6');
    searchUrl.searchParams.set('format', 'json');

    const sr = await fetchWithTimeout(searchUrl, {}, 12000);
    if (!sr.ok) continue;

    const searchData = await sr.json();
    const results = (searchData.query?.search || []).filter(
      x => !/\(значения\)$/i.test(x.title)
    );
    if (!results.length) continue;

    const normAnswer = normalizeQuery(answer);
    const chosen =
      results.find(x => normalizeQuery(x.title) === normAnswer) ||
      results.find(x => normalizeQuery(x.title).includes(normAnswer)) ||
      results[0];

    const pageUrl = new URL(api);
    pageUrl.searchParams.set('action', 'query');
    pageUrl.searchParams.set('pageids', String(chosen.pageid));
    pageUrl.searchParams.set('prop', 'pageimages|info');
    pageUrl.searchParams.set('piprop', 'thumbnail|name');
    pageUrl.searchParams.set('pithumbsize', '900');
    pageUrl.searchParams.set('inprop', 'url');
    pageUrl.searchParams.set('format', 'json');

    const pr = await fetchWithTimeout(pageUrl, {}, 12000);
    if (!pr.ok) continue;

    const pageData = await pr.json();
    const page = pageData.query?.pages?.[chosen.pageid];
    const image = page?.thumbnail?.source;
    const fileName = page?.pageimage;
    if (!image || !fileName) continue;

    const articleUrl =
      page.fullurl ||
      `https://ru.wikipedia.org/wiki/${encodeURIComponent(chosen.title.replace(/ /g, '_'))}`;

    let photographer = 'Автор указан на странице файла';
    let license = 'Проверь лицензию на странице файла';
    let fileUrl = articleUrl;

    try {
      const metaUrl = new URL('https://commons.wikimedia.org/w/api.php');
      metaUrl.searchParams.set('action', 'query');
      metaUrl.searchParams.set('titles', `File:${fileName}`);
      metaUrl.searchParams.set('prop', 'imageinfo');
      metaUrl.searchParams.set('iiprop', 'url|extmetadata');
      metaUrl.searchParams.set('format', 'json');
      const mr = await fetchWithTimeout(metaUrl, {}, 7000);
      if (mr.ok) {
        const md = await mr.json();
        const file = Object.values(md.query?.pages || {})[0];
        const info = file?.imageinfo?.[0];
        if (info) {
          fileUrl = info.descriptionurl || fileUrl;
          photographer = metaValue(info.extmetadata || {}, 'Artist') || photographer;
          license = metaValue(info.extmetadata || {}, 'LicenseShortName') || license;
        }
      }
    } catch (e) {
      console.warn('Wikipedia image metadata:', e.message);
    }

    const id = `ruwiki-${chosen.pageid}-${fileName}`;
    if (id === exclude) continue;

    return [{
      id,
      category,
      answer,
      searchTerm,
      image,
      photographer,
      photographerLink: fileUrl,
      photoLink: fileUrl,
      license,
      licenseLink: fileUrl,
      source: 'Русская Википедия',
      title: chosen.title,
      articleUrl
    }];
  }
  return [];
}

async function searchCommons(searchTerm, answer, category, exclude = '') {
  const queries = [...new Set([searchTerm, answer].map(s => String(s || '').trim()).filter(Boolean))];
  const collected = [];

  for (const q of queries) {
    const url = new URL('https://commons.wikimedia.org/w/api.php');
    url.searchParams.set('action', 'query');
    url.searchParams.set('generator', 'search');
    url.searchParams.set('gsrsearch', `filetype:bitmap ${q}`);
    url.searchParams.set('gsrnamespace', '6');
    url.searchParams.set('gsrlimit', '15');
    url.searchParams.set('prop', 'imageinfo|categories');
    url.searchParams.set('iiprop', 'url|extmetadata');
    url.searchParams.set('iiurlwidth', '800');
    url.searchParams.set('cllimit', '10');
    url.searchParams.set('format', 'json');

    const response = await fetchWithTimeout(url, {}, 12000);
    if (!response.ok) continue;

    const data = await response.json();
    const pages = Object.values(data.query?.pages || {});

    for (const page of pages) {
      const info = page.imageinfo?.[0];
      const img = info?.thumburl || info?.url;
      if (!img) continue;

      const id = `commons-${page.pageid}`;
      if (id === exclude || collected.some(x => x.id === id)) continue;

      const title = page.title.replace(/^File:/i, '').replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim();
      const catsText = (page.categories || []).map(c => c.title).join(' ');
      if (REJECT_RE.test(`${title} ${catsText}`)) continue;

      const meta = info.extmetadata || {};
      const filePage =
        info.descriptionurl ||
        `https://commons.wikimedia.org/wiki/${encodeURIComponent(page.title.replace(/ /g, '_'))}`;

      collected.push({
        id,
        category,
        answer,
        searchTerm,
        image: img,
        photographer: metaValue(meta, 'Artist') || metaValue(meta, 'Credit') || 'Автор указан в источнике',
        photographerLink: filePage,
        photoLink: filePage,
        license: metaValue(meta, 'LicenseShortName') || 'Условия указаны на странице файла',
        licenseLink: metaValue(meta, 'LicenseUrl') || filePage,
        source: 'Wikimedia Commons',
        title
      });

      if (collected.length >= 5) return collected;
    }
  }
  return collected;
}

async function searchOpenverse(searchTerm, answer, category, exclude = '') {
  const queries = [...new Set([searchTerm, answer].map(s => String(s || '').trim()).filter(Boolean))];
  const collected = [];

  for (const q of queries) {
    const url = new URL('https://api.openverse.org/v1/images/');
    url.searchParams.set('q', q);
    url.searchParams.set('page_size', '15');
    url.searchParams.set('mature', 'false');

    const response = await fetchWithTimeout(url, {}, 10000);
    if (!response.ok) continue;

    const data = await response.json();
    for (const item of data.results || []) {
      const img = item.thumbnail || item.url;
      if (!img) continue;

      const id = `openverse-${item.id}`;
      if (id === exclude || collected.some(x => x.id === id)) continue;

      const searchText = [item.title, ...(item.tags || []).map(t => t.name)].join(' ');
      if (REJECT_RE.test(searchText)) continue;

      collected.push({
        id,
        category,
        answer,
        searchTerm,
        image: img,
        photographer: item.creator || 'Автор не указан',
        photographerLink: item.creator_url || item.foreign_landing_url,
        photoLink: item.foreign_landing_url || item.detail_url,
        license: item.license || 'Лицензия не указана',
        licenseLink: item.license_url || item.foreign_landing_url,
        source: 'Openverse',
        title: item.title || answer
      });

      if (collected.length >= 5) return collected;
    }
  }
  return collected;
}

async function searchForItem(answer, searchTerm, category, exclude = '') {
  // 1) Russian Wikipedia
  try {
    const wiki = await searchRussianWikipedia(answer, searchTerm, category, exclude);
    if (wiki.length) return wiki;
  } catch (e) {
    console.warn('Russian Wikipedia search:', e.message);
  }

  // 2) Wikimedia Commons
  let commons = [];
  try {
    commons = await searchCommons(searchTerm, answer, category, exclude);
    if (commons.length) return commons;
  } catch (e) {
    console.warn('Commons search:', e.message);
  }

  // 3) Openverse
  let openverse = [];
  try {
    openverse = await searchOpenverse(searchTerm, answer, category, exclude);
  } catch (e) {
    console.warn('Openverse search:', e.message);
  }

  const seen = new Set(commons.map(x => x.image));
  return [...commons, ...openverse.filter(x => !seen.has(x.image))].slice(0, 5);
}

app.get('/api/images', async (req, res) => {
  const category = String(req.query.q || '').trim().slice(0, 100);
  if (!category) return res.status(400).json({ error: 'Укажи категорию для поиска.' });

  const items = getItems(category);
  if (!items) {
    return res.status(400).json({
      error: `Для категории «${category}» пока нет готового списка. Выбери встроенную категорию или загрузи свой JSON-пак.`
    });
  }

  try {
    const images = [];
    for (let offset = 0; offset < items.length; offset += 3) {
      const batch = await Promise.all(
        items.slice(offset, offset + 3).map(async ([answer, searchTerm], j) => {
          const results = await searchForItem(answer, searchTerm, category);
          return results.length ? { ...results[0], difficulty: offset + j + 1 } : null;
        })
      );
      images.push(...batch.filter(Boolean));
    }
    const unique = images.filter(
      (item, index, self) => self.findIndex(other => other.image === item.image) === index
    );
    res.json({
      images: unique,
      requested: items.length,
      found: unique.length,
      source: 'Русская Википедия + Wikimedia Commons + Openverse'
    });
  } catch (e) {
    console.error(e);
    res.status(502).json({ error: 'Не удалось получить фотографии из фотокаталогов. Попробуй ещё раз.' });
  }
});

app.post('/api/pack-images', async (req, res) => {
  const raw = Array.isArray(req.body?.items) ? req.body.items : [];
  const items = raw
    .slice(0, 20)
    .map(x => ({
      category: String(x?.category || 'Пак').trim().slice(0, 60),
      answer: String(x?.answer || '').trim().slice(0, 100),
      searchTerm: String(x?.searchTerm || x?.answer || '').trim().slice(0, 120)
    }))
    .filter(x => x.answer && x.searchTerm);

  if (!items.length) return res.status(400).json({ error: 'В паке не найдено слов для поиска.' });

  try {
    const images = [];
    for (let offset = 0; offset < items.length; offset += 3) {
      const batch = await Promise.all(
        items.slice(offset, offset + 3).map(async (item, j) => {
          const results = await searchForItem(item.answer, item.searchTerm, item.category);
          return results.length ? { ...results[0], difficulty: offset + j + 1 } : null;
        })
      );
      images.push(...batch.filter(Boolean));
    }
    res.json({
      images,
      requested: items.length,
      found: images.length,
      source: 'Русская Википедия + Wikimedia Commons + Openverse'
    });
  } catch (e) {
    console.error(e);
    res.status(502).json({ error: 'Не удалось найти фотографии для части пака. Повтори эту партию.' });
  }
});

app.get('/api/alternatives', async (req, res) => {
  const q = String(req.query.q || '').trim().slice(0, 100);
  const answer = String(req.query.answer || '').trim().slice(0, 100);
  const exclude = String(req.query.exclude || '');
  if (!q || !answer) return res.status(400).json({ error: 'Не хватает данных для замены фотографии.' });

  try {
    const images = await searchForItem(answer, q, 'Замена', exclude);
    res.json({ images });
  } catch (e) {
    res.status(502).json({ error: 'Не удалось найти замену фотографии.' });
  }
});

io.on('connection', socket => {
  socket.on('room:create', ({ name, categories, packItems }, cb) => {
    const n = String(name || '').trim().slice(0, 20);
    const cats = [...new Set((Array.isArray(categories) ? categories : []).map(x => String(x).trim().slice(0, 60)).filter(Boolean))].slice(0, 12);
    if (!n || !cats.length) return cb?.({ error: 'Введи имя ведущего и хотя бы одну категорию.' });

    const safePack = Array.isArray(packItems)
      ? packItems
          .slice(0, 1000)
          .map(x => ({
            category: String(x.category || 'Пак').slice(0, 60),
            answer: String(x.answer || '').slice(0, 100),
            searchTerm: String(x.searchTerm || x.answer || '').slice(0, 120)
          }))
          .filter(x => x.answer && x.searchTerm)
      : [];

    const code = makeCode();
    const room = {
      code,
      hostId: socket.id,
      players: new Map(),
      categories: cats,
      packItems: safePack,
      deck: [],
      status: 'lobby',
      duel: [],
      imageIndex: 0,
      remaining: {},
      activeId: null,
      turnStartedAt: null,
      clock: null,
      message: 'Ждём игроков'
    };
    room.players.set(socket.id, { id: socket.id, name: n });
    rooms.set(code, room);
    socket.join(code);
    cb?.({ code });
    emitRoom(room);
  });

  socket.on('room:join', ({ code, name }, cb) => {
    const room = rooms.get(String(code || '').trim().toUpperCase());
    const n = String(name || '').trim().slice(0, 20);
    if (!room) return cb?.({ error: 'Комната не найдена.' });
    if (!n) return cb?.({ error: 'Введи имя.' });
    if (room.status !== 'lobby') return cb?.({ error: 'Игра уже началась.' });
    if (room.players.size >= 11) return cb?.({ error: 'Максимум 10 игроков плюс ведущий.' });
    if ([...room.players.values()].some(p => p.name.toLowerCase() === n.toLowerCase())) {
      return cb?.({ error: 'Это имя уже занято.' });
    }
    room.players.set(socket.id, { id: socket.id, name: n });
    socket.join(room.code);
    cb?.({ ok: true, code: room.code });
    emitRoom(room);
  });

  socket.on('deck:set', ({ deck }, cb) => {
    const room = [...rooms.values()].find(r => r.hostId === socket.id);
    if (!room || room.status !== 'lobby') return cb?.({ error: 'Только ведущий может подготовить картинки.' });
    if (!Array.isArray(deck)) return cb?.({ error: 'Некорректный список картинок.' });

    const clean = deck
      .slice(0, 1000)
      .filter(x => x && typeof x.image === 'string' && x.image.startsWith('https://'))
      .map((x, i) => ({
        id: String(x.id || i),
        category: String(x.category || 'Категория').slice(0, 60),
        answer: String(x.answer || x.category || 'Ответ').slice(0, 100),
        image: x.image,
        photographer: String(x.photographer || 'Источник').slice(0, 100),
        photographerLink: String(x.photographerLink || x.photoLink || 'https://commons.wikimedia.org').slice(0, 500),
        photoLink: String(x.photoLink || 'https://commons.wikimedia.org').slice(0, 500),
        license: String(x.license || 'Проверь лицензию в источнике').slice(0, 120),
        licenseLink: String(x.licenseLink || x.photoLink || 'https://commons.wikimedia.org').slice(0, 500),
        source: String(x.source || 'Wikimedia Commons').slice(0, 60),
        title: String(x.title || '').slice(0, 180),
        difficulty: Number(x.difficulty || i + 1)
      }));

    if (clean.length < 2) return cb?.({ error: 'Оставь хотя бы 2 подходящие картинки.' });
    room.deck = clean;
    room.message = `Подготовлено картинок: ${clean.length}`;
    emitRoom(room);
    cb?.({ ok: true, count: clean.length });
  });

  socket.on('game:start', (_, cb) => {
    const room = [...rooms.values()].find(r => r.hostId === socket.id);
    if (!room || room.status !== 'lobby') return cb?.({ error: 'Начать игру может только ведущий.' });

    const candidates = [...room.players.keys()].filter(id => id !== room.hostId);
    if (candidates.length < 2) return cb?.({ error: 'Нужны ведущий и минимум два игрока для дуэли.' });
    if (room.deck.length < 2) return cb?.({ error: 'Сначала найди и одобри минимум 2 картинки.' });

    const shuffled = candidates.sort(() => Math.random() - 0.5);
    room.duel = shuffled.slice(0, 2);
    room.remaining = { [room.duel[0]]: 60000, [room.duel[1]]: 60000 };
    room.imageIndex = 0;
    room.status = 'playing';

    const a = room.players.get(room.duel[0]).name;
    const b = room.players.get(room.duel[1]).name;
    startTurn(room, room.duel[0], `Дуэль: ${a} против ${b}. Первый ход — ${a}!`);

    room.clock = setInterval(() => {
      if (room.status !== 'playing' || !room.activeId) return;
      const left = room.remaining[room.activeId] - (Date.now() - room.turnStartedAt);
      if (left <= 0) {
        room.remaining[room.activeId] = 0;
        finish(room, room.activeId);
      } else {
        io.to(room.code).emit('timer:tick', {
          activeId: room.activeId,
          remaining: { ...room.remaining, [room.activeId]: left }
        });
      }
    }, 100);

    cb?.({ ok: true });
  });

  socket.on('duel:correct', (_, cb) => {
    const room = [...rooms.values()].find(r => r.hostId === socket.id);
    if (!room || room.status !== 'playing' || !room.activeId) {
      return cb?.({ error: 'Сейчас нельзя подтвердить ответ.' });
    }
    switchAfterAction(room, 'Верно! Следующая картинка. Ход переходит сопернику.');
    cb?.({ ok: true });
  });

  socket.on('duel:incorrect', (_, cb) => {
    const room = [...rooms.values()].find(r => r.hostId === socket.id);
    if (!room || room.status !== 'playing' || !room.activeId) {
      return cb?.({ error: 'Сейчас нельзя отметить ответ.' });
    }
    switchAfterAction(room, 'Ответ неверный. Следующая картинка — ход соперника.');
    cb?.({ ok: true });
  });

  socket.on('duel:pass', (_, cb) => {
    const room = [...rooms.values()].find(r => r.status === 'playing' && r.players.has(socket.id));
    if (!room || room.activeId !== socket.id) return cb?.({ error: 'Сейчас не твой ход.' });

    settleActive(room);
    room.remaining[socket.id] = Math.max(0, room.remaining[socket.id] - 3000);
    if (room.remaining[socket.id] <= 0) {
      finish(room, socket.id);
      return cb?.({ ok: true });
    }
    switchAfterAction(room, 'Пас: штраф 3 секунды. Ход переходит сопернику.');
    cb?.({ ok: true });
  });

  socket.on('disconnect', () => {
    for (const [code, room] of rooms) {
      if (!room.players.has(socket.id)) continue;
      if (room.status === 'playing' && room.duel.includes(socket.id)) {
        settleActive(room);
        const other = room.duel.find(id => id !== socket.id);
        finish(room, socket.id);
        room.message = `Игрок отключился. Победитель: ${room.players.get(other)?.name || '—'}.`;
        emitRoom(room);
      }
      room.players.delete(socket.id);
      if (room.players.size === 0) {
        stopClock(room);
        rooms.delete(code);
      } else {
        emitRoom(room);
      }
    }
  });
});

const port = process.env.PORT || 3000;
server.listen(port, () => console.log(`THE FLOOR: FRIENDS listening on ${port}`));
