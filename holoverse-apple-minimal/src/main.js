import './style.css';
import { HandLandmarker } from '@mediapipe/tasks-vision';
import visionWasmLoader from '@mediapipe/tasks-vision/vision_wasm_internal.js?url';
import visionWasmBinary from '@mediapipe/tasks-vision/vision_wasm_internal.wasm?url';

const games = [
  {id:'fruit',name:'Fruit Slash',desc:'Swipe through flying fruit and avoid the bombs.',cat:'skill',label:'Precision',icon:'🍉',bg:'#fff0e8',a:'#ffd3bd',b:'#f8b8a5',how:'Swipe your index finger through fruit. Avoid the dark bombs.'},
  {id:'racer',name:'Hand Racer',desc:'Steer through traffic and collect the glowing tokens.',cat:'action',label:'Arcade',icon:'🏎️',bg:'#e8f0ff',a:'#c9dcff',b:'#b7c9ed',how:'Move your index finger left and right to steer your car.'},
  {id:'space',name:'Space Shooter',desc:'Defend your sector from incoming space invaders.',cat:'action',label:'Shooter',icon:'🚀',bg:'#eeeaff',a:'#d8d0ff',b:'#c6c2ed',how:'Move your hand to aim. Pinch and release to fire.'},
  {id:'basket',name:'Basket Shot',desc:'Find the angle and flick the ball into the hoop.',cat:'skill',label:'Sports',icon:'🏀',bg:'#fff3e2',a:'#ffdfad',b:'#f3c99a',how:'Move your hand to aim. Pinch and release to shoot.'},
  {id:'archer',name:'Gesture Archer',desc:'Aim carefully and hit the floating targets.',cat:'skill',label:'Aim',icon:'🏹',bg:'#eaf4ec',a:'#cce5d0',b:'#b7d4c0',how:'Move your index finger to aim. Pinch to release an arrow.'},
  {id:'bubble',name:'Bubble Pop',desc:'Pop the bubbles before they drift away.',cat:'casual',label:'Casual',icon:'🫧',bg:'#e7f5ff',a:'#c6e9ff',b:'#b5d9f2',how:'Point at a bubble, then pinch and release to pop it.'},
  {id:'brick',name:'Brick Breaker',desc:'Keep the ball in play and clear every block.',cat:'skill',label:'Classic',icon:'🧱',bg:'#f0edff',a:'#d9d0ff',b:'#c8c0ed',how:'Move your hand left and right to control the paddle.'},
  {id:'sky',name:'Sky Flyer',desc:'Guide your little flyer through the cloud gates.',cat:'casual',label:'Endless',icon:'🛩️',bg:'#e9f5fa',a:'#cde9f2',b:'#b9d9e8',how:'Move your hand up and down to guide the aircraft.'},
  {id:'blade',name:'Neon Blade',desc:'Slice the incoming training orbs with quick swipes.',cat:'action',label:'Reflex',icon:'⚔️',bg:'#fcecf1',a:'#f6c9d7',b:'#edb6ca',how:'Swipe quickly across the glowing orbs to slice them.'},
  {id:'bowling',name:'Hand Bowling',desc:'Line up your throw and knock down the pins.',cat:'casual',label:'Sports',icon:'🎳',bg:'#f2f0e9',a:'#ddd8c8',b:'#cfc9b9',how:'Move to aim, then pinch and release to roll.'}
];

const grid=document.querySelector('#game-grid');
const modal=document.querySelector('#game-modal');
const canvas=document.querySelector('#game-canvas');
const ctx=canvas.getContext('2d');
const video=document.querySelector('#camera-video');
const handCanvas=document.querySelector('#hand-canvas');
const hctx=handCanvas.getContext('2d');
const overlay=document.querySelector('#game-overlay');
const toastEl=document.querySelector('#toast');
const profileModal=document.querySelector('#profile-modal');
let current=null, running=false, score=0, bests=loadBests();
let handLandmarker=null, cameraStream=null, cameraOn=false, hand={x:.5,y:.5,pinch:false,open:false,fist:false,seen:false,swipe:0}, prevHand=null;
let cameraStarting=false;
let handTrackingFrame=0;
let lastHandInferenceAt=0;
let modalOpener=null;
let entities=[], particles=[], scorePopups=[], pointerTrail=[], lastTime=0, elapsed=0, spawnTimer=0, raf=0, gestureCooldown=0, gameOver=false;

const backendUsername = (() => {
  try {
    let username=localStorage.getItem('holo-player');
    if(!username){username=`player-${crypto.randomUUID().slice(0,8)}`;localStorage.setItem('holo-player',username)}
    return username;
  } catch {
    return 'guest';
  }
})();

const profileStorageKey=`holo-profile:${backendUsername}`;
let playerProfile=(()=>{try{return JSON.parse(localStorage.getItem(profileStorageKey)||'{}')}catch{return {}}})();
function paintProfile(){
  const displayName=playerProfile.displayName||backendUsername;
  const button=document.querySelector('#open-profile');
  button.textContent=displayName;
  button.style.setProperty('--profile-color',playerProfile.accentColor||'#1769e0');
}
paintProfile();
document.querySelector('#open-profile').addEventListener('click',async()=>{
  document.querySelector('#profile-name').value=playerProfile.displayName||'';
  document.querySelector('#profile-color').value=playerProfile.accentColor||'#1769e0';
  document.querySelector('#profile-status').textContent='';
  profileModal.classList.remove('hidden');
  document.querySelector('#profile-name').focus();
  try{
    const response=await fetch(`/api/profiles/${encodeURIComponent(backendUsername)}`);
    if(response.ok){const result=await response.json();playerProfile={...playerProfile,...result.profile};document.querySelector('#profile-name').value=playerProfile.displayName||'';document.querySelector('#profile-color').value=playerProfile.accentColor||'#1769e0';paintProfile()}
  }catch{}
});
function closeProfile(){profileModal.classList.add('hidden')}
document.querySelector('#close-profile').addEventListener('click',closeProfile);
profileModal.addEventListener('click',event=>{if(event.target===profileModal)closeProfile()});
document.querySelector('#profile-form').addEventListener('submit',async event=>{
  event.preventDefault();
  const displayName=document.querySelector('#profile-name').value.trim().slice(0,32);
  const accentColor=document.querySelector('#profile-color').value;
  const status=document.querySelector('#profile-status');
  if(!displayName)return;
  const submit=event.currentTarget.querySelector('[type="submit"]');submit.disabled=true;status.textContent='Saving…';
  try{
    const response=await fetch('/api/profiles',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username:backendUsername,displayName,accentColor})});
    if(!response.ok)throw new Error('Profile save failed');
    playerProfile={...await response.json(),accentColor};
    localStorage.setItem(profileStorageKey,JSON.stringify(playerProfile));paintProfile();status.textContent='Profile saved online.';
  }catch{status.textContent='Could not reach the online profile service. Try again.'}
  finally{submit.disabled=false}
});

async function saveGameSession(game, finalScore, durationSeconds) {
  try {
    await fetch('/api/sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: backendUsername,
        gameId: game.id,
        score: finalScore,
        durationSeconds
      })
    });
  } catch (error) {
    console.warn('Backend session save failed', error);
  }
}

class CameraSetupError extends Error{
  constructor(code){
    super(code);
    this.name='CameraSetupError';
    this.code=code;
  }
}

function loadBests(){
  try{
    const stored=JSON.parse(localStorage.getItem('holo-bests')||'{}');
    return stored&&typeof stored==='object'&&!Array.isArray(stored)?stored:{};
  }catch(error){
    try{localStorage.removeItem('holo-bests')}catch(storageError){}
    return {};
  }
}

function getVisionFileset(){
  return {wasmLoaderPath:visionWasmLoader,wasmBinaryPath:visionWasmBinary};
}

function toast(message){toastEl.textContent=message;toastEl.classList.add('show');setTimeout(()=>toastEl.classList.remove('show'),2300)}
async function loadLeaderboard(gameId){
  const list=document.querySelector('#leaderboard-list');
  const status=document.querySelector('#leaderboard-status');
  status.textContent='Loading…';list.replaceChildren();
  try{
    const response=await fetch(`/api/leaderboard/${encodeURIComponent(gameId)}?limit=5`);
    if(!response.ok)throw new Error('Leaderboard request failed');
    const {leaderboard=[]}=await response.json();
    if(current?.id!==gameId)return;
    if(!leaderboard.length){status.textContent='No scores yet';return}
    status.textContent='Live';
    leaderboard.forEach((entry,index)=>{
      const row=document.createElement('li');
      const rank=document.createElement('span');rank.className='score-rank';rank.textContent=String(index+1).padStart(2,'0');
      const name=document.createElement('span');name.className='score-name';name.textContent=entry.displayName||entry.username;
      const points=document.createElement('strong');points.textContent=String(entry.score);
      row.append(rank,name,points);list.append(row);
    });
  }catch{
    if(current?.id===gameId)status.textContent='Online scores unavailable';
  }
}
let revealObserver=null;
if('IntersectionObserver' in window){
  revealObserver=new IntersectionObserver(entries=>{
    entries.forEach(entry=>{
      if(entry.isIntersecting){
        entry.target.classList.add('revealed');
        revealObserver.unobserve(entry.target);
      }
    });
  },{threshold:.12});
}

function renderGames(filter='all'){
  grid.innerHTML='';
  games.filter(g=>filter==='all'||g.cat===filter).forEach((g,i)=>{
    const card=document.createElement('article');card.className='game-card reveal-ready';card.tabIndex=0;card.setAttribute('role','button');card.setAttribute('aria-label',`Play ${g.name}`);
    card.innerHTML=`<div class="game-art" style="--art-bg:${g.bg};--art-a:${g.a};--art-b:${g.b}"><span class="art-number">${String(games.indexOf(g)+1).padStart(2,'0')} / 10</span><span class="art-symbol">${g.icon}</span><span class="play-tag">PLAY ↗</span></div><div class="game-info"><div class="game-title-row"><h3>${g.name}</h3><span class="game-arrow">↗</span></div><p>${g.desc}</p><div class="game-meta"><span class="category-pill">${g.label}</span><span>Hand controlled</span></div></div>`;
    card.addEventListener('click',()=>openGame(g));card.addEventListener('keydown',e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();openGame(g)}});
    grid.appendChild(card);
    revealObserver?.observe(card);
  });
}
renderGames();
if(revealObserver){
  document.querySelectorAll('.section-heading,.filter-row,.how-intro,.step').forEach(el=>{
    el.classList.add('reveal-ready');
    revealObserver.observe(el);
  });
  document.querySelectorAll('.game-card').forEach(card=>revealObserver.observe(card));
}
const heroArt=document.querySelector('.hero-art');
const heroCard=document.querySelector('.hero-card-front');
if(heroArt&&heroCard&&!window.matchMedia('(prefers-reduced-motion: reduce)').matches){
  let pointerFrame=0;
  heroArt.addEventListener('pointermove',event=>{
    if(event.pointerType==='touch'||pointerFrame)return;
    pointerFrame=requestAnimationFrame(()=>{
      pointerFrame=0;
      const bounds=heroArt.getBoundingClientRect();
      const x=(event.clientX-bounds.left)/bounds.width-.5;
      const y=(event.clientY-bounds.top)/bounds.height-.5;
      heroCard.style.setProperty('--pointer-x',`${x*9}px`);
      heroCard.style.setProperty('--pointer-y',`${y*9}px`);
      heroCard.style.setProperty('--tilt-x',`${x*7}deg`);
      heroCard.style.setProperty('--tilt-y',`${-y*7}deg`);
    });
  });
  heroArt.addEventListener('pointerleave',()=>{
    heroCard.style.setProperty('--pointer-x','0px');
    heroCard.style.setProperty('--pointer-y','0px');
    heroCard.style.setProperty('--tilt-x','0deg');
    heroCard.style.setProperty('--tilt-y','0deg');
  });
  grid.addEventListener('pointermove',event=>{
    if(event.pointerType==='touch')return;
    const card=event.target.closest('.game-card');
    if(!card)return;
    const bounds=card.getBoundingClientRect();
    card.style.setProperty('--tilt-x',`${((event.clientX-bounds.left)/bounds.width-.5)*5}deg`);
    card.style.setProperty('--tilt-y',`${(.5-(event.clientY-bounds.top)/bounds.height)*5}deg`);
  });
  grid.addEventListener('pointerout',event=>{
    const card=event.target.closest('.game-card');
    if(card&&!card.contains(event.relatedTarget)){
      card.style.removeProperty('--tilt-x');
      card.style.removeProperty('--tilt-y');
    }
  });
}
document.querySelectorAll('.filter').forEach(b=>b.addEventListener('click',()=>{document.querySelectorAll('.filter').forEach(x=>x.classList.remove('active'));b.classList.add('active');renderGames(b.dataset.filter)}));

function openGame(g){
  modalOpener=document.activeElement;
  current=g;score=0;elapsed=0;gameOver=false;entities=[];particles=[];scorePopups=[];pointerTrail=[];spawnTimer=0;updateStats();
  document.querySelector('#modal-title').textContent=g.name;
  document.querySelector('#modal-category').textContent=`GAME ${String(games.indexOf(g)+1).padStart(2,'0')}  /  ${g.label.toUpperCase()}`;
  document.querySelector('#game-instructions').textContent=g.how;
  document.querySelector('#overlay-title').textContent='Ready when you are.';
  document.querySelector('#overlay-copy').textContent=cameraOn?'Move your hand into view, then start playing.':'Enable the camera for hand control, or use your mouse/touch.';
  document.querySelector('#start-game').innerHTML='Start game <span>→</span>';
  overlay.classList.remove('hidden');modal.classList.remove('hidden');drawScene(0);loadLeaderboard(g.id);
  document.querySelector('#close-game').focus();
}
function closeGame(){
  running=false;cancelAnimationFrame(raf);modal.classList.add('hidden');current=null;
  if(modalOpener?.isConnected)modalOpener.focus();
  modalOpener=null;
}
document.querySelector('#close-game').addEventListener('click',closeGame);
modal.addEventListener('click',e=>{if(e.target===modal)closeGame()});
document.querySelector('#start-game').addEventListener('click',startGame);
document.querySelector('#restart-game').addEventListener('click',startGame);
document.querySelector('#camera-toggle').addEventListener('click',toggleCamera);
document.querySelector('#open-camera').addEventListener('click',toggleCamera);
document.querySelector('#hero-camera').addEventListener('click',toggleCamera);

function updateStats(){document.querySelector('#score').textContent=score;document.querySelector('#best').textContent=bests[current?.id]||0;document.querySelector('#time').textContent=Math.max(0,Math.ceil(60-elapsed))}
function addScore(n=1){
  score+=n;
  const p=pointer();
  scorePopups.push({x:p.x,y:p.y,text:`+${n}`,life:36,maxLife:36});
  if(current&&score>(bests[current.id]||0)){
    bests[current.id]=score;
    try{localStorage.setItem('holo-bests',JSON.stringify(bests))}catch(error){}
  }
  updateStats();
}
function startGame(){
  if(!current)return;
  cancelAnimationFrame(raf);
  running=true;gameOver=false;elapsed=0;score=0;entities=[];particles=[];scorePopups=[];pointerTrail=[];spawnTimer=0;gestureCooldown=0;prevHand={...hand};mouse.clicked=false;mouse.prevX=mouse.x;mouse.prevY=mouse.y;updateStats();
  overlay.classList.add('hidden');spawn();lastTime=performance.now();raf=requestAnimationFrame(loop);
}
function endGame(){
  running=false;gameOver=true;overlay.classList.remove('hidden');
  document.querySelector('#overlay-title').textContent='Nice playing.';
  document.querySelector('#overlay-copy').textContent=`You scored ${score}. Your best is ${bests[current.id]||score}.`;
  document.querySelector('#start-game').innerHTML='Play again <span>→</span>';
  saveGameSession(current, score, Math.round(elapsed)).then(()=>loadLeaderboard(current.id));
  drawScene(0);
}

function pointer(){return hand.seen?{x:hand.x*canvas.width,y:hand.y*canvas.height}:{x:mouse.x,y:mouse.y}}
function spawn(){
  const w=canvas.width,h=canvas.height;
  if(current.id==='fruit'||current.id==='blade'){entities.push({type:Math.random()<(current.id==='fruit'?.17:.08)?'bad':'target',x:90+Math.random()*(w-180),y:h+30,vx:(Math.random()-.5)*2,vy:-6-Math.random()*3,r:current.id==='fruit'?25:22,life:0})}
  else if(current.id==='racer'){if(Math.random()<.78)entities.push({type:'car',x:[w*.25,w*.5,w*.75][Math.floor(Math.random()*3)],y:-60,r:27,vy:3+elapsed*.07});else entities.push({type:'coin',x:[w*.25,w*.5,w*.75][Math.floor(Math.random()*3)],y:-30,r:12,vy:3})}
  else if(current.id==='space'){entities.push({type:'enemy',x:50+Math.random()*(w-100),y:-25,r:19,vy:1.5+Math.random()*1.5})}
  else if(current.id==='basket'&&!entities.some(e=>e.type==='hoop')){entities.push({type:'hoop',x:w*.68,y:h*.33,r:38})}
  else if(current.id==='archer'&&!entities.some(e=>e.type==='target')){entities.push({type:'target',x:130+Math.random()*(w-220),y:70+Math.random()*220,r:22})}
  else if(current.id==='bubble'){entities.push({type:'bubble',x:40+Math.random()*(w-80),y:h+20,r:16+Math.random()*15,vy:1.5+Math.random()*2})}
  else if(current.id==='brick'){if(!entities.some(e=>e.type==='brick')){for(let row=0;row<4;row++)for(let col=0;col<9;col++)entities.push({type:'brick',x:95+col*86,y:75+row*35,w:66,h:20,alive:true})}}
  else if(current.id==='sky'){entities.push({type:'gate',x:w+30,y:100+Math.random()*(h-190),r:45,vx:-3.5})}
  else if(current.id==='bowling'&&!entities.some(e=>e.type==='pin'&&!e.fallen)){
    entities=entities.filter(e=>e.type!=='pin');
    for(let row=0;row<4;row++)for(let col=0;col<=row;col++){
      entities.push({type:'pin',x:w*.72+(col-row/2)*24,y:h*.3+row*24,r:10,fallen:false,angle:0});
    }
  }
}

function loop(now){
  if(!running)return;const dt=Math.min((now-lastTime)/16.67,2);lastTime=now;elapsed+=dt/60;
  if(elapsed>=60){endGame();return}
  spawnTimer+=dt;if(spawnTimer> (current.id==='brick'||current.id==='bowling'?999:Math.max(23,58-elapsed*.35))){spawn();spawnTimer=0}
  gestureCooldown=Math.max(0,gestureCooldown-dt);
  updateGame(dt);drawScene(dt);updateStats();raf=requestAnimationFrame(loop);
}
function updateGame(dt){
  const p=pointer(),w=canvas.width,h=canvas.height;
  const lastTrailPoint=pointerTrail[pointerTrail.length-1];
  if(!lastTrailPoint||Math.hypot(p.x-lastTrailPoint.x,p.y-lastTrailPoint.y)>5)pointerTrail.push({x:p.x,y:p.y,life:12,maxLife:12});
  pointerTrail.forEach(point=>point.life-=dt);
  pointerTrail=pointerTrail.filter(point=>point.life>0);
  entities.forEach(e=>{
    e.life=(e.life||0)+dt;
    if(e.vy)e.y+=e.vy*dt;
    if(e.vx)e.x+=e.vx*dt;
    if(e.type==='basketball'||e.type==='arrow'||e.type==='bowling-ball')e.vy+=e.gravity*dt;
    if(e.type==='pin'&&e.fallen){e.angle+=e.spin*dt;e.vy+=.18*dt;}
  });
  if(current.id==='fruit'||current.id==='blade'){
    entities=entities.filter(e=>e.y>-70&&e.life<240);
    if(hand.swipe>0&&gestureCooldown===0){
      const start=prevHand?.seen?{x:prevHand.x*w,y:prevHand.y*h}:p;
      entities.forEach(e=>{
        if(distanceToSegment(e.x,e.y,start.x,start.y,p.x,p.y)<e.r+30){
          if(e.type==='bad')score=Math.max(0,score-3);else addScore();
          burst(e.x,e.y,e.type==='bad'?'#555':'#ef785d');e.dead=true;gestureCooldown=8;
        }
      });
      hand.swipe=0;
    }
    if(!cameraOn&&mouse.down){
      entities.forEach(e=>{
        if(distanceToSegment(e.x,e.y,mouse.prevX,mouse.prevY,mouse.x,mouse.y)<e.r+20){
          if(e.type==='bad')score=Math.max(0,score-3);else addScore();
          burst(e.x,e.y,e.type==='bad'?'#555':'#ef785d');e.dead=true;
        }
      });
    }
  }else if(current.id==='racer'){
    const lane=Math.min(2,Math.max(0,Math.round((p.x/w)*2)));const carX=[w*.25,w*.5,w*.75][lane];
    entities.forEach(e=>{if(e.type==='car'&&Math.abs(e.y-h*.78)<40&&Math.abs(e.x-carX)<42){endGame()}if(e.type==='coin'&&Math.abs(e.y-h*.78)<35&&Math.abs(e.x-carX)<40){e.dead=true;addScore(2)}});entities=entities.filter(e=>e.y<h+80&&!e.dead);
  }else if(current.id==='space'){
    const shouldFire=pinchReleased()||mouse.clicked;
    if(shouldFire&&gestureCooldown===0){
      entities.push({type:'shot',x:p.x,y:h-66,r:6,vy:-11});
      gestureCooldown=8;
    }
    if(entities.some(e=>e.type==='enemy'&&e.y>h-70)){endGame();return}
    const shots=entities.filter(e=>e.type==='shot');
    const enemies=entities.filter(e=>e.type==='enemy');
    shots.forEach(shot=>enemies.forEach(enemy=>{
      if(Math.hypot(shot.x-enemy.x,shot.y-enemy.y)<shot.r+enemy.r){
        shot.dead=true;enemy.dead=true;addScore();burst(enemy.x,enemy.y,'#8a83ee');
      }
    }));
    entities=entities.filter(e=>e.y<h+30&&e.y>-40&&!e.dead);
  }else if(current.id==='basket'){
    const shouldShoot=pinchReleased()||mouse.clicked;
    const hoop=entities.find(e=>e.type==='hoop');
    if(shouldShoot&&gestureCooldown===0&&hoop){
      const startX=w*.22,startY=h*.82;
      const aimX=Math.max(w*.42,Math.min(w*.9,p.x));
      const aimY=Math.max(h*.08,Math.min(h*.62,p.y));
      const flightFrames=58,gravity=.2;
      entities.push({type:'basketball',x:startX,y:startY,prevX:startX,prevY:startY,vx:(aimX-startX)/flightFrames,vy:(aimY-startY-gravity*flightFrames*(flightFrames-1)/2)/flightFrames,gravity,r:15,rotation:0});
      gestureCooldown=18;
    }
    entities.filter(e=>e.type==='basketball').forEach(ball=>{
      ball.rotation+=.12*dt;
      const crossedHoop=ball.prevY<hoop?.y&&ball.y>=hoop.y&&ball.vy>0;
      if(crossedHoop&&Math.abs(ball.x-hoop.x)<hoop.r){
        addScore(2);burst(hoop.x,hoop.y,'#f4a34f');ball.dead=true;
      }else if(ball.y>h+30||ball.x<-30||ball.x>w+30){
        ball.dead=true;
      }
      ball.prevX=ball.x;ball.prevY=ball.y;
    });
  }else if(current.id==='archer'){
    const shouldShoot=pinchReleased()||mouse.clicked;
    const launchX=72,launchY=h-66;
    if(shouldShoot&&gestureCooldown===0){
      const dx=p.x-launchX,dy=p.y-launchY,length=Math.max(1,Math.hypot(dx,dy)),speed=13;
      entities.push({type:'arrow',x:launchX,y:launchY,prevX:launchX,prevY:launchY,vx:dx/length*speed,vy:dy/length*speed,gravity:.035,rotation:Math.atan2(dy,dx),life:0});
      gestureCooldown=12;
    }
    entities.filter(e=>e.type==='arrow').forEach(arrow=>{
      const target=entities.find(e=>e.type==='target'&&!e.dead&&distanceToSegment(e.x,e.y,arrow.prevX,arrow.prevY,arrow.x,arrow.y)<e.r+6);
      if(target){
        target.dead=true;arrow.dead=true;addScore(2);burst(target.x,target.y,'#6fae83');
      }
      arrow.prevX=arrow.x;arrow.prevY=arrow.y;
      if(arrow.life>100||arrow.x>w+30||arrow.x<-30||arrow.y>h+30||arrow.y<-30)arrow.dead=true;
    });
  }else if(current.id==='bowling'){
    const shouldRoll=pinchReleased()||mouse.clicked;
    if(shouldRoll&&gestureCooldown===0&&entities.some(e=>e.type==='pin'&&!e.fallen)){
      const startX=w*.5,startY=h*.88,dx=p.x-startX,dy=p.y-startY,length=Math.max(1,Math.hypot(dx,dy));
      entities.push({type:'bowling-ball',x:startX,y:startY,prevX:startX,prevY:startY,vx:dx/length*12,vy:dy/length*12,gravity:0,r:13,life:0});
      gestureCooldown=24;
    }
    entities.filter(e=>e.type==='bowling-ball').forEach(ball=>{
      const pin=entities.find(e=>e.type==='pin'&&!e.fallen&&distanceToSegment(e.x,e.y,ball.prevX,ball.prevY,ball.x,ball.y)<e.r+ball.r);
      if(pin){
        pin.fallen=true;pin.vx=(pin.x-ball.x)*.12;pin.vy=-2;pin.spin=(pin.x<ball.x?-1:1)*.12;
        ball.dead=true;addScore();burst(pin.x,pin.y,'#d9aa62');
      }
      ball.prevX=ball.x;ball.prevY=ball.y;
      if(ball.life>90||ball.x<-20||ball.x>w+20||ball.y<-20)ball.dead=true;
    });
    const activePins=entities.filter(e=>e.type==='pin'&&!e.fallen);
    if(!activePins.length&&!entities.some(e=>e.type==='bowling-ball')){
      entities=entities.filter(e=>e.type!=='pin');spawnTimer=999;addScore(5);
    }
    entities=entities.filter(e=>e.y<h+80&&!e.dead);
  }else if(current.id==='bubble'){
    if((pinchReleased()||mouse.clicked)&&gestureCooldown===0){let hit=entities.find(e=>e.type==='bubble'&&Math.hypot(e.x-p.x,e.y-p.y)<e.r+25);if(hit){hit.dead=true;addScore();burst(hit.x,hit.y,'#70bde7');gestureCooldown=8}}
    entities=entities.filter(e=>e.y>-40&&!e.dead);
  }else if(current.id==='brick'){
    let ball=entities.find(e=>e.type==='ball');if(!ball){ball={type:'ball',x:w/2,y:h*.65,vx:4,vy:-4,r:9};entities.push(ball)}
    let paddleX=p.x;if(ball.x<10||ball.x>w-10)ball.vx*=-1;if(ball.y<10)ball.vy=Math.abs(ball.vy);
    if(ball.y>h-65&&ball.y<h-45&&Math.abs(ball.x-paddleX)<75)ball.vy=-Math.abs(ball.vy);
    let brick=entities.find(e=>e.type==='brick'&&e.alive&&ball.x>e.x-e.w/2&&ball.x<e.x+e.w/2&&ball.y>e.y-e.h/2&&ball.y<e.y+e.h/2);if(brick){brick.alive=false;ball.vy*=-1;addScore();burst(brick.x,brick.y,'#8a83ee')}
    if(ball.y>h+20){endGame()}if(!entities.some(e=>e.type==='brick'&&e.alive)){entities=entities.filter(e=>e.type!=='brick');spawnTimer=999;addScore(5)}
  }else if(current.id==='sky'){
    const flyerY=p.y;entities.forEach(e=>{if(e.type==='gate'&&Math.abs(e.x-w*.25)<35){if(Math.abs(e.y-flyerY)>e.r+30)endGame();else if(!e.passed){e.passed=true;addScore(2)}}});entities=entities.filter(e=>e.x>-60);
  }
  entities=entities.filter(e=>!e.dead);
  particles.forEach(a=>{a.x+=a.vx*dt;a.y+=a.vy*dt;a.vy+=a.gravity*dt;a.rotation+=a.spin*dt;a.life-=dt});
  particles=particles.filter(a=>a.life>0);
  scorePopups.forEach(effect=>{effect.y-=.8*dt;effect.life-=dt});
  scorePopups=scorePopups.filter(effect=>effect.life>0);
  prevHand={...hand};mouse.prevX=mouse.x;mouse.prevY=mouse.y;mouse.clicked=false;
}
function distanceToSegment(px,py,x1,y1,x2,y2){
  const dx=x2-x1,dy=y2-y1,lengthSquared=dx*dx+dy*dy;
  if(lengthSquared===0)return Math.hypot(px-x1,py-y1);
  const t=Math.max(0,Math.min(1,((px-x1)*dx+(py-y1)*dy)/lengthSquared));
  return Math.hypot(px-(x1+t*dx),py-(y1+t*dy));
}
function pinchReleased(){return Boolean(hand.seen&&prevHand?.seen&&prevHand.pinch&&!hand.pinch)}
function burst(x,y,color){
  for(let i=0;i<16;i++){
    const angle=Math.random()*Math.PI*2,speed=1.5+Math.random()*5;
    particles.push({x,y,vx:Math.cos(angle)*speed,vy:Math.sin(angle)*speed-1,gravity:.12,rotation:0,spin:(Math.random()-.5)*.2,size:2+Math.random()*4,life:24+Math.random()*10,maxLife:34,color});
  }
}

function drawScene(){
  const w=canvas.width,h=canvas.height;ctx.clearRect(0,0,w,h);ctx.globalAlpha=1;ctx.shadowBlur=0;ctx.textAlign='left';ctx.textBaseline='alphabetic';
  const bg=ctx.createLinearGradient(0,0,w,h);bg.addColorStop(0,'#f7f9fc');bg.addColorStop(1,'#e8edf4');ctx.fillStyle=bg;ctx.fillRect(0,0,w,h);
  ctx.strokeStyle='#dfe5ed';ctx.lineWidth=1;for(let x=0;x<w;x+=48){ctx.beginPath();ctx.moveTo(x,0);ctx.lineTo(x,h);ctx.stroke()}for(let y=0;y<h;y+=48){ctx.beginPath();ctx.moveTo(0,y);ctx.lineTo(w,y);ctx.stroke()}
  const p=pointer();
  if(current?.id==='racer'){
    ctx.fillStyle='#dce4ee';ctx.fillRect(w*.12,0,w*.76,h);ctx.fillStyle='#f8fafc';ctx.fillRect(w*.16,0,w*.68,h);
    ctx.strokeStyle='#c5ccd6';ctx.setLineDash([22,18]);ctx.lineDashOffset=-(elapsed*72%40);ctx.lineWidth=4;
    for(let x of [w*.39,w*.61]){ctx.beginPath();ctx.moveTo(x,0);ctx.lineTo(x,h);ctx.stroke()}ctx.setLineDash([]);
    entities.forEach(e=>{if(e.type==='car')drawCar(e.x,e.y,'#d95c5c');if(e.type==='coin')drawCoin(e.x,e.y)});
    drawCar([w*.25,w*.5,w*.75][Math.min(2,Math.max(0,Math.round(p.x/w*2)))],h*.78,'#347bd8');
  }else if(current?.id==='brick'){
    entities.filter(e=>e.type==='brick'&&e.alive).forEach((e,i)=>{
      const gradient=ctx.createLinearGradient(e.x,e.y-e.h/2,e.x,e.y+e.h/2);
      gradient.addColorStop(0,['#a9c8f1','#c4d2ec','#b1d9cc','#f0d09a'][Math.floor(i/9)%4]);
      gradient.addColorStop(1,['#648dc9','#8199c4','#70a797','#c9a15e'][Math.floor(i/9)%4]);
      ctx.fillStyle=gradient;roundRect(e.x-e.w/2,e.y-e.h/2,e.w,e.h,5,true);
    });
    const ball=entities.find(e=>e.type==='ball');
    if(ball){ctx.shadowColor='#347bd8';ctx.shadowBlur=18;ctx.fillStyle='#347bd8';ctx.beginPath();ctx.arc(ball.x,ball.y,ball.r,0,Math.PI*2);ctx.fill();ctx.shadowBlur=0}
    ctx.fillStyle='#303943';roundRect(p.x-65,h-54,130,13,7,true);
  }else if(current?.id==='sky'){
    ctx.fillStyle='#d8eaf3';
    for(let i=0;i<5;i++){
      const cloudX=((i*230+80-elapsed*40)%(w+160)+w+160)%(w+160)-80,cloudY=80+(i%3)*130;
      ctx.beginPath();ctx.arc(cloudX,cloudY,35,0,Math.PI*2);ctx.arc(cloudX+30,cloudY-5,45,0,Math.PI*2);ctx.fill();
    }
    entities.filter(e=>e.type==='gate').forEach(e=>{
      ctx.strokeStyle='#7ba9bf';ctx.lineWidth=16+Math.sin(elapsed*5)*2;ctx.beginPath();ctx.arc(e.x,e.y,e.r,0,Math.PI*2);ctx.stroke();
      ctx.strokeStyle='#ffffff99';ctx.lineWidth=3;ctx.beginPath();ctx.arc(e.x,e.y,e.r-11,0,Math.PI*2);ctx.stroke();
    });
    ctx.font='40px sans-serif';ctx.fillText('🛩️',w*.25,p.y);
  }else if(current?.id==='basket'){
    const hoop=entities.find(e=>e.type==='hoop'),hoopX=hoop?.x||w*.68,hoopY=hoop?.y||h*.33;
    ctx.strokeStyle='#8c929d';ctx.lineWidth=7;ctx.beginPath();ctx.moveTo(hoopX,hoopY-h*.2);ctx.lineTo(hoopX,hoopY);ctx.stroke();
    ctx.strokeStyle='#d98c3c';ctx.lineWidth=8;ctx.beginPath();ctx.ellipse(hoopX,hoopY,42,12,0,0,Math.PI*2);ctx.stroke();
    if(running){ctx.save();ctx.setLineDash([5,8]);ctx.strokeStyle='#d98c3c77';ctx.lineWidth=2;ctx.beginPath();ctx.moveTo(w*.22,h*.82);ctx.quadraticCurveTo(p.x,p.y+60,p.x,p.y);ctx.stroke();ctx.restore()}
    entities.filter(e=>e.type==='basketball').forEach(ball=>{
      ctx.save();ctx.translate(ball.x,ball.y);ctx.rotate(ball.rotation);ctx.font='34px sans-serif';ctx.textAlign='center';ctx.fillText('🏀',0,12);ctx.restore();
    });
    if(!entities.some(e=>e.type==='basketball')){ctx.font='34px sans-serif';ctx.textAlign='center';ctx.fillText('🏀',w*.22,h*.84)}
  }else if(current?.id==='bowling'){
    ctx.fillStyle='#e6e1d7';ctx.beginPath();ctx.moveTo(w*.35,0);ctx.lineTo(w*.82,0);ctx.lineTo(w*.95,h);ctx.lineTo(w*.05,h);ctx.closePath();ctx.fill();
    ctx.strokeStyle='#fff';ctx.lineWidth=3;ctx.beginPath();ctx.moveTo(w*.5,0);ctx.lineTo(w*.5,h);ctx.stroke();
    entities.filter(e=>e.type==='pin').forEach(pin=>drawPin(pin));
    entities.filter(e=>e.type==='bowling-ball').forEach(ball=>drawBowlingBall(ball));
  }else if(current?.id==='archer'){
    const launchX=72,launchY=h-66;
    if(running){ctx.save();ctx.setLineDash([4,8]);ctx.strokeStyle='#6fae8366';ctx.lineWidth=2;ctx.beginPath();ctx.moveTo(launchX,launchY);ctx.lineTo(p.x,p.y);ctx.stroke();ctx.restore()}
    ctx.font='48px sans-serif';ctx.fillText('🏹',launchX-25,launchY+12);
    entities.filter(e=>e.type==='target').forEach(e=>{ctx.save();ctx.translate(e.x,e.y);ctx.scale(1+Math.sin(elapsed*4)*.06,1+Math.sin(elapsed*4)*.06);drawTarget(0,0,e.r);ctx.restore()});
    entities.filter(e=>e.type==='arrow').forEach(arrow=>drawArrow(arrow));
  }else if(current?.id==='space'){
    ctx.font='42px sans-serif';ctx.fillText('🚀',p.x-20,h-55);
    entities.filter(e=>e.type==='shot').forEach(shot=>{ctx.shadowColor='#8a83ee';ctx.shadowBlur=14;ctx.fillStyle='#a9a2ff';roundRect(shot.x-3,shot.y-13,6,24,3,true);ctx.shadowBlur=0});
    entities.filter(e=>e.type==='enemy').forEach(e=>{ctx.save();ctx.translate(e.x,e.y);ctx.rotate(Math.sin(e.life*.08)*.12);ctx.font='32px sans-serif';ctx.textAlign='center';ctx.fillText('👾',0,12);ctx.restore()});
  }else if(current?.id==='bubble'){
    entities.filter(e=>e.type==='bubble').forEach(e=>{
      const scale=1+Math.sin(e.life*.08)*.06;
      ctx.save();ctx.translate(e.x,e.y);ctx.scale(scale,scale);
      ctx.fillStyle='#8dc9eb55';ctx.strokeStyle='#5da8d3';ctx.lineWidth=3;ctx.beginPath();ctx.arc(0,0,e.r,0,Math.PI*2);ctx.fill();ctx.stroke();
      ctx.beginPath();ctx.arc(-e.r*.3,-e.r*.3,e.r*.2,0,Math.PI*2);ctx.fillStyle='#fff';ctx.fill();ctx.restore();
    });
  }else if(current?.id==='fruit'||current?.id==='blade'){
    entities.forEach(e=>{
      ctx.save();ctx.translate(e.x,e.y);ctx.rotate(Math.sin(e.life*.12)*.18);ctx.font=`${e.r*2}px sans-serif`;ctx.textAlign='center';
      ctx.shadowColor=e.type==='bad'?'#222':'#f0a160';ctx.shadowBlur=10;
      ctx.fillText(e.type==='bad'?'💣':current.id==='fruit'?['🍉','🍊','🍎','🍍'][Math.floor(e.life/10)%4]:'🔮',0,e.r*.55);ctx.restore();
    });
  }
  particles.forEach(a=>{
    ctx.save();ctx.globalAlpha=Math.max(0,a.life/a.maxLife);ctx.translate(a.x,a.y);ctx.rotate(a.rotation);
    ctx.shadowColor=a.color;ctx.shadowBlur=12;ctx.fillStyle=a.color;ctx.beginPath();ctx.arc(0,0,a.size,0,Math.PI*2);ctx.fill();ctx.restore();
  });
  scorePopups.forEach(effect=>{
    ctx.save();ctx.globalAlpha=Math.max(0,effect.life/effect.maxLife);ctx.fillStyle='#1769e0';ctx.shadowColor='#fff';ctx.shadowBlur=8;ctx.font='bold 22px Manrope';ctx.textAlign='center';ctx.fillText(effect.text,effect.x,effect.y);ctx.restore();
  });
  if(running){ctx.fillStyle='#5e6672';ctx.font='12px DM Sans';ctx.textAlign='left';ctx.fillText('MOVE YOUR HAND TO PLAY',18,25)}
  if(!hand.seen&&cameraOn&&running){ctx.fillStyle='#555';ctx.font='12px DM Sans';ctx.fillText('Show your hand to the camera',18,h-18)}
  if(running&&pointerTrail.length>1){
    ctx.save();ctx.beginPath();pointerTrail.forEach((point,index)=>{if(index===0)ctx.moveTo(point.x,point.y);else ctx.lineTo(point.x,point.y)});
    ctx.strokeStyle='#4b91ee99';ctx.lineWidth=7;ctx.lineCap='round';ctx.lineJoin='round';ctx.shadowColor='#4b91ee';ctx.shadowBlur=14;ctx.stroke();ctx.restore();
  }
}
function roundRect(x,y,w,h,r,fill){ctx.beginPath();ctx.roundRect(x,y,w,h,r);if(fill)ctx.fill()}
function drawCar(x,y,color){ctx.fillStyle=color;roundRect(x-19,y-31,38,62,9,true);ctx.fillStyle='#dce7f5';roundRect(x-13,y-20,26,17,5,true);ctx.fillStyle='#272d37';ctx.fillRect(x-22,y-18,5,13);ctx.fillRect(x+17,y-18,5,13);ctx.fillRect(x-22,y+17,5,13);ctx.fillRect(x+17,y+17,5,13)}
function drawCoin(x,y){ctx.fillStyle='#e8b64e';ctx.beginPath();ctx.arc(x,y,12,0,7);ctx.fill();ctx.strokeStyle='#fff2b5';ctx.lineWidth=3;ctx.stroke()}
function drawTarget(x,y,r){ctx.fillStyle='#fff';ctx.beginPath();ctx.arc(x,y,r,0,7);ctx.fill();ctx.fillStyle='#df6868';ctx.beginPath();ctx.arc(x,y,r*.68,0,7);ctx.fill();ctx.fillStyle='#fff';ctx.beginPath();ctx.arc(x,y,r*.34,0,7);ctx.fill()}
function drawPin(pin){
  ctx.save();ctx.translate(pin.x,pin.y);ctx.rotate(pin.angle);
  ctx.fillStyle='#fff';roundRect(-7,-14,14,25,6,true);
  ctx.fillStyle='#d85e5e';roundRect(-6,-7,12,4,2,true);
  ctx.beginPath();ctx.arc(0,-14,5,0,Math.PI*2);ctx.fillStyle='#fff';ctx.fill();
  ctx.restore();
}
function drawBowlingBall(ball){
  const gradient=ctx.createRadialGradient(ball.x-5,ball.y-6,2,ball.x,ball.y,16);
  gradient.addColorStop(0,'#9cc4ff');gradient.addColorStop(1,'#315fa9');
  ctx.save();ctx.shadowColor='#315fa988';ctx.shadowBlur=15;ctx.fillStyle=gradient;ctx.beginPath();ctx.arc(ball.x,ball.y,ball.r,0,Math.PI*2);ctx.fill();
  ctx.fillStyle='#dbeaff';for(let i=0;i<3;i++){ctx.beginPath();ctx.arc(ball.x-3+i*4,ball.y-3,1.5,0,Math.PI*2);ctx.fill()}ctx.restore();
}
function drawArrow(arrow){
  ctx.save();ctx.translate(arrow.x,arrow.y);ctx.rotate(arrow.rotation);ctx.strokeStyle='#57432f';ctx.lineWidth=4;ctx.beginPath();ctx.moveTo(-20,0);ctx.lineTo(20,0);ctx.stroke();
  ctx.fillStyle='#6fae83';ctx.beginPath();ctx.moveTo(-20,0);ctx.lineTo(-29,-6);ctx.lineTo(-26,0);ctx.lineTo(-29,6);ctx.closePath();ctx.fill();
  ctx.fillStyle='#d7aa69';ctx.beginPath();ctx.moveTo(20,0);ctx.lineTo(12,-5);ctx.lineTo(12,5);ctx.closePath();ctx.fill();ctx.restore();
}

const mouse={x:480,y:380,prevX:480,prevY:380,down:false,clicked:false};
function updateMousePointer(e){
  const bounds=canvas.getBoundingClientRect();
  mouse.x=(e.clientX-bounds.left)/bounds.width*canvas.width;
  mouse.y=(e.clientY-bounds.top)/bounds.height*canvas.height;
}
canvas.addEventListener('pointermove',updateMousePointer);
canvas.addEventListener('pointerdown',e=>{
  e.preventDefault();
  canvas.setPointerCapture?.(e.pointerId);
  mouse.down=true;mouse.clicked=true;updateMousePointer(e);mouse.prevX=mouse.x;mouse.prevY=mouse.y;
});
window.addEventListener('pointerup',()=>mouse.down=false);
window.addEventListener('pointercancel',()=>mouse.down=false);

async function toggleCamera(){
  if(cameraOn){stopCamera();return}
  if(cameraStarting)return;
  cameraStarting=true;
  try{
    if(!window.isSecureContext){
      throw new CameraSetupError('secure-context');
    }
    if(!navigator.mediaDevices?.getUserMedia){
      throw new CameraSetupError('media-api');
    }
    document.querySelector('#camera-state').textContent='Requesting camera…';
    cameraStream=await navigator.mediaDevices.getUserMedia({video:{facingMode:'user',width:640,height:480},audio:false});
    video.srcObject=cameraStream;await video.play();
    document.querySelector('#camera-preview').classList.remove('hidden');
    if(!handLandmarker){
      document.querySelector('#camera-state').textContent='Loading hand tracking…';
      const vision=getVisionFileset();
      const baseOptions={modelAssetPath:'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task'};
      try{
        handLandmarker=await HandLandmarker.createFromOptions(vision,{baseOptions:{...baseOptions,delegate:'GPU'},runningMode:'VIDEO',numHands:1});
      }catch(gpuError){
        console.warn('GPU hand tracking is unavailable; retrying with CPU.',gpuError);
        handLandmarker=await HandLandmarker.createFromOptions(vision,{baseOptions:{...baseOptions,delegate:'CPU'},runningMode:'VIDEO',numHands:1});
      }
    }
    cameraOn=true;document.querySelector('#camera-state').textContent='Hand tracking active';document.querySelector('#camera-dot').classList.add('on');document.querySelector('#camera-toggle').textContent='Disable camera';document.querySelector('#open-camera').style.color='#1769e0';toast('Camera connected. Show one hand.');
    lastVideoTime=-1;lastHandInferenceAt=0;trackHands();
  }catch(err){
    console.error(err);
    stopCamera();
    const message=err.name==='NotAllowedError'
      ?'Camera permission was blocked. Allow camera access, then try again.'
      :err.name==='NotFoundError'
        ?'No camera was found on this device.'
        :err.code==='secure-context'
          ?'Camera access requires localhost or HTTPS.'
          :err.code==='media-api'
            ?'This browser does not support camera access.'
            :'Camera unavailable. Check your connection and camera permission.';
    toast(`${message} Mouse/touch controls are available.`);
    document.querySelector('#camera-state').textContent='Camera unavailable';
  }finally{
    cameraStarting=false;
  }
}
function stopCamera(){
  cameraOn=false;if(handTrackingFrame)cancelAnimationFrame(handTrackingFrame);handTrackingFrame=0;if(cameraStream)cameraStream.getTracks().forEach(t=>t.stop());cameraStream=null;video.srcObject=null;
  document.querySelector('#camera-preview').classList.add('hidden');document.querySelector('#camera-state').textContent='Camera not connected';document.querySelector('#camera-dot').classList.remove('on');document.querySelector('#camera-toggle').textContent='Enable camera';document.querySelector('#open-camera').style.color='';hand.seen=false;hand.swipe=0;prevHand=null;
}
let lastVideoTime=-1;
function trackHands(){
  if(!cameraOn){handTrackingFrame=0;return}
  const now=performance.now();
  const inferenceInterval=1000/24;
  if(video.currentTime!==lastVideoTime&&now-lastHandInferenceAt>=inferenceInterval&&handLandmarker&&video.readyState>=2){
    lastVideoTime=video.currentTime;lastHandInferenceAt=now;const result=handLandmarker.detectForVideo(video,now);hctx.clearRect(0,0,320,240);hctx.save();hctx.scale(-1,1);hctx.drawImage(video,-320,0,320,240);hctx.restore();
    if(result.landmarks?.length){
      const lm=result.landmarks[0],index=lm[8],thumb=lm[4],wrist=lm[0],middle=lm[12],dist=Math.hypot(index.x-thumb.x,index.y-thumb.y);
      const pinch=dist<.055,open=lm[8].y<lm[6].y&&lm[12].y<lm[10].y&&lm[16].y<lm[14].y&&lm[20].y<lm[18].y;
      const fist=lm[8].y>lm[6].y&&lm[12].y>lm[10].y&&lm[16].y>lm[14].y;
      const x=1-index.x,y=index.y;
      let swipe=0;if(prevHand?.seen){const dx=x-prevHand.x,dy=y-prevHand.y;if(Math.hypot(dx,dy)>.075)swipe=1}
      hand={x,y,pinch,open,fist,seen:true,swipe};
      lm.forEach((pt,i)=>{hctx.fillStyle=[4,8,12,16,20].includes(i)?'#1769e0':'#fff';hctx.beginPath();hctx.arc((1-pt.x)*320,pt.y*240,3,0,7);hctx.fill()});
      hctx.strokeStyle='#4b94e8';hctx.lineWidth=2;for(const chain of [[0,1,2,3,4],[0,5,6,7,8],[0,9,10,11,12],[0,13,14,15,16],[0,17,18,19,20],[5,9,13,17]]){hctx.beginPath();chain.forEach((n,i)=>{const pt=lm[n];if(i===0)hctx.moveTo((1-pt.x)*320,pt.y*240);else hctx.lineTo((1-pt.x)*320,pt.y*240)});hctx.stroke()}
    }else{hand.seen=false;hand.swipe=0}
  }
  handTrackingFrame=requestAnimationFrame(trackHands);
}
modal.addEventListener('keydown',event=>{
  if(event.key!=='Tab')return;
  const focusable=[...modal.querySelectorAll('a[href],button:not([disabled]),[tabindex]:not([tabindex="-1"])')]
    .filter(element=>element.getClientRects().length>0&&!element.closest('.hidden'));
  if(!focusable.length){event.preventDefault();modal.focus();return}
  const first=focusable[0],last=focusable[focusable.length-1];
  if(event.shiftKey&&document.activeElement===first){event.preventDefault();last.focus()}
  else if(!event.shiftKey&&document.activeElement===last){event.preventDefault();first.focus()}
});
document.addEventListener('keydown',e=>{if(e.key==='Escape'&&!modal.classList.contains('hidden'))closeGame()});
window.addEventListener('beforeunload',()=>{stopCamera();handLandmarker?.close();handLandmarker=null});
