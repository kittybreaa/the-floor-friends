require("dotenv").config();
const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const path = require("path");

const app = express();
const server = http.createServer(app);
const io = new Server(server);
app.use(express.static(path.join(__dirname, "public")));
app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});


const rooms = new Map();
const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

function makeCode() {
  let code;
  do {
    code = Array.from({ length: 5 }, () => alphabet[Math.floor(Math.random() * alphabet.length)]).join("");
  } while (rooms.has(code));
  return code;
}
function publicRoom(room) {
  return {
    code: room.code,
    hostId: room.hostId,
    players: [...room.players.values()].map(p => ({ id: p.id, name: p.name, score: p.score })),
    categories: room.categories,
    status: room.status,
    roundIndex: room.roundIndex,
    totalRounds: room.deck.length,
    current: room.status === "playing" && room.deck[room.roundIndex]
      ? { category: room.deck[room.roundIndex].category, image: room.deck[room.roundIndex].image, photographer: room.deck[room.roundIndex].photographer, photoLink: room.deck[room.roundIndex].photoLink }
      : null,
    buzzer: room.buzzer ? { id: room.buzzer.id, name: room.buzzer.name } : null,
    message: room.message,
    roundEndsAt: room.roundEndsAt || null
  };
}
function emitRoom(room) { io.to(room.code).emit("room:update", publicRoom(room)); }

app.get("/api/images", async (req, res) => {
  const key = process.env.UNSPLASH_ACCESS_KEY;
  const query = String(req.query.q || "").trim().slice(0, 80);
  if (!query) return res.status(400).json({ error: "Укажи категорию." });
  if (!key) return res.status(503).json({ error: "Добавь UNSPLASH_ACCESS_KEY в файл .env, чтобы искать фотографии." });
  try {
    const url = new URL("https://api.unsplash.com/search/photos");
    url.searchParams.set("query", query);
    url.searchParams.set("per_page", "15");
    url.searchParams.set("content_filter", "high");
    url.searchParams.set("orientation", "landscape");
    const response = await fetch(url, { headers: { Authorization: `Client-ID ${key}` } });
    if (!response.ok) throw new Error(`Unsplash вернул ошибку ${response.status}`);
    const data = await response.json();
    const images = (data.results || []).map(p => ({
      image: p.urls.regular,
      photographer: p.user.name,
      photoLink: p.links.html + "?utm_source=the_floor_friends&utm_medium=referral"
    }));
    res.json({ images });
  } catch (e) { res.status(502).json({ error: "Не удалось загрузить фотографии. Попробуй ещё раз." }); }
});

io.on("connection", socket => {
  socket.on("room:create", ({ name, categories }, cb) => {
    const cleanName = String(name || "").trim().slice(0, 20);
    const cleanCategories = [...new Set((categories || []).map(x => String(x).trim().slice(0, 40)).filter(Boolean))].slice(0, 12);
    if (!cleanName || cleanCategories.length === 0) return cb?.({ error: "Введи имя и хотя бы одну категорию." });
    const code = makeCode();
    const room = { code, hostId: socket.id, players: new Map(), categories: cleanCategories, deck: [], roundIndex: 0, status: "lobby", buzzer: null, message: "Ждём игроков" };
    room.players.set(socket.id, { id: socket.id, name: cleanName, score: 0 });
    rooms.set(code, room);
    socket.join(code);
    cb?.({ code });
    emitRoom(room);
  });

  socket.on("room:join", ({ code, name }, cb) => {
    const room = rooms.get(String(code || "").toUpperCase());
    const cleanName = String(name || "").trim().slice(0, 20);
    if (!room) return cb?.({ error: "Комната не найдена." });
    if (!cleanName) return cb?.({ error: "Введи имя." });
    if (room.status !== "lobby") return cb?.({ error: "Игра уже началась." });
    if (room.players.size >= 10) return cb?.({ error: "В комнате максимум 10 игроков." });
    if ([...room.players.values()].some(p => p.name.toLowerCase() === cleanName.toLowerCase())) return cb?.({ error: "Это имя уже занято." });
    room.players.set(socket.id, { id: socket.id, name: cleanName, score: 0 });
    socket.join(room.code);
    cb?.({ ok: true, code: room.code });
    emitRoom(room);
  });

  socket.on("game:start", async (_, cb) => {
    const room = [...rooms.values()].find(r => r.hostId === socket.id);
    if (!room) return cb?.({ error: "Только ведущий может начать игру." });
    if (room.players.size < 2) return cb?.({ error: "Нужно хотя бы 2 игрока." });
    if (room.categories.length === 0) return cb?.({ error: "Добавь категории." });
    room.message = "Подбираем фотографии…";
    emitRoom(room);
    try {
      const key = process.env.UNSPLASH_ACCESS_KEY;
      if (!key) throw new Error("Сначала настрой Unsplash API key в .env.");
      const all = [];
      for (const category of room.categories) {
        const url = new URL("https://api.unsplash.com/search/photos");
        url.searchParams.set("query", category);
        url.searchParams.set("per_page", "15");
        url.searchParams.set("content_filter", "high");
        url.searchParams.set("orientation", "landscape");
        const response = await fetch(url, { headers: { Authorization: `Client-ID ${key}` } });
        if (!response.ok) throw new Error("Не удалось получить фотографии. Попробуй позже.");
        const data = await response.json();
        for (const p of (data.results || [])) all.push({
          category, image: p.urls.regular, photographer: p.user.name,
          photoLink: p.links.html + "?utm_source=the_floor_friends&utm_medium=referral"
        });
      }
      if (!all.length) throw new Error("По этим категориям не нашлось фотографий.");
      room.deck = all.sort(() => Math.random() - 0.5).slice(0, 20);
      room.roundIndex = 0; room.buzzer = null; room.status = "playing";
      room.roundEndsAt = Date.now() + 20000;
      room.message = "Кто быстрее узнает картинку?";
      emitRoom(room);
      if (room.clock) clearInterval(room.clock);
      room.clock = setInterval(() => {
        if (room.status !== "playing" || room.buzzer) return;
        if (Date.now() >= room.roundEndsAt) {
          room.buzzer = { id: null, name: "Время вышло" };
          room.message = "Время вышло! Ведущий может перейти дальше.";
          emitRoom(room);
        }
      }, 250);
      cb?.({ ok: true });
    } catch (e) { room.message = e.message; emitRoom(room); cb?.({ error: e.message }); }
  });

  socket.on("game:buzz", (_, cb) => {
    const room = [...rooms.values()].find(r => r.players.has(socket.id));
    if (!room || room.status !== "playing") return cb?.({ error: "Сейчас нельзя нажать кнопку." });
    if (room.buzzer) return cb?.({ error: "Кто-то уже нажал первым!" });
    const player = room.players.get(socket.id);
    room.buzzer = { id: socket.id, name: player.name };
    room.message = `${player.name} нажал первым! Ведущий проверяет ответ.`;
    emitRoom(room); cb?.({ ok: true });
  });

  socket.on("game:judge", ({ correct }, cb) => {
    const room = [...rooms.values()].find(r => r.hostId === socket.id);
    if (!room || room.status !== "playing" || !room.buzzer) return cb?.({ error: "Нет ответа для проверки." });
    if (correct) {
      const player = room.players.get(room.buzzer.id);
      if (player) player.score += 1;
    }
    room.roundIndex += 1; room.buzzer = null; room.roundEndsAt = Date.now() + 20000;
    if (room.roundIndex >= room.deck.length) {
      room.status = "finished"; room.message = "Игра окончена!";
    } else {
      room.message = correct ? "Верно! +1 очко." : "Ответ не засчитан. Следующая картинка!";
    }
    emitRoom(room); cb?.({ ok: true });
  });

  socket.on("game:next", (_, cb) => {
    const room = [...rooms.values()].find(r => r.hostId === socket.id);
    if (!room || room.status !== "playing") return cb?.({ error: "Нельзя перейти дальше." });
    room.roundIndex += 1; room.buzzer = null; room.roundEndsAt = Date.now() + 20000;
    if (room.roundIndex >= room.deck.length) { room.status = "finished"; room.message = "Игра окончена!"; }
    else room.message = "Следующая картинка!";
    emitRoom(room); cb?.({ ok: true });
  });

  socket.on("disconnect", () => {
    for (const [code, room] of rooms) {
      if (!room.players.has(socket.id)) continue;
      room.players.delete(socket.id);
      if (room.players.size === 0) rooms.delete(code);
      else {
        if (room.hostId === socket.id) {
          room.hostId = room.players.keys().next().value;
          room.message = "Ведущий отключился. Ведущим стал следующий игрок.";
        }
        emitRoom(room);
      }
    }
  });
});

const port = process.env.PORT || 3000;
server.listen(port, () => console.log(`THE FLOOR: FRIENDS running on http://localhost:${port}`));
