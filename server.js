require('dotenv').config();
const express = require('express');
const http = require('http');
const path = require('path');
const { Server } = require('socket.io');
const crypto = require('crypto');
const fs = require('fs');

const app = express();
const server = http.createServer(app);
const io = new Server(server,{maxHttpBufferSize:5e6});
app.use(express.json({limit:'2mb'}));
app.use('/audio',express.static(path.join(__dirname,'audio'),{maxAge:'7d',etag:true}));
// Serve index.html from the project root (matches the GitHub layout used in the first version).
app.get('/', (_req,res) => res.sendFile(path.join(__dirname,'index.html')));
app.get(['/room/:code','/packcreator','/packs'], (_req,res) => {
  res.set('Cache-Control','no-cache');
  res.sendFile(path.join(__dirname,'index.html'));
});
app.get('/sample-pack.json', (_req,res) => res.sendFile(path.join(__dirname,'sample-pack.json')));

// --- Галерея паков. Если задана MONGODB_URI, паки и картинки хранятся в MongoDB, иначе в файлах DATA_DIR. ---
const DATA_DIR=process.env.DATA_DIR||path.join(__dirname,'data');
const IMG_DIR=path.join(DATA_DIR,'images'),PACKS_FILE=path.join(DATA_DIR,'packs.json');
fs.mkdirSync(IMG_DIR,{recursive:true});
let packs=[],db=null,imageBytes=0;
async function initStorage(){
  if(process.env.MONGODB_URI){
    const {MongoClient}=require('mongodb');
    const client=new MongoClient(process.env.MONGODB_URI.trim());await client.connect();db=client.db('thefloor');
    packs=(await db.collection('packs').find().sort({created:1}).toArray()).map(({_id,...p})=>p);
    const [total]=await db.collection('images').aggregate([{$group:{_id:null,bytes:{$sum:'$size'}}}]).toArray();
    imageBytes=total?.bytes||0;
    console.log(`Паки в MongoDB: ${packs.length}`);return;
  }
  console.warn('MONGODB_URI не задана: паки хранятся в файлах и на бесплатном Render пропадут.');
  try{packs=JSON.parse(fs.readFileSync(PACKS_FILE,'utf8'));}catch(e){if(e.code!=='ENOENT')throw e;}
  imageBytes=fs.readdirSync(IMG_DIR).reduce((n,f)=>n+fs.statSync(path.join(IMG_DIR,f)).size,0);
}
function writePacksFile(){fs.writeFileSync(PACKS_FILE+'.tmp',JSON.stringify(packs));fs.renameSync(PACKS_FILE+'.tmp',PACKS_FILE);}
async function storePack(pack){if(db)await db.collection('packs').replaceOne({_id:pack.id},pack,{upsert:true});}
// Диск служит кэшем: после перезапуска картинка заново берётся из базы.
app.get('/packimg/:id',async(req,res)=>{
  const file=String(req.params.id);if(!/^[a-f0-9]+\.jpg$/.test(file))return res.sendStatus(404);
  const full=path.join(IMG_DIR,file);
  try{
    if(!fs.existsSync(full)){
      const doc=db&&await db.collection('images').findOne({_id:file});if(!doc)return res.sendStatus(404);
      fs.writeFileSync(full,Buffer.from(doc.data.buffer));
    }
    res.set('Cache-Control','public, max-age=31536000, immutable');res.set('X-Content-Type-Options','nosniff');res.type('image/jpeg').send(fs.readFileSync(full));
  }catch(e){console.error(e);res.sendStatus(500);}
});
const text=(v,n)=>String(v||'').trim().slice(0,n);
function cleanPack(body){
  const items=(Array.isArray(body?.items)?body.items:[]).slice(0,1000)
    .map(x=>({category:text(x?.category,60),answer:text(x?.answer,100),image:text(x?.image,1000)}))
    .filter(x=>x.category&&x.answer&&(x.image.startsWith('https://')||/^\/packimg\/[a-f0-9]+\.jpg$/.test(x.image)));
  const name=text(body?.name,80),author=text(body?.author,30)||'Аноним';
  if(!name)return {error:'Дай паку название.'};
  if(items.length<2)return {error:'Нужно минимум 2 слова с картинками.'};
  if(new Set(items.map(x=>x.category)).size>12)return {error:'Максимум 12 категорий.'};
  return {pack:{name,author,items}};
}
app.post('/api/upload',async(req,res)=>{
  const match=/^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(String(req.body?.data||''));
  const body=match&&Buffer.from(match[1],'base64');
  if(!body||body[0]!==0xff||body[1]!==0xd8)return res.status(400).json({error:'Это не картинка.'});
  if(body.length>1e6)return res.status(400).json({error:'Картинка слишком большая.'});
  if(imageBytes+body.length>400e6)return res.status(507).json({error:'На сервере закончилось место для картинок.'});
  const file=crypto.createHash('sha1').update(body).digest('hex')+'.jpg';
  const full=path.join(IMG_DIR,file);
  try{
    if(db){
      const r=await db.collection('images').updateOne({_id:file},{$setOnInsert:{data:body,size:body.length}},{upsert:true});
      if(r.upsertedCount)imageBytes+=body.length;
    }else if(!fs.existsSync(full))imageBytes+=body.length;
    fs.writeFileSync(full,body);
  }catch(e){console.error(e);return res.status(502).json({error:'Не удалось сохранить картинку. Попробуй ещё раз.'});}
  res.json({url:'/packimg/'+file});
});
app.get('/api/packs',(_req,res)=>{res.set('Cache-Control','public, max-age=15');res.json({packs:packs.map(p=>({id:p.id,name:p.name,author:p.author,words:p.items.length,categories:[...new Set(p.items.map(x=>x.category))]})).reverse()});});
app.get('/api/packs/:id',(req,res)=>{const p=packs.find(x=>x.id===req.params.id);if(!p)return res.status(404).json({error:'Пак не найден.'});res.json({id:p.id,name:p.name,author:p.author,items:p.items});});
// Изменять и удалять пак может только тот, у кого есть его ключ (хранится в браузере автора).
app.post('/api/packs',async(req,res)=>{
  const {pack,error}=cleanPack(req.body);if(error)return res.status(400).json({error});
  const old=packs.find(x=>x.id===req.body.id&&x.key===req.body.key);
  if(!old&&packs.length>=500)return res.status(507).json({error:'Галерея заполнена.'});
  const saved=old?{...old,...pack}:{id:crypto.randomBytes(8).toString('hex'),key:crypto.randomBytes(16).toString('hex'),created:Date.now(),...pack};
  try{
    await storePack(saved);
    const i=packs.findIndex(x=>x.id===saved.id);if(i<0)packs.push(saved);else packs[i]=saved;
    if(!db)writePacksFile();
    res.json({id:saved.id,key:saved.key});
  }catch(e){console.error(e);res.status(502).json({error:'Не удалось сохранить пак. Попробуй ещё раз.'});}
});
app.delete('/api/packs/:id',async(req,res)=>{
  const found=packs.find(x=>x.id===req.params.id&&x.key===req.body?.key);
  if(!found)return res.status(403).json({error:'Удалить пак может только его автор.'});
  try{
    if(db)await db.collection('packs').deleteOne({_id:found.id});
    packs=packs.filter(x=>x!==found);if(!db)writePacksFile();
    res.json({ok:true});
  }catch(e){console.error(e);res.status(502).json({error:'Не удалось удалить пак.'});}
});

const rooms = new Map();
const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function makeCode(){ let c; do { c=Array.from({length:5},()=>alphabet[crypto.randomInt(alphabet.length)]).join(''); } while(rooms.has(c)); return c; }
function cleanAvatar(value){const v=String(value||'');return /^data:image\/(jpeg|png|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(v)&&v.length<=180000?v:'';}
function players(room){ return [...room.players.entries()].map(([key,p])=>({id:p.id||key,name:p.name,avatar:p.avatar||'',isHost:key===room.hostId||p.id===room.hostId,color:p.color||0,team:p.team||0,online:p.online!==false})); }
const RECONNECT_GRACE_MS=120000;
function reconnectPlayer(room, oldId, socket, token){
  const player=room.players.get(oldId); if(!player)return false;
  clearTimeout(player.disconnectTimer);
  room.players.delete(oldId);
  player.id=socket.id; player.online=true; player.disconnectTimer=null;
  room.players.set(socket.id,player);
  if(room.hostId===oldId)room.hostId=socket.id;
  room.duel=room.duel.map(id=>id===oldId?socket.id:id);
  if(room.activeId===oldId)room.activeId=socket.id;
  if(Object.prototype.hasOwnProperty.call(room.remaining||{},oldId)){room.remaining[socket.id]=room.remaining[oldId];delete room.remaining[oldId];}
  for(const key of ['wins','played'])if(room[key]?.[oldId]!==undefined){room[key][socket.id]=room[key][oldId];delete room[key][oldId];}
  room.circle=(room.circle||[]).map(id=>id===oldId?socket.id:id);
  if(room.votes?.[oldId]){room.votes[socket.id]=room.votes[oldId];delete room.votes[oldId];}
  if(room.names?.[oldId]){room.names[socket.id]=room.names[oldId];delete room.names[oldId];}
  socket.join(room.code); if(room.status==='playing'&&room.activeId===socket.id&&!room.turnStartedAt)startTurn(room,socket.id,`Ход игрока ${player.name} — снова в игре!`); else emitRoom(room); return true;
}
function publicRoom(room){
  const now=Date.now();
  let remaining={...room.remaining};
  if(room.status==='playing' && room.activeId && room.turnStartedAt){
    remaining[room.activeId]=Math.max(0,remaining[room.activeId]-(now-room.turnStartedAt));
  }
  return {code:room.code,name:room.name||room.code,visibility:room.visibility||'private',hostId:room.hostId,players:players(room),categories:room.categories,status:room.status,mode:room.mode,teamCount:room.teamCount,teamWins:room.teamWins||{},board:(room.rounds||[]).map(name=>({name,used:(room.usedCategories||[]).includes(name)})),pairs:room.status==='selecting'?allowedPairs(room):[],played:room.circle||[],passing:!!room.passing,paused:!!room.paused,countdownEndsAt:room.countdownEndsAt||null,category:room.category||'',availableCategories:room.availableCategories||[],votes:room.votes||{},round:(room.round||0)+1,totalRounds:room.rounds?.length||0,scores:candidatesOf(room).map(id=>({name:nameOf(room,id),wins:room.wins?.[id]||0})),credits:room.status==='finished'?room.credits||[]:[],playerMode:room.playerMode||'auto',candidates:candidatesOf(room).map(id=>({id,name:nameOf(room,id)})),imageIndex:room.imageIndex,winnerId:room.winnerId||null,loserId:room.loserId||null,
    deck:room.deck.map((x,i)=>({id:x.id,category:x.category,image:x.image,...(room.status==='finished'?{photographer:x.photographer,photoLink:x.photoLink,source:x.source}:{}),order:i+1})),
    duel:room.duel,activeId:room.activeId,remaining,passPenaltyMs:3000,message:room.message};
}
function emitRoom(room){io.to(room.code).emit('room:update',publicRoom(room)); if(room.hostId){const current=room.deck[room.imageIndex];io.to(room.hostId).emit('host:answer',{answer:current?.answer||null,imageIndex:room.imageIndex,status:room.status});}}
function stopClock(room){clearTimeout(room.countdownTimeout);room.countdownTimeout=null;clearTimeout(room.passTimer);room.passing=false;if(room.clock){clearInterval(room.clock);room.clock=null;}}
// Серия: по одной дуэли на каждую категорию, между дуэлями ждём ведущего.
function nameOf(room,id){return room.players.get(id)?.name||room.names?.[id]||'—';}
function candidatesOf(room){return [...room.players.entries()].filter(([key,p])=>key!==room.hostId&&p.id!==room.hostId&&p.online!==false).map(([key,p])=>p.id||key);}
// --- Команды и очерёдность ---
const teamOf=(room,id)=>room.players.get(id)?.team||0;
const everyoneOf=room=>[...room.players.keys()].filter(id=>id!==room.hostId);
// Разрешённые пары: в командном режиме из разных команд; сначала те, кто ещё не выходил в этом круге.
function allowedPairs(room){
  const build=ids=>ids.flatMap((a,i)=>ids.slice(i+1).filter(b=>room.mode!=='teams'||teamOf(room,a)!==teamOf(room,b)).map(b=>[a,b]));
  let pairs=build(candidatesOf(room));if(!pairs.length)pairs=build(everyoneOf(room));
  if(!pairs.length)return [];
  if(everyoneOf(room).every(id=>room.circle.includes(id)))room.circle=[];
  const fresh=pair=>pair.filter(id=>!room.circle.includes(id)).length;
  const best=Math.max(...pairs.map(fresh));
  return pairs.filter(pair=>fresh(pair)===best);
}
function markPlayed(room){for(const id of room.duel){room.played[id]=(room.played[id]||0)+1;if(!room.circle.includes(id))room.circle.push(id);}}
function prepareDuel(room,previous=''){
  stopClock(room);room.activeId=null;room.turnStartedAt=null;room.category='';room.deck=[];room.imageIndex=0;room.remaining={};room.votes={};
  const available=(room.rounds||[]).filter(c=>!room.usedCategories.includes(c));
  const pairs=allowedPairs(room);
  if(!pairs.length||!available.length){
    room.duel=[];room.status='finished';room.message=previous||(available.length?'Не хватает игроков.':'Все категории сыграны.');emitRoom(room);return;
  }
  if(room.playerMode==='manual'&&!room.nextDuel){
    room.duel=[];room.status='selecting';room.message=previous;emitRoom(room);return;
  }
  if(room.nextDuel){room.duel=room.nextDuel;room.nextDuel=null;}
  else{
    const weight=pair=>pair.reduce((n,id)=>n+(room.played[id]||0),0);
    const least=Math.min(...pairs.map(weight)),top=pairs.filter(p=>weight(p)===least);
    room.duel=[...top[crypto.randomInt(top.length)]];
    if(crypto.randomInt(2))room.duel.reverse();
  }
  room.status='voting';room.availableCategories=available;room.message=previous;emitRoom(room);
}
function endDuel(room,winnerId,text){
  stopClock(room);room.activeId=null;room.turnStartedAt=null;
  room.winnerId=winnerId;room.loserId=room.duel.find(id=>id!==winnerId);
  room.wins[winnerId]=(room.wins[winnerId]||0)+1;
  const team=teamOf(room,winnerId);room.teamWins[team]=(room.teamWins[team]||0)+1;
  markPlayed(room);
  room.credits.push(...room.deck.slice(0,room.imageIndex+1).map(x=>({photographer:x.photographer,photoLink:x.photoLink,source:x.source})));
  const message=`${text} Дуэль выиграл: ${nameOf(room,winnerId)}!`;
  if(room.category&&!room.usedCategories.includes(room.category))room.usedCategories.push(room.category);
  room.round=room.usedCategories.length;
  if(room.round<room.rounds.length){room.nextDuel=null;prepareDuel(room,message);return;}
  room.status='finished';room.message=message;emitRoom(room);
}
function removePlayer(room,id,reason){
  const player=room.players.get(id);if(!player)return;
  clearTimeout(player.disconnectTimer);
  const inDuel=room.duel.includes(id);
  if(room.status==='playing'&&inDuel){
    settleActive(room);const other=room.duel.find(x=>x!==id);
    room.names[id]=player.name;endDuel(room,other,reason);room.players.delete(id);emitRoom(room);
  }else{
    room.players.delete(id);
    if((room.status==='ready'||room.status==='voting')&&inDuel)prepareDuel(room,reason);
    else emitRoom(room);
  }
  if(!room.players.size){stopClock(room);rooms.delete(room.code);}
}
function finish(room,loserId){endDuel(room,room.duel.find(id=>id!==loserId),`Время игрока ${nameOf(room,loserId)} закончилось.`);}
function settleActive(room){if(!room.activeId||!room.turnStartedAt)return;const elapsed=Date.now()-room.turnStartedAt;room.remaining[room.activeId]=Math.max(0,room.remaining[room.activeId]-elapsed);room.turnStartedAt=null;}
function startTurn(room,id,message){room.activeId=id;room.turnStartedAt=Date.now();room.message=message||`Ход игрока ${room.players.get(id)?.name||''}`;emitRoom(room);}
// Показывает правильный ответ всем в комнате.
function reveal(room,kind){io.to(room.code).emit('reveal',{kind,answer:room.deck[room.imageIndex]?.answer||''});}
function endByDeck(room){const [a,b]=room.duel;endDuel(room,room.remaining[a]>=room.remaining[b]?a:b,'Картинки категории закончились.');}
function switchAfterAction(room,message){
  const old=room.activeId; settleActive(room);
  if(room.remaining[old]<=0){finish(room,old);return;}
  const next=room.duel.find(id=>id!==old);
  if(room.remaining[next]<=0){finish(room,next);return;}
  room.imageIndex++;
  if(room.imageIndex>=room.deck.length){endByDeck(room);return;}
  startTurn(room,next,message);
}

const CATEGORY_ITEMS = {
  'овощи и фрукты': [
    ['Банан','banana'],['Яблоко','apple'],['Огурец','cucumber'],['Морковь','carrot'],['Помидор','tomato'],['Апельсин','orange fruit'],['Груша','pear'],['Брокколи','broccoli'],['Ананас','pineapple'],['Баклажан','eggplant'],['Авокадо','avocado'],['Артишок','artichoke'],['Романеско','romanesco broccoli']
  ],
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
  'сериалы': [['Во все тяжкие','Breaking Bad television series'],['Друзья','Friends sitcom television series'],['Игра престолов','Game of Thrones television series'],['Очень странные дела','Stranger Things television series'],['Шерлок','Sherlock BBC television series'],['Офис','The Office US television series'],['Доктор Хаус','House M.D. television series'],['Ход королевы','The Queens Gambit television miniseries'],['Бумажный дом','Money Heist television series'],['Уэнсдэй','Wednesday Netflix television series'],['Игра в кальмара','Squid Game television series'],['Симпсоны','The Simpsons television series'],['Теория большого взрыва','The Big Bang Theory television series'],['Чернобыль','Chernobyl HBO miniseries'],['Корона','The Crown television series'],['Мандалорец','The Mandalorian television series'],['Остаться в живых','Lost television series'],['Доктор Кто','Doctor Who television series'],['Пацаны','The Boys television series'],['Очень странные дела','Stranger Things TV series poster']]
};
function getItems(category){
  const key=category.toLocaleLowerCase('ru').replace(/ё/g,'е').trim();
  const normalized=Object.keys(CATEGORY_ITEMS).find(k=>k.replace(/ё/g,'е')===key);
  return normalized ? CATEGORY_ITEMS[normalized] : null;
}
function stripHtml(value=''){return String(value).replace(/<[^>]*>/g,' ').replace(/&nbsp;/g,' ').replace(/&#160;/g,' ').replace(/&amp;/g,'&').replace(/\s+/g,' ').trim();}
function metaValue(meta,key){return stripHtml(meta?.[key]?.value||'');}
// Wikimedia требует настоящий контакт в User-Agent. Задай переменную CONTACT (почта или ссылка на репозиторий).
const USER_AGENT=`TheFloorFriends/3.2 (${process.env.CONTACT||'https://github.com/'})`;
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
let queue=Promise.resolve();
// Все внешние запросы идут по очереди с паузой, чтобы не упираться в лимиты.
function fetchWithTimeout(url,options={},ms=12000){
  const run=async()=>{
    for(let attempt=0;;attempt++){
      await sleep(250);
      const res=await fetch(url,{...options,signal:AbortSignal.timeout(ms),headers:{'User-Agent':USER_AGENT,...(options.headers||{})}});
      if(res.status!==429||attempt>=2)return res;
      const wait=Number(res.headers.get('retry-after'))||3*(attempt+1);
      await sleep(Math.min(wait,15)*1000);
    }
  };
  const result=queue.then(run);
  queue=result.catch(()=>{});
  return result;
}

function normalizeRu(value=''){
  return String(value).toLocaleLowerCase('ru').replace(/ё/g,'е').replace(/[^\p{L}\p{N}]+/gu,' ').trim();
}
// Pexels: бесплатный ключ в PEXELS_KEY, лимит по умолчанию 200 запросов в час.
const pexelsCache=new Map();
async function searchPexels(answer,searchTerm,category,exclude){
  if(!process.env.PEXELS_KEY||/сериал/i.test(category))return [];
  // Английский запрос: из пака (searchTerm) или из встроенных списков. Иначе ищем по-русски.
  let query=searchTerm||answer;
  if(/[а-яё]/i.test(query)){
    const pair=Object.values(CATEGORY_ITEMS).flat().find(([ru])=>normalizeRu(ru)===normalizeRu(answer));
    if(pair)query=pair[1];
  }
  let photos=pexelsCache.get(query);
  if(!photos){
    const url=new URL('https://api.pexels.com/v1/search');
    url.search=new URLSearchParams({query,locale:/[а-яё]/i.test(query)?'ru-RU':'en-US',per_page:'10'});
    const res=await fetchWithTimeout(url,{headers:{Authorization:process.env.PEXELS_KEY.trim()}});
    if(!res.ok)throw new Error(`Pexels: HTTP ${res.status}`);
    photos=(await res.json()).photos||[];
    pexelsCache.set(query,photos);
  }
  return photos.map(p=>({id:`pexels-${p.id}`,category,answer,searchTerm,image:p.src.large,photographer:p.photographer,photographerLink:p.photographer_url,
    photoLink:p.url,license:'Pexels License',licenseLink:'https://www.pexels.com/license/',source:'Pexels',title:p.alt})).filter(x=>!exclude.has(x.id));
}

async function searchWikipedia(lang,term,answer,searchTerm,category,exclude){
  const api=`https://${lang}.wikipedia.org/w/api.php`;
  const url=new URL(api);
  url.search=new URLSearchParams({action:'query',format:'json',generator:'search',gsrsearch:term,gsrnamespace:'0',gsrlimit:'5',
    prop:'pageimages|info',piprop:'thumbnail|name',pithumbsize:'960',pilimit:'5',inprop:'url'});
  const res=await fetchWithTimeout(url);
  if(!res.ok)throw new Error(`Википедия (${lang}): HTTP ${res.status}`);
  const data=await res.json();
  const exact=p=>normalizeRu(p.title)===normalizeRu(term)?0:1;
  const found=Object.values(data.query?.pages||{})
    .sort((a,b)=>exact(a)-exact(b)||a.index-b.index)
    .filter(p=>p.thumbnail&&p.pageimage&&!/\.svg$/i.test(p.pageimage))
    .map(p=>{
      const fileUrl=`${api.replace('/w/api.php','')}/wiki/File:${encodeURIComponent(p.pageimage)}`;
      return {id:`${lang}wiki-${p.pageid}`,category,answer,searchTerm,image:p.thumbnail.source,fileName:p.pageimage,
        photographer:'Автор указан на странице файла',photographerLink:fileUrl,photoLink:fileUrl,
        license:'Проверь на странице файла',licenseLink:fileUrl,source:'Википедия',title:p.title,articleUrl:p.fullurl};
    })
    .filter(x=>!exclude.has(x.id));
  if(!found.length)return [];
  // Автора и лицензию запрашиваем только для первого варианта.
  const first=found[0];
  try{
    const metaUrl=new URL(api);
    metaUrl.search=new URLSearchParams({action:'query',format:'json',titles:`File:${first.fileName}`,prop:'imageinfo',iiprop:'extmetadata'});
    const mr=await fetchWithTimeout(metaUrl,{},8000);
    if(mr.ok){
      const meta=Object.values((await mr.json()).query?.pages||{})[0]?.imageinfo?.[0]?.extmetadata||{};
      first.photographer=metaValue(meta,'Artist')||first.photographer;
      first.license=metaValue(meta,'LicenseShortName')||first.license;
    }
  }catch(e){console.warn('Wikipedia image metadata:',e.message);}
  return found.map(({fileName,...x})=>x);
}

const REJECT=/(?<![\p{L}\p{N}])(map|地图|карта|diagram|схема|logo|логотип|flag|флаг|poster|плакат|screenshot|скриншот|icon|иконка|drawing|рисунок|illustration|иллюстрация|chart|график)(?![\p{L}\p{N}])/iu;
const words=value=>normalizeRu(value).split(' ').filter(Boolean);
async function searchCommons(searchTerm,answer,category,exclude=new Set()){
  const url=new URL('https://commons.wikimedia.org/w/api.php');
  url.searchParams.set('action','query');url.searchParams.set('generator','search');
  url.searchParams.set('gsrsearch',`filetype:bitmap ${searchTerm}`);url.searchParams.set('gsrnamespace','6');url.searchParams.set('gsrlimit','18');
  url.searchParams.set('prop','imageinfo|categories');url.searchParams.set('iiprop','url|extmetadata');url.searchParams.set('iiurlwidth','960');url.searchParams.set('cllimit','10');url.searchParams.set('format','json');url.searchParams.set('origin','*');
  const response=await fetchWithTimeout(url);if(!response.ok)throw new Error(`Wikimedia Commons: HTTP ${response.status}`);
  const data=await response.json();const pages=Object.values(data.query?.pages||{}).sort((a,b)=>a.index-b.index);
  const generic=new Set(['tool','fruit','flower','worker','machine','school','equipment','object']);
  const tokens=words(searchTerm).filter(t=>t.length>2&&!generic.has(t));
  const reject=REJECT;
  return pages.map(page=>{
    const info=page.imageinfo?.[0];if(!info?.thumburl&&!info?.url)return null;
    const meta=info.extmetadata||{};const title=page.title.replace(/^File:/,'').replace(/\.[^.]+$/,'').replace(/[_-]+/g,' ').trim();
    const hay=(title+' '+page.categories?.map(c=>c.title).join(' ')).toLowerCase();
    const titleWords=words(title);
    const titleMatch=tokens.length ? tokens.every(t=>titleWords.some(w=>w===t||w===t+'s'||w===t+'es')) : normalizeRu(title).includes(normalizeRu(searchTerm));
    const matched=titleMatch && !reject.test(title+' '+page.categories?.map(c=>c.title).join(' '));
    const license=metaValue(meta,'LicenseShortName')||'Условия указаны на странице файла';
    const filePage=info.descriptionurl||`https://commons.wikimedia.org/wiki/${encodeURIComponent(page.title.replace(/ /g,'_'))}`;
    return {id:`commons-${page.pageid}`,category,answer,searchTerm,image:info.thumburl||info.url,photographer:metaValue(meta,'Artist')||metaValue(meta,'Credit')||'Автор указан в источнике',photographerLink:filePage,photoLink:filePage,license,licenseLink:metaValue(meta,'LicenseUrl')||filePage,source:'Wikimedia Commons',match:matched,title};
  }).filter(x=>x&&!exclude.has(x.id)&&x.match).slice(0,5);
}
async function searchOpenverse(searchTerm,answer,category,exclude=new Set()){
  const url=new URL('https://api.openverse.org/v1/images/');url.searchParams.set('q',searchTerm);url.searchParams.set('page_size','20');url.searchParams.set('mature','false');
  const response=await fetchWithTimeout(url,{},10000);if(!response.ok)throw new Error(`Openverse: HTTP ${response.status}`);
  const data=await response.json();const tokens=words(searchTerm).filter(t=>t.length>2&&!['tool','fruit','flower','worker','machine','school','equipment','object'].includes(t));
  return (data.results||[]).map(item=>({
    id:`openverse-${item.id}`,category,answer,searchTerm,image:item.thumbnail||item.url,photographer:item.creator||'Автор не указан',photographerLink:item.creator_url||item.foreign_landing_url,photoLink:item.foreign_landing_url||item.detail_url,
    license:item.license||'Лицензия не указана',licenseLink:item.license_url||item.foreign_landing_url,source:'Openverse',match:true,title:item.title,searchText:[item.title,...(item.tags||[]).map(t=>t.name)].join(' ')
  })).filter(x=>x.image&&!exclude.has(x.id)&&!REJECT.test(x.searchText)&&tokens.every(t=>normalizeRu(x.searchText).includes(t))).slice(0,5);
}
// Возвращает { images, errors }: ошибки источников видны ведущему, а не только в логах.
async function searchForItem(answer,searchTerm,category,exclude=new Set(),all=false){
  const errors=[];
  // Перевод из встроенных списков помогает найти слово на англоязычных сайтах.
  const pair=/[а-яё]/i.test(searchTerm)&&Object.values(CATEGORY_ITEMS).flat().find(([ru])=>normalizeRu(ru)===normalizeRu(answer));
  if(pair)searchTerm=pair[1];
  const isRu=/[а-яё]/i.test(searchTerm);
  const sources=[
    ()=>searchPexels(answer,searchTerm,category,exclude),
    ...(isRu?[]:[()=>searchWikipedia('en',searchTerm,answer,searchTerm,category,exclude)]),
    ()=>searchWikipedia('ru',isRu?searchTerm:answer,answer,searchTerm,category,exclude),
    ()=>searchCommons(searchTerm,answer,category,exclude),
    ()=>searchOpenverse(searchTerm,answer,category,exclude)
  ];
  if(all){
    // Варианты со всех сайтов: по 4 с каждого.
    const lists=await Promise.all(sources.map(source=>source().catch(e=>{errors.push(e.message);return [];})));
    const seen=new Set();
    return {images:lists.flatMap(list=>list.slice(0,4)).filter(x=>!seen.has(x.image)&&seen.add(x.image)),errors};
  }
  for(const source of sources){
    try{const images=await source();if(images.length)return {images,errors};}
    catch(e){console.warn('Image search:',answer,e.message);errors.push(e.message);}
  }
  return {images:[],errors};
}
app.get('/api/images',async(req,res)=>{
  const category=String(req.query.q||'').trim().slice(0,100);if(!category)return res.status(400).json({error:'Укажи категорию для поиска.'});
  const items=getItems(category);
  if(!items)return res.status(400).json({error:`Для категории «${category}» пока нет готового списка. Добавь эту категорию в список объектов в настройках проекта или выбери готовую категорию.`});
  try{
    const images=[];
    for(let offset=0;offset<items.length;offset+=3){
      const batch=await Promise.all(items.slice(offset,offset+3).map(async ([answer,searchTerm],j)=>{
        const {images:results}=await searchForItem(answer,searchTerm,category);
        return results.length?{...results[0],difficulty:offset+j+1}:null;
      }));
      images.push(...batch.filter(Boolean));
    }
    const unique=images.filter((item,index,self)=>self.findIndex(other=>other.image===item.image)===index);
    res.json({images:unique,requested:items.length,found:unique.length,source:'Русская Википедия + Wikimedia Commons + Openverse'});
  }catch(e){console.error(e);res.status(502).json({error:'Не удалось получить фотографии из фотокаталогов. Попробуй ещё раз.'});}
});
app.post('/api/pack-images',async(req,res)=>{
  const raw=Array.isArray(req.body?.items)?req.body.items:[];
  // Small chunks keep each request short and avoid timeouts for large packs.
  const items=raw.slice(0,20).map((x)=>({
    category:String(x?.category||'Пак').trim().slice(0,60),
    answer:String(x?.answer||'').trim().slice(0,100),
    searchTerm:String(x?.searchTerm||x?.answer||'').trim().slice(0,120)
  })).filter(x=>x.answer&&x.searchTerm);
  if(!items.length)return res.status(400).json({error:'В паке не найдено слов для поиска.'});
  try{
    const images=[],errors=[];
    for(const [i,item] of items.entries()){
      const found=await searchForItem(item.answer,item.searchTerm,item.category);
      if(found.images.length)images.push({...found.images[0],difficulty:i+1});
      errors.push(...found.errors);
    }
    res.json({images,errors:[...new Set(errors)],requested:items.length,found:images.length});
  }catch(e){console.error(e);res.status(502).json({error:'Не удалось найти фотографии для части пака. Повтори эту партию.'});}
});
app.post('/api/alternatives',async(req,res)=>{
  const q=String(req.body?.q||'').trim().slice(0,120),answer=String(req.body?.answer||'').trim().slice(0,100);
  const exclude=new Set((Array.isArray(req.body?.exclude)?req.body.exclude:[]).map(String).slice(0,100));
  if(!q||!answer)return res.status(400).json({error:'Не хватает данных для замены фотографии.'});
  try{res.json(await searchForItem(answer,q,String(req.body?.category||'Замена').slice(0,60),exclude,true));}
  catch(e){console.error(e);res.status(502).json({error:'Не удалось найти замену фотографии.'});}
});

io.on('connection',socket=>{
  socket.on('rooms:list',({query}={},cb)=>{
    const q=String(query||'').trim().toLowerCase();
    const list=[...rooms.values()]
      .filter(room=>room.visibility==='public'&&room.status==='lobby')
      .map(room=>({name:room.name||('Комната '+room.code),code:room.code,players:candidatesOf(room).length}))
      .filter(room=>!q||room.name.toLowerCase().includes(q)||room.code.toLowerCase().includes(q))
      .sort((a,b)=>a.name.localeCompare(b.name,'ru'));
    cb?.({rooms:list});
  });
  socket.on('room:create',({name,avatar,roomName,visibility,categories,packItems,playerMode,mode,teamCount},cb)=>{
    const n=String(name||'').trim().slice(0,20);const cats=[...new Set((Array.isArray(categories)?categories:[]).map(x=>String(x).trim().slice(0,60)).filter(Boolean))].slice(0,12);
    if(!n||!cats.length)return cb?.({error:'Введи имя ведущего и хотя бы одну категорию.'});
    const safePack=Array.isArray(packItems)?packItems.slice(0,1000).map(x=>({category:String(x.category||'Пак').slice(0,60),answer:String(x.answer||'').slice(0,100),searchTerm:String(x.searchTerm||x.answer||'').slice(0,120)})).filter(x=>x.answer&&x.searchTerm):[];
    const code=makeCode(),token=crypto.randomBytes(24).toString('hex');const room={mode:mode==='teams'?'teams':'solo',teamCount:Math.min(4,Math.max(2,Number(teamCount)||2)),circle:[],name:String(roomName||'').trim().slice(0,60)||'Комната '+code,visibility:visibility==='public'?'public':'private',playerMode:playerMode==='manual'?'manual':'auto',code,hostId:socket.id,players:new Map(),categories:cats,packItems:safePack,deck:[],status:'lobby',duel:[],imageIndex:0,remaining:{},activeId:null,turnStartedAt:null,clock:null,message:'Ждём игроков'};
    room.players.set(socket.id,{id:socket.id,name:n,avatar:cleanAvatar(avatar),token,online:true});rooms.set(code,room);socket.join(code);cb?.({code,token,role:'host'});emitRoom(room);
  });
  socket.on('room:join',({code,name,avatar,token},cb)=>{
    const room=rooms.get(String(code||'').trim().toUpperCase());const n=String(name||'').trim().slice(0,20),resumeToken=String(token||'');
    if(!room)return cb?.({error:'Комната не найдена.'});
    if(!n)return cb?.({error:'Введи имя.'});
    const existing=[...room.players.entries()].find(([,p])=>resumeToken&&p.token===resumeToken);
    if(existing){
      if(existing[1].name.toLowerCase()!==n.toLowerCase())return cb?.({error:'Имя не совпадает с сохранённым участником.'});
      reconnectPlayer(room,existing[0],socket,resumeToken);
      return cb?.({ok:true,code:room.code,token:resumeToken,role:room.hostId===socket.id?'host':'player'});
    }
    if(room.status!=='lobby')return cb?.({error:'Игра уже началась. Для повторного входа нужен сохранённый ключ комнаты на этом устройстве.'});
    if(room.players.size>=11)return cb?.({error:'Максимум 10 игроков плюс ведущий.'});
    if([...room.players.values()].some(p=>p.name.toLowerCase()===n.toLowerCase()))return cb?.({error:'Это имя уже занято.'});
    const newToken=crypto.randomBytes(24).toString('hex');
    const others=everyoneOf(room).map(id=>room.players.get(id));
    const color=[...Array(10).keys()].find(c=>!others.some(p=>p.color===c))??0;
    const sizes=[...Array(room.teamCount).keys()].map(t=>others.filter(p=>p.team===t).length);
    const team=sizes.indexOf(Math.min(...sizes));
    room.players.set(socket.id,{id:socket.id,name:n,avatar:cleanAvatar(avatar),color,team,token:newToken,online:true});socket.join(room.code);
    cb?.({ok:true,code:room.code,token:newToken,role:'player'});emitRoom(room);
  });
  // Игрок выбирает свою команду, ведущий может пересадить любого.
  socket.on('team:set',({playerId,team}={},cb)=>{
    const room=[...rooms.values()].find(r=>r.status==='lobby'&&r.players.has(socket.id));
    const target=room&&(socket.id===room.hostId?String(playerId||''):socket.id);
    const t=Number(team);
    if(!room||room.mode!=='teams'||target===room.hostId||!room.players.has(target)||!Number.isInteger(t)||t<0||t>=room.teamCount)return cb?.({error:'Сейчас нельзя сменить команду.'});
    room.players.get(target).team=t;emitRoom(room);cb?.({ok:true});
  });
  socket.on('game:again',(_,cb)=>{
    const room=[...rooms.values()].find(r=>r.hostId===socket.id&&r.status==='finished');if(!room)return cb?.({error:'Сейчас нельзя начать заново.'});
    stopClock(room);Object.assign(room,{status:'lobby',deck:room.allDeck||room.deck,duel:[],rounds:[],usedCategories:[],circle:[],wins:{},teamWins:{},played:{},credits:[],category:'',winnerId:null,loserId:null,message:''});
    emitRoom(room);cb?.({ok:true});
  });
  socket.on('deck:set',({deck},cb)=>{
    const room=[...rooms.values()].find(r=>r.hostId===socket.id);if(!room||room.status!=='lobby')return cb?.({error:'Только ведущий может подготовить картинки.'});
    if(!Array.isArray(deck))return cb?.({error:'Некорректный список картинок.'});
    const clean=deck.slice(0,1000).filter(x=>x&&typeof x.image==='string'&&(x.image.startsWith('https://')||x.image.startsWith('/img/')||x.image.startsWith('/packimg/'))).map((x,i)=>({id:String(x.id||i),category:String(x.category||'Категория').slice(0,60),answer:String(x.answer||x.category||'Ответ').slice(0,100),image:x.image,photographer:String(x.photographer||'Unsplash').slice(0,100),photographerLink:String(x.photographerLink||x.photoLink||'https://commons.wikimedia.org').slice(0,500),photoLink:String(x.photoLink||'https://commons.wikimedia.org').slice(0,500),license:String(x.license||'Проверь лицензию в источнике').slice(0,120),licenseLink:String(x.licenseLink||x.photoLink||'https://commons.wikimedia.org').slice(0,500),source:String(x.source||'Wikimedia Commons').slice(0,60),title:String(x.title||'').slice(0,180),difficulty:Number(x.difficulty||i+1)}));
    if(clean.length<1)return cb?.({error:'Нужна хотя бы одна подходящая картинка.'});room.deck=clean;room.message=`Подготовлено картинок: ${clean.length}`;emitRoom(room);cb?.({ok:true,count:clean.length});
  });
  socket.on('game:start',(_,cb)=>{
    const room=[...rooms.values()].find(r=>r.hostId===socket.id);if(!room||room.status!=='lobby')return cb?.({error:'Начать игру может только ведущий.'});
    if(candidatesOf(room).length<2)return cb?.({error:`Для дуэли нужны ведущий и 2 игрока. Сейчас игроков: ${candidatesOf(room).length}. Переподключи участников, если кто-то отображается в комнате, но не учитывается.`});if(room.deck.length<1)return cb?.({error:'Сначала найди хотя бы одну картинку.'});
    if(room.mode==='teams'&&new Set(candidatesOf(room).map(id=>teamOf(room,id))).size<2)return cb?.({error:'Нужны игроки хотя бы в двух командах.'});
    room.allDeck=room.deck;room.rounds=[...new Set(room.allDeck.map(x=>x.category))];room.round=0;room.usedCategories=[];room.votes={};room.circle=[];room.teamWins={};room.wins={};room.played={};room.credits=[];
    room.names=Object.fromEntries([...room.players.values()].map(p=>[p.id,p.name]));
    room.nextDuel=null;prepareDuel(room);cb?.({ok:true});
  });
  socket.on('duel:select',({players:selected},cb)=>{
    const room=[...rooms.values()].find(r=>r.hostId===socket.id&&r.status==='selecting');
    if(!room)return cb?.({error:'Сейчас нельзя выбирать игроков.'});
    const ids=Array.isArray(selected)?selected.map(String):[];
    if(ids.length!==2||ids[0]===ids[1]||ids.some(id=>!candidatesOf(room).includes(id)))return cb?.({error:'Выбери двух разных игроков из списка.'});
    if(!allowedPairs(room).some(p=>p.includes(ids[0])&&p.includes(ids[1])))return cb?.({error:'Так нельзя: сначала выходят те, кто ещё не играл, и соперники должны быть из разных команд.'});
    room.nextDuel=ids;prepareDuel(room);cb?.({ok:true});
  });
  socket.on('category:vote',({category},cb)=>{
    const room=[...rooms.values()].find(r=>r.status==='voting'&&r.duel?.includes(socket.id));
    if(!room)return cb?.({error:'Голосовать могут только два выбранных игрока.'});
    const choice=String(category||'');
    if(!(room.availableCategories||[]).includes(choice))return cb?.({error:'Эта категория уже недоступна.'});
    room.votes=room.votes||{};room.votes[socket.id]=choice;
    if(room.duel.every(id=>room.votes[id])){
      const [a,b]=room.duel.map(id=>room.votes[id]);
      const chosen=a===b?a:(Math.random()<0.5?a:b);
      room.category=chosen;room.deck=room.allDeck.filter(x=>x.category===chosen);
      room.imageIndex=0;room.remaining={[room.duel[0]]:60000,[room.duel[1]]:60000};
      room.activeId=null;room.turnStartedAt=null;room.status='ready';
      room.message=a===b?`Оба игрока выбрали «${chosen}».`:`Голоса разделились. Случайно выбрана категория «${chosen}».`;
      delete room.availableCategories;room.votes={};
    }
    emitRoom(room);cb?.({ok:true});
  });
  // Часы запускаются только по кнопке ведущего.
  socket.on('duel:begin',(_,cb)=>{
    const room=[...rooms.values()].find(r=>r.hostId===socket.id&&r.status==='ready');if(!room)return cb?.({error:'Сейчас нельзя начать дуэль.'});
    if(room.countdownTimeout)clearTimeout(room.countdownTimeout);
    room.status='countdown';room.paused=false;room.activeId=null;room.turnStartedAt=null;
    room.countdownEndsAt=Date.now()+3000;room.message='Раунд начинается через 3 секунды.';
    emitRoom(room);cb?.({ok:true});
    room.countdownTimeout=setTimeout(()=>{
      if(room.status!=='countdown')return;
      room.countdownTimeout=null;room.status='playing';
      const [a]=room.duel;startTurn(room,a,`Первый ход — ${nameOf(room,a)}!`);
      room.clock=setInterval(()=>{
        if(room.status!=='playing'||room.paused||!room.activeId||!room.turnStartedAt)return;
        const left=room.remaining[room.activeId]-(Date.now()-room.turnStartedAt);
        if(left<=0){room.remaining[room.activeId]=0;finish(room,room.activeId);}
        else io.to(room.code).emit('timer:tick',{activeId:room.activeId,remaining:{...room.remaining,[room.activeId]:left}});
      },100);
    },3000);
  });
  socket.on('game:pause',(_,cb)=>{
    const room=[...rooms.values()].find(r=>r.hostId===socket.id);
    if(!room||room.status!=='playing')return cb?.({error:'Пауза доступна ведущему во время дуэли.'});
    if(room.passing)return cb?.({error:'Дождись окончания паса.'});
    if(!room.paused){
      settleActive(room);room.paused=true;room.message='Игра на паузе.';
      emitRoom(room);return cb?.({ok:true,paused:true});
    }
    room.paused=false;
    if(room.activeId)startTurn(room,room.activeId,'Игра продолжается!');
    else emitRoom(room);
    cb?.({ok:true,paused:false});
  });
  socket.on('game:skip-round',(_,cb)=>{
    const room=[...rooms.values()].find(r=>r.hostId===socket.id);
    if(!room||!['playing','voting','ready','selecting'].includes(room.status))return cb?.({error:'Пропустить раунд может только ведущий.'});
    stopClock(room);settleActive(room);room.paused=false;room.passing=false;
    room.activeId=null;room.turnStartedAt=null;room.winnerId=null;room.loserId=null;
    // Без выбранной категории меняется только пара игроков.
    if(room.duel.length)markPlayed(room);
    if(room.category&&!room.usedCategories.includes(room.category))room.usedCategories.push(room.category);
    room.round=room.usedCategories.length;
    if(room.round<room.rounds.length){
      room.nextDuel=null;prepareDuel(room,'Ведущий пропустил раунд.');
    }else{
      room.status='finished';room.message='Игра завершена: ведущий пропустил последний раунд.';emitRoom(room);
    }
    cb?.({ok:true});
  });
  socket.on('room:leave',(_,cb)=>{
    const room=[...rooms.values()].find(r=>r.players.has(socket.id));
    if(!room){cb?.({ok:true});return;}
    if(socket.id===room.hostId){
      stopClock(room);rooms.delete(room.code);io.to(room.code).emit('room:closed',{message:'Ведущий закрыл комнату.'});
      for(const id of room.players.keys())io.sockets.sockets.get(id)?.leave(room.code);
      cb?.({ok:true,closed:true});return;
    }
    removePlayer(room,socket.id,`Игрок ${room.players.get(socket.id)?.name||''} вышел.`);
    socket.leave(room.code);cb?.({ok:true});
  });
  socket.on('duel:correct',(_,cb)=>{
    const pausedRoom=[...rooms.values()].find(r=>r.duel?.includes(socket.id)&&r.status==='playing');if(pausedRoom?.paused)return cb?.({error:'Игра на паузе.'});
    const room=[...rooms.values()].find(r=>r.hostId===socket.id);if(!room||room.status!=='playing'||!room.activeId)return cb?.({error:'Сейчас нельзя подтвердить ответ.'});
    if(room.paused)return cb?.({error:'Игра на паузе.'});
    if(room.passing)return cb?.({error:'Подожди, идёт пас.'});
    reveal(room,'correct');switchAfterAction(room,`Верно! Следующая картинка. Ход переходит сопернику.`);cb?.({ok:true});
  });
  socket.on('duel:incorrect',(_,cb)=>{
    const pausedRoom=[...rooms.values()].find(r=>r.duel?.includes(socket.id)&&r.status==='playing');if(pausedRoom?.paused)return cb?.({error:'Игра на паузе.'});
    const room=[...rooms.values()].find(r=>r.hostId===socket.id);if(!room||room.status!=='playing'||!room.activeId)return cb?.({error:'Сейчас нельзя отметить ответ.'});
    if(room.paused)return cb?.({error:'Игра на паузе.'});
    if(room.passing)return cb?.({error:'Подожди, идёт пас.'});
    reveal(room,'wrong');switchAfterAction(room,'Ответ неверный. Следующая картинка — ход соперника.');cb?.({ok:true});
  });
  // Пас нажимает только ведущий. Часы игрока идут все 3 секунды, потом он получает новую картинку.
  socket.on('duel:pass',(_,cb)=>{
    const pausedRoom=[...rooms.values()].find(r=>r.duel?.includes(socket.id)&&r.status==='playing');if(pausedRoom?.paused)return cb?.({error:'Игра на паузе.'});
    const room=[...rooms.values()].find(r=>r.hostId===socket.id&&r.status==='playing');if(!room||!room.activeId)return cb?.({error:'Пас может нажать только ведущий во время дуэли.'});
    if(room.paused)return cb?.({error:'Игра на паузе.'});
    if(room.passing)return cb?.({error:'Пас уже идёт.'});
    room.passing=true;room.message='Пас! 3 секунды…';reveal(room,'pass');emitRoom(room);
    room.passTimer=setTimeout(()=>{
      if(room.status!=='playing')return;
      room.passing=false;
      // Если время вышло во время паса, это поражение.
      if(room.remaining[room.activeId]-(room.turnStartedAt?Date.now()-room.turnStartedAt:0)<=0){room.remaining[room.activeId]=0;finish(room,room.activeId);return;}
      room.imageIndex++;
      if(room.imageIndex>=room.deck.length){settleActive(room);endByDeck(room);return;}
      room.message=`Ход игрока ${room.players.get(room.activeId)?.name||''}`;emitRoom(room);
    },3000);
    cb?.({ok:true});
  });
  socket.on('disconnect',()=>{
    for(const [code,room] of rooms){
      const player=room.players.get(socket.id);if(!player)continue;
      player.online=false;
      if(room.status==='playing'&&room.activeId===socket.id)settleActive(room);
      const id=socket.id;player.disconnectTimer=setTimeout(()=>{if(!player.online&&room.players.get(id)===player)removePlayer(room,id,`Игрок ${player.name} не вернулся.`);},RECONNECT_GRACE_MS);
      emitRoom(room);
    }
  });
});
const port=process.env.PORT||3000;
// Если база задана, но недоступна, не запускаемся: иначе паки молча писались бы на временный диск.
initStorage().then(()=>server.listen(port,()=>console.log(`THE FLOOR: FRIENDS listening on ${port}`)))
  .catch(e=>{console.error('Не удалось открыть хранилище паков:',e.message);process.exit(1);});
