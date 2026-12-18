import { test } from 'node:test';
import assert from 'node:assert/strict';
import { profileFiles, namespace } from '../src/api/profile.ts';
import { YandexMusic } from '../src/api/yandex.ts';
import { testDiskScope } from '../src/sync/testDisk.ts';

test('same id, two offline libraries: the previous files and index survive', async () => {
  const names = new Set(['1.oni', '_library.oni']);
  const files = {
    list: async () => [...names].map(name => ({ name, size: 12 })),
    remove: async (name: string) => { names.delete(name); },
    write: async (name: string) => { names.add(name); },
    read: async () => new ArrayBuffer(0),
  };
  const a = profileFiles(files, namespace('1', '1'));
  const b = profileFiles(files, namespace('1', '2'));
  assert.equal((await b.list()).length, 0);
  await b.write('1.oni', new ArrayBuffer(0));
  assert.deepEqual((await a.list()).map(f => f.name), ['1.oni','_library.oni']);
  await a.remove('1.oni');
  assert.equal((await b.list())[0].name, '1.oni');
  assert.ok(names.has('_library.oni'));
});

test('a concurrent real room is outside the test folder, even when created at the exact same moment', async () => {
  const calls = [];
  const s = testDiskScope({testMode:true,request:async r=>{
    calls.push(r);
    return {status: r.method === 'DELETE' ? 204 : 201};
  }});
  await s.transport.request({url:'https://cloud-api.yandex.net/v1/disk/resources/copy',query:{path:'app:/together/test.mp3', from:'app:/shared/a.mp3'}});
  await s.cleanup();
  const root=calls[0].query.path;
  assert.match(root,/^app:\/oni-e2e-/);
  assert.equal(calls[1].query.path,root+'/together/test.mp3');
  assert.equal(calls[1].query.from,root+'/shared/a.mp3');
  assert.deepEqual(calls.filter(r=>r.method==='DELETE').map(r=>r.query.path),[root]);
});
test('a folder which already existed is never removed',async()=>{
  const methods=[];
  const s=testDiskScope({testMode:true,request:async r=>{methods.push(r.method);return {status:409};}});
  await assert.rejects(s.transport.request({url:'https://cloud-api.yandex.net/v1/disk/resources',query:{path:'app:/a'}}));
  await s.cleanup();
  assert.deepEqual(methods,['PUT']);
});

test('unrecognised network responses cannot be used to replace a library or publish files', async () => {
  let answer: unknown;
  const client = new YandexMusic({
    request: async ({ url }) => ({
      status: 200, ok: true, data: { result: url.endsWith('/account/status') ? { account: { uid: 3 } } : answer },
    }),
  });
  answer = { library: { tracks: [{}] } };
  await assert.rejects(client.likedTrackKeys());
  await assert.rejects(client.dislikedTrackIds());
  answer = [{ uid: 3, title: 'Private' }];
  await assert.rejects(client.playlists());
  answer = { uid: 4, kind: 2, trackCount: 0 };
  await assert.rejects(client.playlist(3, 2));
  answer = { uid: 3, kind: 2, trackCount: 2, tracks: [{}] };
  await assert.rejects(client.playlist(3, 2));
  answer = { uid: 3, kind: 2, trackCount: 0 };
  assert.deepEqual(await client.playlist(3, 2), answer);
});
