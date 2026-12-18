// Exercise the real session, import and library handlers without a network or filesystem.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

const values = new Map<string,string>();
const store = { getItem: (key:string) => values.get(key) ?? null, setItem: (key:string,v:string) => values.set(key,v), removeItem:(key:string) => values.delete(key) };
let disk = true;
let connected = false;
let loggedIn = true;
let uid = 1;
const noop = () => {};
const api = {
  account: async () => ({ uid }), likedTrackKeys: async () => [] as string[], dislikedTrackIds: async () => [],
  playlists: async () => [], likedPlaylists: async () => [], setLiked: async () => {}, setDisliked: async () => {},
};
const transport = { testMode:true, hasToken:async()=>loggedIn, setToken:async(x:string|null)=>{loggedIn=!!x;},
  hasDiskToken:async()=>disk, setDiskToken:async()=>{disk=false;}, login:async()=>{loggedIn=true;return true;} };
Object.assign(globalThis, { localStorage:store,sessionStorage:store, location:{reload:noop}, window:{addEventListener:noop, removeEventListener:noop,location:{reload:noop}},
  testClient:{api,transport,storage:store, loadJson:(k:string,d:unknown)=>JSON.parse(store.getItem(k)??'null')??d},
  testSync:{startSync:async()=>{connected=disk;}, connectDisk:async()=>false, disconnectDisk:async()=>{connected=disk=false;}} });
const modules = new Map(Object.entries({
 'api/client.ts': 'export const {api,transport,storage,loadJson} = globalThis.testClient;',
 'player/player.ts': 'const noop=()=>{}; export const audio={pause:noop}, resetPlayback=noop,dropFromQueue=noop,offline=null,onNetworkLost=noop,setDislikedCheck=noop,setLikedCheck=noop,setOfflineMode=noop,usePlayer={subscribe:noop},warmWave=noop,waveFeedback=noop;',
 'sync/index.ts':'export const {startSync,connectDisk,disconnectDisk}=globalThis.testSync; export const useSync={getState:()=>({connected:false})};',
 'together/index.ts':'export const resumeTogether=async()=>{},leaveTogether=async()=>{};',
 'ui/offline.ts':'export const keepGoneDownloads=async()=>{}, background=null;',
 'ui/userCount.ts':'export const countMe=()=>{};',
 'ui/plus.ts':'export const openPlus=()=>{},plusNotice=()=>({});',
 'share/owner.ts':'export const shareSoon=()=>{},shareUploads=()=>{};'
}).map(([key,v])=>[pathToFileURL(path.resolve('src',key)).href,v]));
registerHooks({load(url,c,next){return modules.has(url)?{format:'module',source:modules.get(url)!,shortCircuit:true}:next(url,c)}});
const { useApp, init, logout, loginWithYandex, toggleLike, dislike, undislike, refreshLibrary } = await import('../src/store.ts');
const { createFrom, checkWaiting, waiting } = await import('../src/import/run.ts');
const realTimeout = globalThis.setTimeout;
globalThis.setTimeout = ((fn, ms, ...args) => realTimeout(fn, ms, ...args).unref()) as typeof setTimeout;

test('logout disconnects Disk, a new sign-in cannot reuse the previous Disk', async () => {
  await init();
  assert.ok(connected);
  await logout();
  assert.equal(connected,false);
  assert.equal(disk,false);
  uid = 2;
  await loginWithYandex();
  assert.equal(connected,false);
});
test('late library response cannot replace the next account', async () => {
  useApp.setState({ account:{uid:1}, likedKeys:[] });
  const reply=Promise.withResolvers<string[]>();
  api.likedTrackKeys=()=>reply.promise;
  const old=refreshLibrary();
  useApp.setState({ account:{uid:2}, likedKeys:['2'] });
  reply.resolve(['1']);
  await old;
  assert.deepEqual(useApp.getState().likedKeys,['2']);
});
test('dislike then like stays a single entry; rejected changes roll back', async () => {
  const song={id:'7',title:'sample',albums:[{id:123}],artists:[]};
  const reset=()=>useApp.setState({ likedKeys:['7:123'],liked:new Set(['7']),disliked:new Set() });
  reset();
  await dislike(song);
  assert.deepEqual(useApp.getState().likedKeys,[]);
  await toggleLike(song);
  assert.deepEqual(useApp.getState().likedKeys,['7:123']);
  api.setDisliked=async()=>{throw new Error('test refusal');};
  await dislike(song);
  assert.ok(useApp.getState().liked.has('7') && !useApp.getState().disliked.has('7'));
  useApp.setState({disliked:new Set(['7'])});
  await undislike(song);
  assert.ok(useApp.getState().disliked.has('7'));
});
test('retry an interrupted playlist import, including a lost server response',async()=>{
  for (const committed of [false,true]) {
    const lists:any[]=[];
    const rows=Array.from({length:101},(_,i)=>({chosen:{id:String(i),albums:[{id:3}]}}));
    let fail=true;
    Object.assign(api,{
      createPlaylist:async(title:string)=>{const pl={uid:2,kind:501,title,trackCount:0,tracks:[]};lists.push(pl);return pl;},
      playlist:async()=>lists[0],
      addToPlaylist:async(pl:any,batch:any[])=>{
        const lost=pl.trackCount===100 && fail;
        if(!lost || committed){pl.tracks.push(...batch.map(t=>({id:t.id,albumId:3})));pl.trackCount+=batch.length;}
        if(lost){fail=false;throw new Error('disconnect');}
        return pl;
      }
    });
    await assert.rejects(createFrom('sample',rows),/disconnect/);
    await createFrom('sample',rows);
    assert.deepEqual(lists.map(p=>p.trackCount),[101]);
  }
});

test('other imports do not replace the first interrupted list', async () => {
  const created: string[] = [];
  let stopped = false;
  const first = { uid: 2, kind: 501, title: 'first', trackCount: 0, tracks: [] };
  const rows = [{ chosen: { id: '18', albums: [] } }];
  Object.assign(api, {
    createPlaylist: async (title: string) => {
      created.push(title);
      return title === 'first' ? first : { ...first, kind: 502, title };
    },
    playlist: async () => first,
    addToPlaylist: async (pl) => {
      if (pl === first && !stopped) {
        stopped = true;
        throw new Error('disconnect');
      }
      return pl;
    },
  });
  await assert.rejects(createFrom('first', rows), /disconnect/);
  await createFrom('second', rows);
  await createFrom('first', rows);
  assert.deepEqual(created, ['first', 'second']);
});

test('waiting list retains an import that arrived during a background search', async () => {
  const search = Promise.withResolvers<unknown>();
  const started = Promise.withResolvers<void>();
  Object.assign(api, {
    createPlaylist: async (title: string) => ({ uid: 2, kind: 503, title }),
    search: () => { started.resolve(); return search.promise; },
  });
  const missing = (title: string) => ({ chosen: null, src: { title, artists: [] } });
  await createFrom('waiting-1', [missing('old')]);
  const check = checkWaiting();
  await started.promise;
  await createFrom('waiting-2', [missing('new')]);
  search.resolve({});
  await check;
  assert.deepEqual(waiting().map((w) => w.src.title), ['old', 'new']);
});

test('an offline upgrade records the original owner before logout removes the account cache', async () => {
  const before = Object.getOwnPropertyDescriptor(navigator, 'onLine');
  Object.defineProperty(navigator, 'onLine', { value: false, configurable: true });
  try {
    uid = 11;
    loggedIn = true;
    values.clear();
    store.setItem('app.account.v1', JSON.stringify({ uid }));
    await init();
    assert.equal(useApp.getState().offline, true);
    await logout();
    assert.equal(store.getItem('ui.profile.original'), '11');
  } finally {
    if (before) Object.defineProperty(navigator, 'onLine', before);
    else Reflect.deleteProperty(navigator, 'onLine');
  }
});
