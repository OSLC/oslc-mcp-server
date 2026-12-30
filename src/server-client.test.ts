import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import http from 'node:http';
import { createServerClient } from './server-client.js';
import { TokenStore } from './oauth-credential.js';

const PASS = 'dummypass';
const TOKEN = 'DUMMY-TOKEN';
type Seen = { method?: string; path?: string; authorization: string | null; body: string };
type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => void;

const servers: http.Server[] = [];
let quiet: any[];
beforeEach(() => { quiet = (['error', 'warn'] as const).map((m) => jest.spyOn(console, m).mockImplementation(() => {})); });
afterEach(async () => {
  quiet.forEach((q) => q.mockRestore());
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => { s.close(r); s.closeAllConnections(); })));
});

async function serve(handler: Handler) {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      seen.push({ method: req.method, path: req.url, authorization: req.headers.authorization ?? null, body });
      handler(req, res);
    });
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${(server.address() as any).port}`;
  return { seen, origin, url: (p: string) => origin + p };
}
const ok: Handler = (_req, res) => { res.writeHead(200, { 'Content-Type': 'text/turtle' }); res.end('<urn:a> <urn:b> <urn:c> .'); };
const basic: Handler = (req, res) => {
  if (req.headers.authorization) return ok(req, res);
  res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="x"' }); res.end();
};
const make = (serverURL: string, extra: object = {}, tokens = new TokenStore()) => createServerClient(
  'dng', { serverURL, catalogURL: '', username: 'dummyuser', password: PASS, ...extra }, [], tokens);
const leaked = (seen: Seen[]) => seen.some((r) => r.authorization !== null || r.body.includes(PASS));

describe('createServerClient', () => {
  it('signs in to the configured server without any trustedOrigins setting', async () => {
    const elm = await serve(basic);
    await make(elm.url('/rm')).getResource(elm.url('/rm/1'));
    expect(elm.seen.at(-1)!.authorization).toMatch(/^Basic /);
  });

  it('signs in to a host added with trustedOrigins', async () => {
    const jts = await serve(basic);
    await make('https://elm.example.com/rm', { trustedOrigins: [jts.origin] }).getResource(jts.url('/1'));
    expect(jts.seen.at(-1)!.authorization).toMatch(/^Basic /);
  });

  it('sends an unlisted host neither password nor token, though public content can be read', async () => {
    const other = await serve(ok);
    const oauth = { issuer: 'https://jas.example.com', clientId: 'c', grant: 'client_credentials' } as any;
    const tokens = new TokenStore(async () => ({ accessToken: TOKEN, expiresAt: Date.now() + 3_600_000 }) as any);
    await make('https://elm.example.com/rm', { oauth }, tokens).getResource(other.url('/shape'));
    expect(other.seen).toHaveLength(1);
    expect(leaked(other.seen)).toBe(false);

    const asks = await serve(basic);
    await expect(make('https://elm.example.com/rm').getResource(asks.url('/x'))).rejects.toMatchObject({ code: 'UNTRUSTED_ORIGIN' });
    expect(leaked(asks.seen)).toBe(false);
  });

  it('does not follow a redirect to an unlisted host at all', async () => {
    const internal = await serve(ok);
    const elm = await serve((_req, res) => { res.writeHead(302, { Location: internal.url('/secrets') }); res.end(); });
    await expect(make(elm.origin).getResource(elm.url('/1'))).rejects.toThrow(/redirect.*trustedOrigins/s);
    expect(internal.seen).toHaveLength(0);
  });

  it.each(['post', 'put', 'delete'] as const)('does not %s to an unlisted host', async (method) => {
    const other = await serve(ok);
    const client = make('https://elm.example.com/rm');
    const call = method === 'delete' ? client.client.delete(other.url('/x')) : client.client[method](other.url('/x'), 'content');
    await expect(call).rejects.toThrow(/trustedOrigins/);
    expect(other.seen).toHaveLength(0);
  });

  it('names the server whose trustedOrigins cannot be used', () => {
    expect(() => make('https://elm.example.com', { trustedOrigins: ['jts.example.com'] })).toThrow(/`dng`.*jts\.example\.com/);
  });
});
