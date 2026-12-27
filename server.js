require('dotenv').config();
const express = require('express');
const http = require('http');
const path = require('path');
const { Server } = require('socket.io');
const crypto = require('crypto');

const app = express();
const server = http.createServer(app);
const io = new Server(server);
app.use(express.json({limit:'2mb'}));
// Serve index.html from the project root (matches the GitHub layout used in the first version).
app.get('/', (_req,res) => res.sendFile(path.join(__dirname,'index.html')));

const rooms = new Map();
const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function makeCode(){ let c; do { c=Array.from({length:5},()=>alphabet[crypto.randomInt(alphabet.length)]).join(''); } while(rooms.has(c)); return c; }
function players(room){ return [...room.players.values()].map(p=>({id:p.id,name:p.name,isHost:p.id===room.hostId})); }
function publicRoom(room){
  const now=Date.now();
  let remaining={...room.remaining};
  if(room.status==='playing' && room.activeId && room.turnStartedAt){
    remaining[room.activeId]=Math.max(0,remaining[room.activeId]-(now-room.turnStartedAt));
  }
  return {code:room.code,hostId:room.hostId,players:players(room),categories:room.categories,status:room.status,imageIndex:room.imageIndex,winnerId:room.winnerId||null,loserId:room.loserId||null,
    deck:room.deck.map((x,i)=>({id:x.id,category:x.category,image:x.image,photographer:x.photographer,photoLink:x.photoLink,order:i+1})),
    duel:room.duel,activeId:room.activeId,remaining,passPenaltyMs:3000,message:room.message};
}
function emitRoom(room){io.to(room.code).emit('room:update',publicRoom(room)); if(room.hostId){const current=room.deck[room.imageIndex];io.to(room.hostId).emit('host:answer',{answer:current?.answer||null,imageIndex:room.imageIndex,status:room.status});}}
function stopClock(room){if(room.clock){clearInterval(room.clock);room.clock=null;}}
function finish(room,loserId){stopClock(room);room.status='finished';room.loserId=loserId;room.winnerId=room.duel.find(id=>id!==loserId);room.activeId=null;room.turnStartedAt=null;const loser=room.players.get(loserId),winner=room.players.get(room.winnerId);room.message=`Время ${loser?.name||'игрока'} закончилось. Победитель: ${winner?.name||'—'}!`;emitRoom(room);}
function settleActive(room){if(!room.activeId||!room.turnStartedAt)return;const elapsed=Date.now()-room.turnStartedAt;room.remaining[room.activeId]=Math.max(0,room.remaining[room.activeId]-elapsed);room.turnStartedAt=null;}
function startTurn(room,id,message){room.activeId=id;room.turnStartedAt=Date.now();room.message=message||`Ход игрока ${room.players.get(id)?.name||''}`;emitRoom(room);}
function switchAfterAction(room,message){
  const old=room.activeId; settleActive(room);
  if(room.remaining[old]<=0){finish(room,old);return;}
  const next=room.duel.find(id=>id!==old);
  if(room.remaining[next]<=0){finish(room,next);return;}
  room.imageIndex++;
  if(room.imageIndex>=room.deck.length){room.status='finished';stopClock(room);room.activeId=null;room.turnStartedAt=null;room.message='Картинки закончились! Победитель определяется по оставшемуся времени.';room.winnerId=room.remaining[room.duel[0]]>=room.remaining[room.duel[1]]?room.duel[0]:room.duel[1];room.loserId=room.winnerId===room.duel[0]?room.duel[1]:room.duel[0];emitRoom(room);return;}
  startTurn(room,next,message);
}

const CATEGORY_ITEMS = {
  'овощи и фрукты': [
    ['Банан','banana'],['Яблоко','apple'],['Огурец','cucumber'],['Морковь','carrot'],['Помидор','tomato'],
    ['Апельсин','orange fruit'],['Груша','pear'],['Брокколи','broccoli'],['Ананас','pineapple'],['Баклажан','eggplant'],
    ['Авокадо','avocado'],['Артишок','artichoke'],['Романеско','romanesco broccoli']
  ],
  'фрукты': [['Банан','banana'],['Яблоко','apple'],['Апельсин','orange fruit'],['Груша','pear'],['Клубника','strawberry'],['Ананас','pineapple'],['Манго','mango'],['Гранат','pomegranate'],['Питахайя','dragon fruit'],['Рамбутан','rambutan']],
  'овощи': [['Огурец','cucumber'],['Морковь','carrot'],['Помидор','tomato'],['Брокколи','broccoli'],['Перец','bell pepper'],['Баклажан','eggplant'],['Цветная капуста','cauliflower'],['Артишок','artichoke'],['Романеско','romanesco broccoli']],
  'инструменты': [['Молоток','hammer tool'],['Отвёртка','screwdriver'],['Плоскогубцы','pliers'],['Дрель','power drill'],['Циркулярная пила','circular saw'],['Шлифовальная машинка','angle grinder'],['Рубанок','hand planer'],['Торцовочная пила','miter saw']],
  'животные': [['Кошка','cat'],['Собака','dog'],['Лошадь','horse'],['Жираф','giraffe'],['Енот','raccoon'],['Капибара','capybara'],['Аксолотль','axolotl'],['Утконос','platypus']],
  'транспорт': [['Машина','car'],['Автобус','bus'],['Велосипед','bicycle'],['Мотоцикл','motorcycle'],['Трактор','tractor'],['Экскаватор','excavator'],['Трамвай','tram'],['Монорельс','monorail']],
  'музыкальные инструменты': [['Гитара','guitar'],['Барабан','drum'],['Скрипка','violin'],['Труба','trumpet'],['Арфа','harp'],['Саксофон','saxophone'],['Аккордеон','accordion'],['Диджериду','didgeridoo']]
};
function getItems(category){
  const key=category.toLocaleLowerCase('ru').replace(/ё/g,'е').trim();
  const normalized=Object.keys(CATEGORY_ITEMS).find(k=>k.replace(/ё/g,'е')===key);
  return normalized ? CATEGORY_ITEMS[normalized] : null;
}

app.get('/api/images',async(req,res)=>{
  const key=process.env.UNSPLASH_ACCESS_KEY;
  const q=String(req.query.q||'').trim().slice(0,100);
  if(!q)return res.status(400).json({error:'Укажи категорию для поиска.'});
  if(!key)return res.status(503).json({error:'На Render не задан UNSPLASH_ACCESS_KEY.'});
  try{
    const items=getItems(q);
    const images=[];
    if(items){
      // For known broad themes, search each named object separately.
      for(const [answer,searchTerm] of items.slice(0,20)){
        const url=new URL('https://api.unsplash.com/search/photos');
        url.searchParams.set('query',searchTerm);url.searchParams.set('per_page','5');
        url.searchParams.set('content_filter','high');url.searchParams.set('orientation','landscape');
        const r=await fetch(url,{headers:{Authorization:`Client-ID ${key}`}});
        if(!r.ok)throw new Error(`Unsplash вернул статус ${r.status}`);
        const data=await r.json();const photo=(data.results||[]).find(p=>p?.urls?.regular);
        if(photo)images.push({id:photo.id,category:q,answer,searchTerm,image:photo.urls.regular,photographer:photo.user.name,photographerLink:(photo.user.links?.html||'https://unsplash.com')+'?utm_source=the_floor_friends&utm_medium=referral',photoLink:photo.links.html+'?utm_source=the_floor_friends&utm_medium=referral'});
      }
    } else {
      // For custom themes, use Unsplash captions as suggested answers for host review.
      const url=new URL('https://api.unsplash.com/search/photos');url.searchParams.set('query',q);url.searchParams.set('per_page','20');
      url.searchParams.set('content_filter','high');url.searchParams.set('orientation','landscape');
      const r=await fetch(url,{headers:{Authorization:`Client-ID ${key}`}});if(!r.ok)throw new Error(`Unsplash вернул статус ${r.status}`);
      const data=await r.json();
      for(const photo of (data.results||[]))if(photo?.urls?.regular)images.push({id:photo.id,category:q,answer:photo.alt_description||photo.description||q,searchTerm:q,image:photo.urls.regular,photographer:photo.user.name,photographerLink:(photo.user.links?.html||'https://unsplash.com')+'?utm_source=the_floor_friends&utm_medium=referral',photoLink:photo.links.html+'?utm_source=the_floor_friends&utm_medium=referral'});
    }
    res.json({images});
  }catch(e){res.status(502).json({error:'Не удалось получить фотографии. Попробуй ещё раз.'});}
});

io.on('connection',socket=>{
  socket.on('room:create',({name,categories},cb)=>{
    const n=String(name||'').trim().slice(0,20);const cats=[...new Set((Array.isArray(categories)?categories:[]).map(x=>String(x).trim().slice(0,60)).filter(Boolean))].slice(0,12);
    if(!n||!cats.length)return cb?.({error:'Введи имя ведущего и хотя бы одну категорию.'});
    const code=makeCode();const room={code,hostId:socket.id,players:new Map(),categories:cats,deck:[],status:'lobby',duel:[],imageIndex:0,remaining:{},activeId:null,turnStartedAt:null,clock:null,message:'Ждём игроков'};
    room.players.set(socket.id,{id:socket.id,name:n});rooms.set(code,room);socket.join(code);cb?.({code});emitRoom(room);
  });
  socket.on('room:join',({code,name},cb)=>{
    const room=rooms.get(String(code||'').trim().toUpperCase());const n=String(name||'').trim().slice(0,20);
    if(!room)return cb?.({error:'Комната не найдена.'});if(!n)return cb?.({error:'Введи имя.'});if(room.status!=='lobby')return cb?.({error:'Игра уже началась.'});if(room.players.size>=11)return cb?.({error:'Максимум 10 игроков плюс ведущий.'});if([...room.players.values()].some(p=>p.name.toLowerCase()===n.toLowerCase()))return cb?.({error:'Это имя уже занято.'});
    room.players.set(socket.id,{id:socket.id,name:n});socket.join(room.code);cb?.({ok:true,code:room.code});emitRoom(room);
  });
  socket.on('deck:set',({deck},cb)=>{
    const room=[...rooms.values()].find(r=>r.hostId===socket.id);if(!room||room.status!=='lobby')return cb?.({error:'Только ведущий может подготовить картинки.'});
    if(!Array.isArray(deck))return cb?.({error:'Некорректный список картинок.'});
    const clean=deck.slice(0,100).filter(x=>x&&typeof x.image==='string'&&x.image.startsWith('https://')).map((x,i)=>({id:String(x.id||i),category:String(x.category||'Категория').slice(0,60),answer:String(x.answer||x.category||'Ответ').slice(0,100),image:x.image,photographer:String(x.photographer||'Unsplash').slice(0,100),photographerLink:String(x.photographerLink||'https://unsplash.com').slice(0,500),photoLink:String(x.photoLink||'https://unsplash.com').slice(0,500)}));
    if(clean.length<2)return cb?.({error:'Оставь хотя бы 2 подходящие картинки.'});room.deck=clean;room.message=`Подготовлено картинок: ${clean.length}`;emitRoom(room);cb?.({ok:true,count:clean.length});
  });
  socket.on('game:start',(_,cb)=>{
    const room=[...rooms.values()].find(r=>r.hostId===socket.id);if(!room||room.status!=='lobby')return cb?.({error:'Начать игру может только ведущий.'});
    const candidates=[...room.players.keys()].filter(id=>id!==room.hostId);
    if(candidates.length<2)return cb?.({error:'Нужны ведущий и минимум два игрока для дуэли.'});if(room.deck.length<2)return cb?.({error:'Сначала найди и одобри минимум 2 картинки.'});
    const shuffled=candidates.sort(()=>Math.random()-.5);room.duel=shuffled.slice(0,2);room.remaining={[room.duel[0]]:60000,[room.duel[1]]:60000};room.imageIndex=0;room.status='playing';
    const a=room.players.get(room.duel[0]).name,b=room.players.get(room.duel[1]).name;startTurn(room,room.duel[0],`Дуэль: ${a} против ${b}. Первый ход — ${a}!`);
    room.clock=setInterval(()=>{if(room.status!=='playing'||!room.activeId)return;const left=room.remaining[room.activeId]-(Date.now()-room.turnStartedAt);if(left<=0){room.remaining[room.activeId]=0;finish(room,room.activeId);}else io.to(room.code).emit('timer:tick',{activeId:room.activeId,remaining:{...room.remaining,[room.activeId]:left}});},100);
    cb?.({ok:true});
  });
  socket.on('duel:correct',(_,cb)=>{
    const room=[...rooms.values()].find(r=>r.hostId===socket.id);if(!room||room.status!=='playing'||!room.activeId)return cb?.({error:'Сейчас нельзя подтвердить ответ.'});
    switchAfterAction(room,`Верно! Следующая картинка. Ход переходит сопернику.`);cb?.({ok:true});
  });
  socket.on('duel:incorrect',(_,cb)=>{
    const room=[...rooms.values()].find(r=>r.hostId===socket.id);if(!room||room.status!=='playing'||!room.activeId)return cb?.({error:'Сейчас нельзя отметить ответ.'});
    switchAfterAction(room,'Ответ неверный. Следующая картинка — ход соперника.');cb?.({ok:true});
  });
  socket.on('duel:pass',(_,cb)=>{
    const room=[...rooms.values()].find(r=>r.status==='playing'&&r.players.has(socket.id));if(!room||room.activeId!==socket.id)return cb?.({error:'Сейчас не твой ход.'});
    settleActive(room);room.remaining[socket.id]=Math.max(0,room.remaining[socket.id]-3000);
    if(room.remaining[socket.id]<=0){finish(room,socket.id);return cb?.({ok:true});}
    switchAfterAction(room,`Пас: штраф 3 секунды. Ход переходит сопернику.`);cb?.({ok:true});
  });
  socket.on('disconnect',()=>{
    for(const [code,room] of rooms){if(!room.players.has(socket.id))continue;
      if(room.status==='playing'&&room.duel.includes(socket.id)){settleActive(room);const other=room.duel.find(id=>id!==socket.id);finish(room,socket.id);room.message=`Игрок отключился. Победитель: ${room.players.get(other)?.name||'—'}.`;emitRoom(room);}
      room.players.delete(socket.id);if(room.players.size===0){stopClock(room);rooms.delete(code);}else emitRoom(room);
    }
  });
});
const port=process.env.PORT||3000;server.listen(port,()=>console.log(`THE FLOOR: FRIENDS listening on ${port}`));
