import { probeQueryGet, probeQueryPost, type ProbeHttp, type ProbeResponse } from './request.js';
import {
  canOrderBy,
  distinguishingCandidates,
  filterablePredicates,
  type Distinguishing,
  enoughForPaging,
  termForSearch,
  type GroundTruth,
} from './ground-truth.js';
import {
  judgeComplement,
  judgeFilter,
  judgeOrdering,
  judgePartition,
  judgeRange,
  judgeSearch,
  memberURIs,
  type CaseResult,
} from './verdicts.js';

const DCTERMS_TITLE = 'http://purl.org/dc/terms/title';

/** What every case needs: how to send, where to send it, and what is known. */
export interface CaseContext {
  http: ProbeHttp;
  queryBase: string;
  truth: GroundTruth;
  /** POST-form query by default (§6.3); GET where case 2 showed POST does not work. */
  usePost: boolean;
  /**
   * An `oslc.prefix` declaration to send with every request, set once
   * prefix discovery has shown the server predefines nothing.
   *
   * DOORS Next predefines no prefixes at all: `oslc.select=dcterms:title`
   * answers `400 Undefined namespace prefix: dcterms`. Without this, every case
   * after prefix discovery failed for a reason prefix discovery had already
   * established, and `select: NO` recorded a missing declaration as missing
   * support.
   */
  prefixes?: string;
  /**
   * A value confirmed by query to identify exactly one resource, resolved once
   * before the filter cases run. Absent when nothing could be confirmed.
   */
  known?: Distinguishing;
  /**
   * Why {@link known} is absent, in the run's own terms — a data limit, or a
   * server that returned the whole baseline for every candidate.
   */
  knownReason?: string;
}

/**
 * The prefixes the probe's own clauses use, as an `oslc.prefix` value.
 *
 * Only these: a declaration is a claim about what the clause needs, and padding
 * it with prefixes no case uses would test the server's tolerance for unused
 * declarations rather than its query support.
 */
export const PROBE_PREFIXES = [
  'dcterms=<http://purl.org/dc/terms/>',
  'foaf=<http://xmlns.com/foaf/0.1/>',
].join(',');

/**
 * What a correct answer to a construct looks like, which is not the same for all
 * of them:
 *
 * - `identity` — exactly the one known resource. True of `=`, `in [v]`, `and`,
 *   `or` and `v*` **as templated here**, because each of those clauses names a
 *   single value that one resource carries.
 * - `complement` — the baseline without that resource: `!=`.
 * - `range` — zero or many, boundary excluded: `>`.
 * - `unjudgeable` — the clause is well-formed but nothing known can match it, so
 *   only an outright refusal is informative: the scoped term asks for a creator
 *   *named* like an identifier value.
 *
 * Judging all of them as `identity` marked a conformant server `unsupported` for
 * the last three: `!=` correctly returns everything else, `>` correctly returns a
 * range, and the scoped term correctly returns nothing.
 */
export type ConstructExpectation = 'identity' | 'complement' | 'range' | 'unjudgeable';

export const WHERE_CONSTRUCTS: Array<{
  name: string;
  template: (p: string, v: string) => string;
  inSyntax: boolean;
  expectation: ConstructExpectation;
}> = [
  { name: 'equality',       template: (p, v) => `${p}="${v}"`,                        inSyntax: true,  expectation: 'identity' },
  { name: 'inequality',     template: (p, v) => `${p}!="${v}"`,                       inSyntax: true,  expectation: 'complement' },
  { name: 'comparison',     template: (p, v) => `${p}>"${v}"`,                        inSyntax: true,  expectation: 'range' },
  { name: 'set-membership', template: (p, v) => `${p} in ["${v}"]`,                   inSyntax: true,  expectation: 'identity' },
  { name: 'conjunction',    template: (p, v) => `${p}="${v}" and ${p}="${v}"`,        inSyntax: true,  expectation: 'identity' },
  { name: 'scoped-terms',   template: (_p, v) => `dcterms:creator{foaf:name="${v}"}`, inSyntax: true,  expectation: 'unjudgeable' },
  // Not in the OSLC query syntax. A server rejecting these is entirely
  // correct and must never be triaged as a defect. They are probed because a
  // server that *does* support them offers capability worth knowing about —
  // and worth deciding, deliberately, whether to depend on.
  { name: 'disjunction',    template: (p, v) => `${p}="${v}" or ${p}="${v}"`,         inSyntax: false, expectation: 'identity' },
  { name: 'wildcard',       template: (p, v) => `${p}="${v}*"`,                       inSyntax: false, expectation: 'identity' },
];

/** Send by whichever method the context selected, recording the exchange. */
function send(ctx: CaseContext, params: Array<[string, string]>): Promise<ProbeResponse> {
  const withPrefixes: Array<[string, string]> = ctx.prefixes
    ? [['oslc.prefix', ctx.prefixes], ...params]
    : params;
  // Nothing to send, nothing to POST: a form POST with an empty body is not a
  // query, and servers answer 415 or 403 to it. POST-query is for parameter lists
  // too long for a URL, so an unparameterised query has no use for it.
  return ctx.usePost && withPrefixes.length > 0
    ? probeQueryPost(ctx.http, ctx.queryBase, withPrefixes)
    : probeQueryGet(ctx.http, ctx.queryBase, withPrefixes);
}

/**
 * A case that cannot be judged, declared without sending anything.
 *
 * `expected` is mandatory here (§10): the run's handover of what it could not
 * settle is only actionable if it says what a correct result looks like, so the
 * caller can check it against the server's own UI.
 */
function inconclusive(name: string, reason: string, expected: string): CaseResult {
  return { name, verdict: 'inconclusive', reason, expected, transcripts: [] };
}

/** An error status is the answer, recorded as such rather than thrown. */
function statusFailure(name: string, response: ProbeResponse, what: string): CaseResult | null {
  if (response.status < 400) return null;
  return {
    name,
    verdict: 'unsupported',
    reason: `${what} answered ${response.status}`,
    transcripts: [response.transcript],
  };
}

/**
 * Confirm, by query, a value that identifies exactly one resource.
 *
 * Ground truth samples five members, so a value unique among those five may be
 * shared by hundreds outside them — DOORS Next has 582 artifacts and repeated
 * template titles. Filtering on such a value returns several resources and the
 * case reports `unsupported` for a filter that did exactly the right thing.
 *
 * Each candidate is tried until one comes back alone. A candidate that returns
 * the WHOLE baseline is not a data problem and stops the search: no value can be
 * confirmed against a server that is not filtering, and reporting that as "no
 * distinguishing value" would hide the finding the filter cases exist to make.
 */
export async function resolveDistinguishing(
  ctx: CaseContext
): Promise<{ known?: Distinguishing; reason: string }> {
  const candidates = distinguishingCandidates(ctx.truth);
  if (candidates.length === 0) {
    return { reason: ctx.knownReason ?? 'no value identifies exactly one resource' };
  }

  const notUnique: string[] = [];
  for (const candidate of candidates) {
    const response = await send(ctx, [['oslc.where', `${candidate.term}="${candidate.value}"`]]);
    if (response.status >= 400) {
      return { reason: `a filter on ${candidate.term} answered ${response.status}` };
    }
    const returned = memberURIs(response.body, ctx.queryBase);
    if (returned.length === 1 && returned[0] === candidate.uri) {
      // Name what was tried first. Every filter verdict rests on this value, and a
      // fallback from dcterms:identifier to dcterms:title is itself a finding:
      // against Polarion, identifier="DP-313" returns 0 though DP-313 carries it,
      // and without this the report reads "where-identity: yes" as if identifier
      // filtering worked.
      const tried = notUnique.length > 0 ? `; tried first: ${notUnique.slice(0, 3).join(', ')}` : '';
      return {
        known: candidate,
        reason: `${candidate.term}="${candidate.value}" returns exactly one resource${tried}`,
      };
    }
    if (sameMembers(returned, ctx.truth.baseline)) {
      return {
        reason: 'every candidate filter returned the whole baseline, so the server is not filtering ' +
          'and no value can be confirmed',
      };
    }
    notUnique.push(`${candidate.term}="${candidate.value}" (${returned.length})`);
  }
  return {
    reason: `no sampled value proved unique when queried: ${notUnique.slice(0, 3).join(', ')}`,
  };
}

/** Set equality over member lists. */
function sameMembers(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((uri) => b.includes(uri));
}

/**
 * Case 1 — a bare request on the query base, no parameters.
 *
 * The specification does not say what this returns, so `unsupported` is a
 * legitimate outcome rather than a defect. In read-only mode this is what
 * supplies the baseline.
 */
export async function caseBareGet(ctx: CaseContext): Promise<CaseResult> {
  const response = await send(ctx, []);
  const failed = statusFailure('bare-query', response, 'an unparameterised query');
  if (failed) return failed;
  const members = memberURIs(response.body, ctx.queryBase);
  return {
    name: 'bare-query',
    verdict: members.length > 0 ? 'supported' : 'unsupported',
    reason: `${members.length} member(s) returned with no parameters`,
    transcripts: [response.transcript],
  };
}

/**
 * Case 2 — the same trivial query as POST and as GET.
 *
 * Establishes whether POST-query works, and therefore whether long queries are
 * possible at all: a server accepting only GET caps oslc.where and oslc.select
 * at the URL length limit.
 */
export async function casePostVersusGet(ctx: CaseContext): Promise<CaseResult> {
  // A real query, carried both ways. An EMPTY body was the bug: a form POST with
  // nothing in it is not an OSLC query, and ETM answers 415 to it while accepting
  // the same query with parameters — so POST-query was reported unsupported, and
  // the run then fell back to GET and claimed queries were capped by URL length.
  //
  // `oslc.pageSize` because this case runs before prefix discovery: a parameter
  // that names no prefix cannot fail for want of a declaration, so the only
  // difference between the two requests stays the method.
  const query: Array<[string, string]> = [['oslc.pageSize', '1']];
  const asPost = await probeQueryPost(ctx.http, ctx.queryBase, query);
  const asGet = await probeQueryGet(ctx.http, ctx.queryBase, query);
  const transcripts = [asPost.transcript, asGet.transcript];
  const postOk = asPost.status < 400;
  const getOk = asGet.status < 400;

  if (postOk && getOk) {
    return { name: 'post-versus-get', verdict: 'supported', reason: 'both POST and GET are accepted', transcripts };
  }
  if (getOk) {
    return {
      name: 'post-versus-get',
      verdict: 'unsupported',
      reason: `POST answered ${asPost.status} while GET answered ${asGet.status}: queries are limited to URL length`,
      transcripts,
    };
  }
  if (postOk) {
    return { name: 'post-versus-get', verdict: 'supported', reason: `POST is accepted; GET answered ${asGet.status}`, transcripts };
  }
  return {
    name: 'post-versus-get',
    verdict: 'unsupported',
    reason: `neither method was accepted (POST ${asPost.status}, GET ${asGet.status})`,
    transcripts,
  };
}

/** Case 3 — filter on a value known to identify exactly one resource. */
export async function caseWhereIdentity(ctx: CaseContext): Promise<CaseResult> {
  const known = ctx.known;
  if (!known) {
    return inconclusive(
      'where-identity',
      ctx.knownReason ?? 'no value identifies exactly one resource',
      'a filter on a value unique to one resource returns exactly that resource'
    );
  }
  const response = await send(ctx, [['oslc.where', `${known.term}="${known.value}"`]]);
  const failed = statusFailure('where-identity', response, `a filter on ${known.term}`);
  if (failed) return failed;
  const judged = judgeFilter({
    returned: memberURIs(response.body, ctx.queryBase),
    expectedURI: known.uri,
    baseline: ctx.truth.baseline,
  });
  return { name: 'where-identity', ...judged, transcripts: [response.transcript] };
}

/**
 * Case 4 — a filter and its negation, as two requests.
 *
 * The sharpest test available, because it needs nothing known in advance: the
 * two results must partition the baseline exactly, and an overlap proves the
 * filter was not applied even where both requests answered 200.
 */
export async function caseNegationPair(ctx: CaseContext): Promise<CaseResult> {
  const known = ctx.known;
  if (!known) {
    return inconclusive(
      'negation-pair',
      ctx.knownReason ?? 'no value identifies exactly one resource',
      'a filter and its negation together return the baseline exactly, and neither alone'
    );
  }
  const matching = await send(ctx, [['oslc.where', `${known.term}="${known.value}"`]]);
  const notMatching = await send(ctx, [['oslc.where', `${known.term}!="${known.value}"`]]);
  const transcripts = [matching.transcript, notMatching.transcript];

  for (const [response, label] of [[matching, 'the filter'], [notMatching, 'its negation']] as const) {
    if (response.status >= 400) {
      return { name: 'negation-pair', verdict: 'unsupported', reason: `${label} answered ${response.status}`, transcripts };
    }
  }
  const matched = memberURIs(matching.body, ctx.queryBase);
  const notMatched = memberURIs(notMatching.body, ctx.queryBase);

  // A partition can only be checked against a *complete* baseline. Where the
  // baseline was one page of a larger collection, the two halves legitimately
  // return resources it never listed, and the test reads that as "did not
  // account for the baseline" — recording a filter that works as broken.
  //
  // Measured against EWM: the negation returned 95 resources the unfiltered
  // query had not, and the verdict was NO. That would have gone into a public
  // findings document as a defect in the product.
  const returned = new Set([...matched, ...notMatched]);
  const beyondBaseline = [...returned].filter((uri) => !ctx.truth.baseline.includes(uri));
  if (beyondBaseline.length > 0) {
    return {
      name: 'negation-pair',
      verdict: 'inconclusive',
      reason:
        `the filter and its negation returned ${beyondBaseline.length} resource(s) the unfiltered query ` +
        `did not list, so the baseline of ${ctx.truth.baseline.length} was a page rather than the whole ` +
        'collection and a partition cannot be checked against it',
      expected: 'an unfiltered baseline listing every member, which a filter and its negation then divide exactly',
      transcripts,
    };
  }

  const judged = judgePartition({ matching: matched, notMatching: notMatched, baseline: ctx.truth.baseline });
  return { name: 'negation-pair', ...judged, transcripts };
}

/**
 * Case 5 — `oslc.select`, flat and nested.
 *
 * Evidence is that the returned properties narrow. For the nested form the
 * nested property must genuinely appear, since a server may accept `a{b}` and
 * return `a` alone.
 */
export async function caseSelect(ctx: CaseContext): Promise<CaseResult> {
  const flat = await send(ctx, [['oslc.select', 'dcterms:title']]);
  const nested = await send(ctx, [['oslc.select', 'dcterms:creator{foaf:name}']]);
  const transcripts = [flat.transcript, nested.transcript];

  if (flat.status >= 400) {
    return { name: 'select', verdict: 'unsupported', reason: `a flat oslc.select answered ${flat.status}`, transcripts };
  }
  const narrowed = !flat.body.includes('dcterms:identifier') && flat.body.includes('title');
  const nestedOk = nested.status < 400 && /foaf:name|<name/.test(nested.body);
  if (!narrowed) {
    return {
      name: 'select',
      verdict: 'ignored',
      reason: 'the projection did not narrow the properties returned',
      transcripts,
    };
  }
  return {
    name: 'select',
    verdict: 'supported',
    reason: nestedOk
      ? 'a flat projection narrowed the result and the nested property was present'
      : `a flat projection narrowed the result; the nested form answered ${nested.status} without the nested property`,
    transcripts,
  };
}

/** Case 8 — `oslc.orderBy` ascending against descending. */
export async function caseOrderBy(ctx: CaseContext): Promise<CaseResult> {
  const adequate = canOrderBy(ctx.truth, DCTERMS_TITLE);
  if (!adequate.ok) {
    return inconclusive(
      'order-by',
      adequate.reason,
      'the leading member differs between ascending and descending order'
    );
  }
  const ascending = await send(ctx, [['oslc.orderBy', '+dcterms:title']]);
  const descending = await send(ctx, [['oslc.orderBy', '-dcterms:title']]);
  const transcripts = [ascending.transcript, descending.transcript];

  for (const [response, label] of [[ascending, 'ascending'], [descending, 'descending']] as const) {
    if (response.status >= 400) {
      return { name: 'order-by', verdict: 'unsupported', reason: `${label} ordering answered ${response.status}`, transcripts };
    }
  }
  const judged = judgeOrdering(
    memberURIs(ascending.body, ctx.queryBase),
    memberURIs(descending.body, ctx.queryBase)
  );
  return { name: 'order-by', ...judged, transcripts };
}

/** Case 9 — paging: the page size honoured, and `oslc:nextPage` offered. */
export async function casePaging(ctx: CaseContext): Promise<CaseResult> {
  const pageSize = 2;
  const adequate = enoughForPaging(ctx.truth, pageSize);
  if (!adequate.ok) {
    return inconclusive(
      'paging',
      adequate.reason,
      `a page of ${pageSize} members and an oslc:nextPage pointing at the rest`
    );
  }
  const response = await send(ctx, [['oslc.pageSize', String(pageSize)]]);
  const failed = statusFailure('paging', response, 'a paged query');
  if (failed) return failed;

  const members = memberURIs(response.body, ctx.queryBase);
  const hasNextPage = /nextPage/.test(response.body);
  const transcripts = [response.transcript];

  // No paging at all: everything came back regardless of the parameter.
  if (members.length === ctx.truth.baseline.length) {
    return {
      name: 'paging',
      verdict: 'ignored',
      reason: `the whole baseline of ${members.length} was returned despite oslc.pageSize=${pageSize}`,
      transcripts,
    };
  }

  // Fewer members than the baseline and no way to reach the rest. This is the
  // only genuinely unsupported case: the collection is truncated, not paged.
  if (!hasNextPage) {
    return {
      name: 'paging',
      verdict: 'unsupported',
      reason: `${members.length} of ${ctx.truth.baseline.length} member(s) returned with no oslc:nextPage, ` +
        'so the rest cannot be reached',
      transcripts,
    };
  }

  // A page of the size asked for, and a link to the next.
  if (members.length === pageSize) {
    return {
      name: 'paging',
      verdict: 'supported',
      reason: `the page held ${pageSize} members and offered oslc:nextPage`,
      transcripts,
    };
  }

  // Paged, but at a size the server chose rather than the one requested — an
  // administrator-configured page size, which OSLC permits. Paging works and
  // every member is reachable; the parameter was accepted and disregarded, which
  // is what `ignored` means. Calling this unsupported would report a working
  // capability as missing; calling it supported would hide that a client cannot
  // size its own pages.
  return {
    name: 'paging',
    verdict: 'ignored',
    reason: `the page held ${members.length} members for oslc.pageSize=${pageSize}, with oslc:nextPage: ` +
      'the server pages at a size it chooses',
    transcripts,
  };
}

/** Case 10 — `oslc.searchTerms`: is full-text search implemented at all? */
export async function caseSearchTerms(ctx: CaseContext): Promise<CaseResult> {
  const found = termForSearch(ctx.truth, DCTERMS_TITLE);
  if (!found) {
    return inconclusive(
      'search-terms',
      `no word in ${DCTERMS_TITLE} is present in one resource and absent from the rest`,
      'a search for a term unique to one resource returns a set smaller than the baseline'
    );
  }
  // Quoted: the grammar is `search_terms ::= string_esc ("," string_esc)*`, and a
  // bare word is malformed. Polarion answers 500 to one and the right hits to the
  // quoted form, so sending it bare measured the probe rather than the server.
  // The term is a run of word characters (termForSearch splits on \W), so it
  // carries no quote or backslash that would need escaping.
  const response = await send(ctx, [['oslc.searchTerms', `"${found.term}"`]]);
  const failed = statusFailure('search-terms', response, 'a full-text search');
  if (failed) return failed;

  const members = memberURIs(response.body, ctx.queryBase);
  const judged = judgeSearch({ returned: members, expectedURI: found.uri, baseline: ctx.truth.baseline });
  return {
    name: 'search-terms',
    ...judged,
    reason: `searching for "${found.term}": ${judged.reason}`,
    transcripts: [response.transcript],
  };
}

/**
 * Case 3's companion — which prefixes a server predefines (§8.2).
 *
 * One prefix per request, with the rest of the term otherwise valid, so a
 * rejection is attributable to the prefix and nothing else. `oslc.where` and
 * `oslc.select` are probed separately because a server may resolve prefixes
 * when filtering but not when projecting.
 *
 * The trap: a clause accepted but IGNORED is recorded `inconclusive`, never
 * "predefined". A server that ignores oslc.where accepts every prefix, and
 * reading that as "all prefixes predefined" would be exactly backwards.
 */
export async function casePrefixDiscovery(ctx: CaseContext): Promise<CaseResult[]> {
  // An UNCONFIRMED candidate is enough here, and necessary: this case runs before
  // the distinguishing value is confirmed, because confirming one needs a query
  // whose prefixes may have to be declared — which is what this case decides. A
  // clause that is accepted but ignored is recorded inconclusive either way, so
  // uniqueness does not change any verdict this case can reach.
  const known = ctx.known ?? distinguishingCandidates(ctx.truth)[0];
  if (!known) {
    return [inconclusive(
      'prefix-discovery',
      ctx.knownReason ?? 'no value identifies exactly one resource' + ', so a prefix cannot be tested on a valid term',
      'an undeclared but predefined prefix is accepted; an unknown one is refused naming the prefix'
    )];
  }

  const results: CaseResult[] = [];
  for (const [param, clause] of [
    ['oslc.where', `${known.term}="${known.value}"`],
    ['oslc.select', 'dcterms:title'],
  ] as const) {
    const name = `prefix-discovery:${param}`;
    const response = await send(ctx, [[param, clause]]);
    const transcripts = [response.transcript];

    if (response.status >= 400) {
      results.push({
        name,
        verdict: 'unsupported',
        reason: `dcterms was not predefined for ${param}: the server answered ${response.status}`,
        transcripts,
      });
      continue;
    }
    if (param === 'oslc.where') {
      const judged = judgeFilter({
        returned: memberURIs(response.body, ctx.queryBase),
        expectedURI: known.uri,
        baseline: ctx.truth.baseline,
      });
      if (judged.verdict === 'ignored') {
        results.push({
          name,
          verdict: 'inconclusive',
          reason: 'the clause was accepted but ignored, so acceptance says nothing about the prefix',
          expected: 'a filter using a predefined prefix returns exactly the matching resource',
          transcripts,
        });
        continue;
      }
    }
    results.push({
      name,
      verdict: 'supported',
      reason: `dcterms is predefined for ${param}: an undeclared prefix was accepted and took effect`,
      transcripts,
    });
  }
  return results;
}

/**
 * §8.1 — each `oslc.where` construct as its own request and its own verdict.
 *
 * Not combined: an unsupported construct usually fails the whole filter, so one
 * request carrying several would attribute a single rejection to all of them.
 */
export async function caseWhereConstructs(ctx: CaseContext): Promise<CaseResult[]> {
  const known = ctx.known;
  if (!known) {
    return [inconclusive(
      'where-constructs',
      ctx.knownReason ?? 'no value identifies exactly one resource',
      'each construct either filters, is refused, or is accepted and ignored'
    )];
  }

  const results: CaseResult[] = [];
  for (const construct of WHERE_CONSTRUCTS) {
    const name = `where:${construct.name}`;
    const clause = construct.template(known.term, known.value);
    const response = await send(ctx, [['oslc.where', clause]]);
    const transcripts = [response.transcript];

    if (response.status >= 400) {
      results.push({
        name,
        verdict: 'unsupported',
        reason: construct.inSyntax
          ? `answered ${response.status}`
          : `answered ${response.status}, which is conformant: this construct is not in the OSLC query syntax`,
        transcripts,
      });
      continue;
    }
    // An accepted clause is judged against what a correct answer to THAT clause
    // is, not against the identity expectation the equality case uses.
    const returned = memberURIs(response.body, ctx.queryBase);
    const baseline = ctx.truth.baseline;
    switch (construct.expectation) {
      case 'complement':
        results.push({ name, ...judgeComplement({ returned, excludedURI: known.uri, baseline }), transcripts });
        break;
      case 'range':
        results.push({ name, ...judgeRange({ returned, boundaryURI: known.uri, baseline }), transcripts });
        break;
      case 'unjudgeable':
        // Accepted, and nothing known can match it: no creator is named like an
        // identifier value. The refusal above is the only sound signal for this
        // clause, so acceptance is reported as unsettled rather than as either
        // verdict — reporting it as unsupported marked conformant servers wrong.
        results.push({
          name,
          verdict: 'inconclusive',
          reason: 'the clause was accepted; its effect cannot be judged, because no value is known ' +
            'that a correct server would match on the nested term',
          expected: 'a scoped term on a nested value known to identify one resource returns exactly it',
          transcripts,
        });
        break;
      default:
        results.push({ name, ...judgeFilter({ returned, expectedURI: known.uri, baseline }), transcripts });
    }
  }
  return results;
}
