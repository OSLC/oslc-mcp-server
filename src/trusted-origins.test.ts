import { describe, it, expect } from '@jest/globals';
import {
  trustedOriginsFor, assertToolUrls, describeError, TOOL_URL_ARGUMENTS, URL_ARGUMENTS_CHECKED_ELSEWHERE,
  type OriginScope,
} from './trusted-origins.js';
import { GENERIC_TOOLS } from './server.js';
import { parseConfigFile } from './config-file.js';

const base = { serverURL: 'https://elm.example.com/rm', catalogURL: '', username: 'u', password: 'p' };

describe('trustedOriginsFor', () => {
  it('trusts what the operator wrote, and nothing else', () => {
    expect(trustedOriginsFor({
      ...base,
      catalogURL: 'https://catalog.example.com/c',
      oauth: { issuer: 'https://jas.example.com/oidc' } as any,
      trustedOrigins: ['https://*.jazz.example.com'],
    }, ['https://sp.example.com/services.xml'])).toEqual([
      'https://elm.example.com/rm', 'https://catalog.example.com/c', 'https://jas.example.com/oidc',
      'https://sp.example.com/services.xml', 'https://*.jazz.example.com',
    ]);
  });

  it('needs only a baseUrl', () => {
    expect(trustedOriginsFor(base, [])).toEqual(['https://elm.example.com/rm']);
  });
});

describe('trustedOrigins in the configuration file', () => {
  const parse = (value: string) => parseConfigFile(
    `servers:\n  - alias: a\n    baseUrl: https://elm.example.com/rm\n    trustedOrigins: ${value}\n`);

  it('is read', () => {
    expect(parse('[https://jts.example.com]').servers[0].trustedOrigins).toEqual(['https://jts.example.com']);
  });
  it.each(['https://jts.example.com', '[1]', '[""]'])('must be a list of URLs, not %s', (value) => {
    expect(() => parse(value)).toThrow(/Server `a`.*trustedOrigins/);
  });
});

describe('assertToolUrls', () => {
  const scope = (alias: string, prefix: string, origin: string): OriginScope =>
    ({ alias, prefix, trusts: (url) => { try { return new URL(url).origin === origin; } catch { return false; } } });
  const rm = scope('dng', 'dng_', 'https://rm.example.com');
  const ccm = scope('ewm', 'ewm_', 'https://ccm.example.com');

  it.each(Object.entries(TOOL_URL_ARGUMENTS).flatMap(([tool, names]) => names.map((n) => [tool, n])))(
    '%s refuses an unlisted %s', (tool, name) => {
      expect(() => assertToolUrls(tool, { [name]: 'https://rm.example.com/x' }, rm, [rm])).not.toThrow();
      expect(() => assertToolUrls(tool, { [name]: 'https://attacker.test/x' }, rm, [rm]))
        .toThrow(/attacker\.test.*trustedOrigins/s);
      expect(() => assertToolUrls(tool, { [name]: 'file:///etc/passwd' }, rm, [rm])).toThrow();
    });

  it('leaves an omitted optional argument to its default', () => {
    expect(() => assertToolUrls('check_turtle_support', undefined, rm, [rm])).not.toThrow();
  });

  it('points at the configured server a URL belongs to', () => {
    expect(() => assertToolUrls('get_resource', { uri: 'https://ccm.example.com/1' }, rm, [rm, ccm]))
      .toThrow(/ewm_get_resource/);
  });

  // A tool added later with a URL argument must be classified, or this fails.
  it('accounts for every URL-like argument of every generic tool', () => {
    for (const tool of GENERIC_TOOLS) {
      for (const name of Object.keys((tool.inputSchema as any).properties ?? {})) {
        if (!/ur[il]|base|href/i.test(name)) continue;
        const known = [...(TOOL_URL_ARGUMENTS[tool.name] ?? []), ...(URL_ARGUMENTS_CHECKED_ELSEWHERE[tool.name] ?? [])];
        expect({ tool: tool.name, name, known: known.includes(name) }).toEqual({ tool: tool.name, name, known: true });
      }
    }
  });
});

describe('describeError', () => {
  it('surfaces a refusal hidden behind an exhausted sign-in', () => {
    const cause = Object.assign(new Error('Credentials not sent: https://idp.example.com'), { code: 'UNTRUSTED_ORIGIN' });
    expect(describeError(new Error('Authentication exhausted', { cause }))).toContain('https://idp.example.com');
    expect(describeError(new Error('plain', { cause: new Error('noise') }))).toBe('plain');
    expect(describeError('text')).toBe('text');
  });
});
