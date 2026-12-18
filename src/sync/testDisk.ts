// End-to-end tests may share a Disk with a real installation. Never list or clean up
// files by time or by a substring of the device name. Own one newly-created directory.
import type { HttpRequest, Transport } from '../api/transport.ts';

const API = 'https://cloud-api.yandex.net/v1/disk/resources';
export function testDiskScope(transport: Transport) {
  const root = 'app:/oni-e2e-' + crypto.randomUUID();
  let created = false;
  let closed = false;
  let opening: Promise<void> | null = null;
  async function open() {
    if (!transport.testMode || closed) throw new Error('Test Disk unavailable');
    const result = await transport.request({ method: 'PUT', url: API, query: { path: root } });
    if (result.status !== 201) throw new Error('Could not create an isolated Disk for tests');
    created = true;
  }
  const scoped: Transport = {
    ...transport,
    async request<T>(req: HttpRequest) {
      if (closed) throw new Error('Test Disk closed');
      if (!req.url.startsWith(API)) return transport.request<T>(req);
      const query = { ...req.query };
      for (const key of ['path', 'from']) {
        const path = query[key];
        if (path === undefined && key === 'from') continue;
        if (typeof path !== 'string' || !path.startsWith('app:/') || path.includes('..') || path.includes('\\')) {
          throw new Error('Invalid test path');
        }
        query[key] = root + path.slice(4);
      }
      await (opening ??= open());
      if (closed) throw new Error('Test Disk closed');
      return transport.request<T>({ ...req, query });
    },
  };
  return {
    transport: scoped,
    async cleanup() {
      closed = true;
      await opening?.catch(() => {});
      if (!created) return;
      const r = await transport.request({ method: 'DELETE', url: API, query: { path: root, permanently: 'true' } });
      if (![202, 204, 404].includes(r.status)) throw new Error('Could not remove test folder');
      created = false;
    },
  };
}
