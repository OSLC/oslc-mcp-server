import { describe, it, expect, jest } from '@jest/globals';
import {
  WHERE_CONSTRUCTS,
  caseOrderBy,
  casePaging,
  caseWhereIdentity,
  caseNegationPair,
  caseSearchTerms,
  resolveDistinguishing,
  caseWhereConstructs,
  type CaseContext,
} from './query-cases.js';
import type { GroundTruth } from './ground-truth.js';

const QUERY_BASE = 'https://elm.example.com/rm/views';
const TITLE = 'http://purl.org/dc/terms/title';
const IDENT = 'http://purl.org/dc/terms/identifier';
const R = (n: number) => `https://elm.example.com/rm/r/${n}`;

function truthOf(n: number): GroundTruth {
  return {
    kind: 'fixture',
    resources: Array.from({ length: n }, (_, i) => ({
      uri: R(i + 1),
      properties: new Map([[TITLE, [`Probe 0${i + 1}`]], [IDENT, [`PROBE-0${i + 1}`]]]),
    })),
    baseline: Array.from({ length: n }, (_, i) => R(i + 1)),
  };
}

/** Response body listing the given member URIs. */
function membersBody(uris: string[]): string {
  return (
    `<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" ` +
    `xmlns:rdfs="http://www.w3.org/2000/01/rdf-schema#">` +
    `<rdf:Description rdf:about="${QUERY_BASE}">` +
    uris.map((u) => `<rdfs:member rdf:resource="${u}"/>`).join('') +
    `</rdf:Description></rdf:RDF>`
  );
}

/** Replies with whatever the script returns for each successive call. */
function scriptedHttp(bodies: string[]) {
  let i = 0;
  return {
    request: jest.fn(async () => ({
      status: 200,
      headers: { 'content-type': 'application/rdf+xml' },
      data: bodies[Math.min(i++, bodies.length - 1)],
    })),
  } as any;
}

function ctx(http: any, truth: GroundTruth): CaseContext {
  // `known` is resolved by the orchestrator and confirmed by query before the
  // filter cases run; supplied here so a case can be exercised on its own.
  return {
    http, queryBase: QUERY_BASE, truth, usePost: true,
    known: truth.resources.length > 0
      ? { predicate: IDENT, term: 'dcterms:identifier', uri: R(1), value: 'PROBE-01' }
      : undefined,
  };
}

describe('WHERE_CONSTRUCTS', () => {
  it('marks disjunction and wildcard as outside the query syntax', () => {
    const outside = WHERE_CONSTRUCTS.filter((c) => !c.inSyntax).map((c) => c.name);
    expect(outside).toEqual(expect.arrayContaining(['disjunction', 'wildcard']));
  });

  it('marks equality, inequality, comparison, set membership, conjunction and scoped terms as in syntax', () => {
    const inside = WHERE_CONSTRUCTS.filter((c) => c.inSyntax).map((c) => c.name);
    expect(inside).toEqual(expect.arrayContaining([
      'equality', 'inequality', 'comparison', 'set-membership', 'conjunction', 'scoped-terms',
    ]));
  });
});

describe('caseWhereIdentity', () => {
  it('is supported when exactly the expected resource returns', async () => {
    const result = await caseWhereIdentity(ctx(scriptedHttp([membersBody([R(1)])]), truthOf(5)));
    expect(result.verdict).toBe('supported');
  });

  it('is ignored when the whole baseline returns', async () => {
    const all = [R(1), R(2), R(3), R(4), R(5)];
    const result = await caseWhereIdentity(ctx(scriptedHttp([membersBody(all)]), truthOf(5)));
    expect(result.verdict).toBe('ignored');
  });
});

describe('caseNegationPair', () => {
  it('is supported when a filter and its negation partition the baseline', async () => {
    const http = scriptedHttp([membersBody([R(1)]), membersBody([R(2), R(3), R(4), R(5)])]);
    expect((await caseNegationPair(ctx(http, truthOf(5)))).verdict).toBe('supported');
  });

  it('sends two separate requests', async () => {
    const http = scriptedHttp([membersBody([R(1)]), membersBody([R(2), R(3), R(4), R(5)])]);
    await caseNegationPair(ctx(http, truthOf(5)));
    expect(http.request).toHaveBeenCalledTimes(2);
  });
});

describe('caseOrderBy', () => {
  it('is inconclusive, with a reason, when every title is identical', async () => {
    const flat: GroundTruth = {
      kind: 'sampled',
      resources: [R(1), R(2)].map((uri) => ({ uri, properties: new Map([[TITLE, ['same']]]) })),
      baseline: [R(1), R(2)],
    };
    const result = await caseOrderBy(ctx(scriptedHttp([membersBody([R(1), R(2)])]), flat));
    expect(result.verdict).toBe('inconclusive');
    expect(result.reason).toMatch(/identical/i);
    expect(result.expected).toBeDefined();
  });

  it('does not send a request it already knows cannot be judged', async () => {
    const flat: GroundTruth = {
      kind: 'sampled',
      resources: [{ uri: R(1), properties: new Map([[TITLE, ['same']]]) }],
      baseline: [R(1)],
    };
    const http = scriptedHttp([membersBody([R(1)])]);
    await caseOrderBy(ctx(http, flat));
    expect(http.request).not.toHaveBeenCalled();
  });
});

describe('casePaging', () => {
  it('is inconclusive when too few resources exist to page', async () => {
    const result = await casePaging(ctx(scriptedHttp([membersBody([R(1)])]), truthOf(1)));
    expect(result.verdict).toBe('inconclusive');
    expect(result.expected).toBeDefined();
  });

  /** A page of `n` members plus a next-page link. */
  function pageBody(uris: string[]): string {
    return membersBody(uris).replace(
      '</rdf:Description>',
      '<oslc:nextPage xmlns:oslc="http://open-services.net/ns/core#" ' +
      `rdf:resource="${QUERY_BASE}?oslc.pageNo=1"/></rdf:Description>`
    );
  }

  it('is supported when the page is the size asked for and offers a next page', async () => {
    const result = await casePaging(ctx(scriptedHttp([pageBody([R(1), R(2)])]), truthOf(5)));
    expect(result.verdict).toBe('supported');
  });

  it('is ignored, not unsupported, when the server pages at a size it chose', async () => {
    // an administrator-configured page size: paging works and every member is
    // reachable, but the parameter was disregarded. Reporting this unsupported
    // would call a working capability missing.
    const result = await casePaging(ctx(scriptedHttp([pageBody([R(1), R(2), R(3), R(4)])]), truthOf(9)));
    expect(result.verdict).toBe('ignored');
    expect(result.reason).toMatch(/size it chooses/);
    expect(result.reason).toContain('4 members');
  });

  it('is unsupported only when the result is truncated with no way to reach the rest', async () => {
    const result = await casePaging(ctx(scriptedHttp([membersBody([R(1), R(2)])]), truthOf(9)));
    expect(result.verdict).toBe('unsupported');
    expect(result.reason).toMatch(/cannot be reached/);
  });

  it('is ignored when the whole baseline comes back despite the parameter', async () => {
    const all = [R(1), R(2), R(3), R(4), R(5)];
    const result = await casePaging(ctx(scriptedHttp([membersBody(all)]), truthOf(5)));
    expect(result.verdict).toBe('ignored');
    expect(result.reason).toMatch(/whole baseline/);
  });
});

describe('caseWhereConstructs — each construct judged against its own correct answer', () => {
  // The order the cases are sent in, so a scripted reply lands on the right one.
  const order = WHERE_CONSTRUCTS.map((c) => c.name);
  const only = async (construct: string, body: string) => {
    const bodies = order.map((n) => (n === construct ? body : membersBody([R(1)])));
    const results = await caseWhereConstructs(ctx(scriptedHttp(bodies), truthOf(5)));
    return results.find((r) => r.name === `where:${construct}`)!;
  };

  it('declares an expectation for every construct', () => {
    expect(WHERE_CONSTRUCTS.every((c) => c.expectation)).toBe(true);
  });

  it('accepts an inequality that returns the complement', async () => {
    // Was reported unsupported: judged like equality, which demands exactly R(1).
    const r = await only('inequality', membersBody([R(2), R(3), R(4), R(5)]));
    expect(r.verdict).toBe('supported');
  });

  it('accepts a comparison that returns a range excluding the boundary', async () => {
    const r = await only('comparison', membersBody([R(3), R(4)]));
    expect(r.verdict).toBe('supported');
  });

  it('leaves an accepted scoped term unsettled rather than unsupported', async () => {
    // Nothing known can match `dcterms:creator{foaf:name="PROBE-01"}`, so an empty
    // result is what a conformant server returns.
    const r = await only('scoped-terms', membersBody([]));
    expect(r.verdict).toBe('inconclusive');
    expect(r.expected).toBeDefined();
  });

  it('still calls an unfiltered equality ignored', async () => {
    const all = membersBody([R(1), R(2), R(3), R(4), R(5)]);
    expect((await only('equality', all)).verdict).toBe('ignored');
  });

  it('still calls an inequality that returns the whole baseline ignored', async () => {
    const all = membersBody([R(1), R(2), R(3), R(4), R(5)]);
    expect((await only('inequality', all)).verdict).toBe('ignored');
  });
});

describe('caseNegationPair against a paged baseline', () => {
  const R = (n: number) => `https://elm.example.com/rm/r/${n}`;
  const QB = 'https://elm.example.com/rm/views';
  const body = (uris: string[]) =>
    `<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" ` +
    `xmlns:rdfs="http://www.w3.org/2000/01/rdf-schema#">` +
    `<rdf:Description rdf:about="${QB}">` +
    uris.map((u) => `<rdfs:member rdf:resource="${u}"/>`).join('') +
    `</rdf:Description></rdf:RDF>`;

  function http(bodies: string[]) {
    let i = 0;
    return { request: jest.fn(async () => ({
      status: 200, headers: { 'content-type': 'application/rdf+xml' },
      data: bodies[Math.min(i++, bodies.length - 1)],
    })) } as any;
  }

  const truth = (baseline: string[]) => ({
    kind: 'sampled' as const,
    resources: [{ uri: R(1), properties: new Map([['http://purl.org/dc/terms/identifier', ['A']]]) }],
    baseline,
  });

  it('is inconclusive, not NO, when the halves exceed the baseline', async () => {
    // The baseline was one page; the two halves legitimately return more. Reading
    // that as a failed partition records a working filter as broken — and it
    // would go into a public findings document as a defect in the product.
    const result = await caseNegationPair({
      http: http([body([R(1)]), body([R(2), R(3), R(4)])]),
      queryBase: QB, truth: truth([R(1), R(2)]), usePost: true,
      known: { term: 'dcterms:identifier', value: 'A', uri: R(1) },
    } as any);
    expect(result.verdict).toBe('inconclusive');
    expect(result.reason).toMatch(/page rather than the whole collection/);
    expect(result.expected).toBeDefined();
  });

  it('still judges a genuine partition when the baseline is complete', async () => {
    const result = await caseNegationPair({
      http: http([body([R(1)]), body([R(2), R(3)])]),
      queryBase: QB, truth: truth([R(1), R(2), R(3)]), usePost: true,
      known: { term: 'dcterms:identifier', value: 'A', uri: R(1) },
    } as any);
    expect(result.verdict).toBe('supported');
  });
});

describe('caseSearchTerms — the request follows the oslc.searchTerms grammar', () => {
  // OSLC Query: search_terms ::= string_esc ("," string_esc)* — each term is a
  // QUOTED string. Polarion answers 500 to an unquoted term and the right hits to
  // a quoted one, so an unquoted request measured the probe, not the server.
  const titled = (titles: string[]): GroundTruth => ({
    kind: 'sampled',
    resources: titles.map((t, i) => ({ uri: R(i + 1), properties: new Map([[TITLE, [t]]]) })),
    baseline: titles.map((_, i) => R(i + 1)),
  });

  /** A server that implements the grammar: quoted terms only, else 500. */
  function grammarServer(hits: string[]) {
    return {
      request: jest.fn(async (config: any) => {
        const params = config.method === 'POST'
          ? new URLSearchParams(String(config.data))
          : new URL(String(config.url)).searchParams;
        const term = params.get('oslc.searchTerms') ?? '';
        const quoted = /^"[^"]*"$/.test(term);
        return {
          status: quoted ? 200 : 500,
          headers: { 'content-type': 'application/rdf+xml' },
          data: quoted ? membersBody(hits) : 'malformed search terms',
        };
      }),
    } as any;
  }

  it('is supported by a server that accepts only quoted terms', async () => {
    const http = grammarServer([R(1)]);
    const result = await caseSearchTerms(ctx(http, titled(['Aardvark', 'Badger', 'Capybara'])));
    expect(result.verdict).toBe('supported');
  });

  // The word is unique within the five SAMPLED resources, not the collection:
  // Polarion's "security" was in EL-11 and fifteen others outside the sample.
  // A search is not an identity filter; it is judged by containment.
  const sampleOfThree = (): GroundTruth => ({
    ...titled(['Aardvark', 'Badger', 'Capybara']),
    baseline: [R(1), R(2), R(3), R(4), R(5), R(6)],
  });

  it('is supported when the resource carrying the word comes back among others that carry it too', async () => {
    const result = await caseSearchTerms(ctx(grammarServer([R(1), R(4), R(5)]), sampleOfThree()));
    expect(result.verdict).toBe('supported');
  });

  it('is unsupported when the resource carrying the word is not among the results', async () => {
    const result = await caseSearchTerms(ctx(grammarServer([R(2), R(4)]), sampleOfThree()));
    expect(result.verdict).toBe('unsupported');
  });

  it('is ignored when the whole baseline comes back', async () => {
    const result = await caseSearchTerms(ctx(grammarServer([R(1), R(2), R(3), R(4), R(5), R(6)]), sampleOfThree()));
    expect(result.verdict).toBe('ignored');
  });

  it('sends the unique word as one quoted string', async () => {
    const http = grammarServer([R(1)]);
    await caseSearchTerms({ ...ctx(http, titled(['Aardvark', 'Badger', 'Capybara'])), usePost: false });
    const url = new URL(String(http.request.mock.calls[0][0].url));
    expect(url.searchParams.get('oslc.searchTerms')).toBe('"aardvark"');
  });
});

describe('resolveDistinguishing — a fallback predicate says why', () => {
  it('reports what dcterms:identifier returned before falling back to dcterms:title', async () => {
    // Polarion: dcterms:identifier="DP-313" returns 0 though DP-313 carries it,
    // so the filter verdicts end up resting on dcterms:title. That fallback is a
    // finding about identifier filtering, and must not vanish from the reason.
    const truth: GroundTruth = {
      kind: 'sampled',
      resources: [
        { uri: R(1), properties: new Map([[IDENT, ['ID-1']], [TITLE, ['Aardvark']]]) },
        { uri: R(2), properties: new Map([[IDENT, ['ID-2']], [TITLE, ['Badger']]]) },
      ],
      baseline: [R(1), R(2)],
    };
    const http = {
      request: jest.fn(async (config: any) => {
        const where = new URLSearchParams(String(config.data)).get('oslc.where') ?? '';
        const hits = where === 'dcterms:title="Aardvark"' ? [R(1)] : [];
        return { status: 200, headers: {}, data: membersBody(hits) };
      }),
    } as any;
    const resolved = await resolveDistinguishing({ http, queryBase: QUERY_BASE, truth, usePost: true });
    expect(resolved.known?.term).toBe('dcterms:title');
    expect(resolved.reason).toContain('dcterms:title="Aardvark" returns exactly one resource');
    expect(resolved.reason).toContain('dcterms:identifier="ID-1" (0)');
    expect(resolved.reason).toContain('dcterms:identifier="ID-2" (0)');
  });
});
