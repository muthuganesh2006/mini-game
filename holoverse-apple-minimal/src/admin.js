import './admin.css';

const API_BASE_URL=(import.meta.env.VITE_API_BASE_URL||'').replace(/\/$/,'');

const games=[
  {id:'fruit',name:'Fruit Slash'},{id:'racer',name:'Hand Racer'},{id:'space',name:'Space Shooter'},{id:'basket',name:'Basket Shot'},{id:'archer',name:'Gesture Archer'},{id:'bubble',name:'Bubble Pop'},{id:'brick',name:'Brick Breaker'},{id:'sky',name:'Sky Flyer'},{id:'blade',name:'Neon Blade'},{id:'bowling',name:'Hand Bowling'}
];
const loginPanel=document.querySelector('#admin-login-panel');
const dashboard=document.querySelector('#admin-dashboard');
const logoutButton=document.querySelector('#admin-logout');
let playerPage=1,playerTotal=0,playerNames=new Map();

async function api(url,options={}){
  const response=await fetch(`${API_BASE_URL}${url}`,{credentials:'include',...options,headers:{...(options.headers||{}),...(options.body?{'Content-Type':'application/json'}:{})}});
  let result={};try{result=await response.json()}catch{}
  if(!response.ok){const error=new Error(result.error||`Request failed (${response.status})`);error.status=response.status;throw error}
  return result;
}
function setMessage(id,message='',error=false){const element=document.querySelector(id);element.textContent=message;element.classList.toggle('error',error)}
function showLogin(message=''){
  loginPanel.classList.remove('hidden');dashboard.classList.add('hidden');logoutButton.classList.add('hidden');
  if(message)setMessage('#admin-login-status',message,true);
}
function showDashboard(){loginPanel.classList.add('hidden');dashboard.classList.remove('hidden');logoutButton.classList.remove('hidden')}
function gameName(id){return games.find(game=>game.id===id)?.name||id||'Unknown game'}
function addCell(row,value,className=''){
  const cell=document.createElement('td');cell.textContent=String(value??'—');if(className)cell.className=className;row.append(cell);return cell;
}
function buildTopPlayer(player){
  const row=document.createElement('li');const rank=document.createElement('span');rank.className='admin-rank';rank.textContent=String(player.rank).padStart(2,'0');
  const avatar=document.createElement('span');avatar.className='admin-avatar';avatar.style.setProperty('--player-color',player.accentColor||'#1769e0');avatar.textContent=(player.displayName||player.username).slice(0,1).toUpperCase();
  const name=document.createElement('span');name.className='admin-top-name';name.textContent=player.displayName||player.username;const username=document.createElement('small');username.textContent='@'+player.username;name.append(username);
  const score=document.createElement('strong');score.textContent=String(player.bestScore);row.append(rank,avatar,name,score);return row;
}
function renderGameStats(rows=[]){
  const body=document.querySelector('#game-stats-table');body.replaceChildren();
  if(!rows.length){const row=document.createElement('tr');const cell=addCell(row,'No sessions in this period');cell.colSpan=4;body.append(row);return}
  rows.forEach(item=>{const row=document.createElement('tr');addCell(row,gameName(item.gameId));addCell(row,item.sessions);addCell(row,item.players);addCell(row,item.highestScore);body.append(row)});
}
async function loadOverview(){
  const result=await api('/api/admin/overview');
  document.querySelector('#kpi-players').textContent=Number(result.totalPlayers||0).toLocaleString();
  document.querySelector('#kpi-sessions').textContent=Number(result.totalSessions||0).toLocaleString();
  document.querySelector('#kpi-scores').textContent=Number(result.totalScores||0).toLocaleString();
  const list=document.querySelector('#admin-top-players');list.replaceChildren();
  if(!result.topPlayers?.length){const empty=document.createElement('li');empty.className='admin-empty';empty.textContent='No ranked player scores yet.';list.append(empty)}
  else result.topPlayers.forEach(player=>list.append(buildTopPlayer(player)));
  renderGameStats(result.mostPlayedGames||[]);
}
async function loadGameStats(){
  const days=document.querySelector('#game-stats-days').value;
  try{const result=await api(`/api/admin/game-stats?days=${encodeURIComponent(days)}`);renderGameStats(result.games)}catch(error){setMessage('#dashboard-status',error.message,true)}
}
async function loadPlayers(){
  const body=document.querySelector('#admin-players-table');body.replaceChildren();setMessage('#players-status','Loading players…');
  const params=new URLSearchParams({page:String(playerPage),limit:'50',q:document.querySelector('#player-query').value.trim(),status:document.querySelector('#player-status-filter').value});
  try{
    const result=await api(`/api/admin/players?${params}`);playerTotal=result.total;playerNames=new Map(result.players.map(player=>[player.username,player.displayName||player.username]));
    document.querySelector('#player-count').textContent=`${playerTotal.toLocaleString()} total`;
    result.players.forEach(player=>{
      const row=document.createElement('tr');const identity=document.createElement('td');identity.className='admin-player-identity';const name=document.createElement('strong');name.textContent=player.displayName||player.username;const username=document.createElement('small');username.textContent='@'+player.username;identity.append(name,username);row.append(identity);
      addCell(row,player.gamesPlayed);addCell(row,player.bestScore);addCell(row,player.totalScore);
      const status=document.createElement('td');const pill=document.createElement('span');pill.className=`player-status-pill ${player.status}`;pill.textContent=player.status;status.append(pill);row.append(status);
      const action=document.createElement('td');const button=document.createElement('button');button.type='button';button.className='player-action';button.dataset.username=player.username;button.dataset.status=player.status==='disabled'?'active':'disabled';button.textContent=player.status==='disabled'?'Re-enable':'Disable';action.append(button);row.append(action);body.append(row);
    });
    if(!result.players.length){const row=document.createElement('tr');const cell=addCell(row,'No matching players');cell.colSpan=6;body.append(row)}
    setMessage('#players-status','');document.querySelector('#player-page-label').textContent=`Page ${playerPage} of ${Math.max(1,Math.ceil(playerTotal/50))}`;
    document.querySelector('#player-prev').disabled=playerPage<=1;document.querySelector('#player-next').disabled=playerPage*50>=playerTotal;
  }catch(error){setMessage('#players-status',error.message,true);if(error.status===401||error.status===403)showLogin('Admin authorization required.')}
}
async function loadSessions(){
  const body=document.querySelector('#admin-sessions-table');body.replaceChildren();setMessage('#sessions-status','Loading recent sessions…');
  const gameId=document.querySelector('#session-game-filter').value;
  try{
    const result=await api(`/api/admin/sessions?limit=100${gameId?'&gameId='+encodeURIComponent(gameId):''}`);
    result.sessions.forEach(item=>{const row=document.createElement('tr');addCell(row,playerNames.get(item.username)||item.username);addCell(row,gameName(item.gameId));addCell(row,item.score);addCell(row,`${item.durationSeconds||0}s`);addCell(row,new Date(item.completedAt).toLocaleString());body.append(row)});
    if(!result.sessions.length){const row=document.createElement('tr');const cell=addCell(row,'No sessions found');cell.colSpan=5;body.append(row)}
    setMessage('#sessions-status','');
  }catch(error){setMessage('#sessions-status',error.message,true);if(error.status===401||error.status===403)showLogin('Admin authorization required.')}
}
async function refreshDashboard(){
  showDashboard();setMessage('#dashboard-status','Refreshing dashboard…');
  try{await loadOverview();await Promise.all([loadPlayers(),loadSessions()]);setMessage('#dashboard-status',`Updated ${new Date().toLocaleTimeString([], {hour:'2-digit',minute:'2-digit'})}`)}catch(error){setMessage('#dashboard-status',error.message,true);if(error.status===401||error.status===403)showLogin('Admin authorization required.')}
}
document.querySelector('#admin-login-form').addEventListener('submit',async event=>{
  event.preventDefault();const form=event.currentTarget;const button=form.querySelector('[type=submit]');button.disabled=true;setMessage('#admin-login-status','Verifying admin access…');
  try{await api('/api/admin/auth/login',{method:'POST',body:JSON.stringify({username:form.username.value.trim(),password:form.password.value})});form.reset();await refreshDashboard()}catch(error){setMessage('#admin-login-status',error.message,true)}finally{button.disabled=false}
});
logoutButton.addEventListener('click',async()=>{
  logoutButton.disabled=true;
  try{await api('/api/auth/logout',{method:'POST'});showLogin('You have signed out.')}
  catch(error){setMessage('#dashboard-status',error.message||'Could not sign out. Please try again.',true)}
  finally{logoutButton.disabled=false}
});
document.querySelector('#admin-refresh').addEventListener('click',refreshDashboard);
document.querySelector('#game-stats-days').addEventListener('change',loadGameStats);
document.querySelector('#player-filter-form').addEventListener('submit',event=>{event.preventDefault();playerPage=1;loadPlayers()});
document.querySelector('#admin-players-table').addEventListener('click',async event=>{
  const button=event.target.closest('.player-action');if(!button)return;
  button.disabled=true;
  try{await api(`/api/admin/players/${encodeURIComponent(button.dataset.username)}/status`,{method:'PATCH',body:JSON.stringify({status:button.dataset.status})});await loadPlayers()}catch(error){setMessage('#players-status',error.message,true)}finally{button.disabled=false}
});
document.querySelector('#player-prev').addEventListener('click',()=>{if(playerPage>1){playerPage--;loadPlayers()}});
document.querySelector('#player-next').addEventListener('click',()=>{if(playerPage*50<playerTotal){playerPage++;loadPlayers()}});
document.querySelector('#session-game-filter').addEventListener('change',loadSessions);
games.forEach(game=>{const option=document.createElement('option');option.value=game.id;option.textContent=game.name;document.querySelector('#session-game-filter').append(option)});
api('/api/admin/auth/me').then(()=>refreshDashboard()).catch(error=>showLogin(error.status===503?error.message:''));
