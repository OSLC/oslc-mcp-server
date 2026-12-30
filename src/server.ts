import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { OSLCClient } from 'oslc-client';
// rdflib is CommonJS — default import, not named. See the note in discovery.ts.
import rdflib from 'rdflib';
import type {
  DiscoveryResult,
  McpToolDefinition,
  McpResourceDefinition,
} from 'oslc-service/mcp';
import {
  generateTools,
  buildMcpResources,
  handleGetResource,
  handleUpdateResource,
  handleDeleteResource,
  handleListResourceTypes,
  handleQueryResources,
  resourceToJson,
  formatCatalogContent,
} from 'oslc-service/mcp';
import type { GeneratedTool } from 'oslc-service/mcp';
import { discover, discoverServiceProvider, ACCEPT_RDF } from './discovery.js';
import type { ServerConfig } from './server-config.js';
import type { CatalogResolution } from './catalog-resolution.js';
import { resolveConfigurationCatalogUrl } from './catalog-resolution.js';
import { describeDiscovery, describeDiscoveryDocument } from './describe-discovery.js';
import { createRseAdapter, httpFromAxios, type RseAdapter } from './adapters/rse-sysml/index.js';
import { DEFAULT_REPORT_PATH } from './config-file.js';
import { runProbe, type ProbeRun } from './probe/orchestrate.js';
import { formatProbeReport } from './probe/report.js';
import { writeFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { writeProbeReport } from './probe-report-path.js';
import { assertToolUrls, describeError, type OriginScope } from './trusted-origins.js';
import { checkTurtleSupport, formatTurtleCheck, type HttpGetter } from './representation.js';
import { buildPrefixDeclaration, undeclarablePrefixes } from './oslc-prefixes.js';
import { membersFromStore, totalCountFromStore } from './oslc-members.js';

const { serialize: rdfSerialize, parse: rdfParse, graph: rdfGraph } = rdflib;

/**
 * HTTP-based MCP context adapter that wraps OSLCClient for the generic handlers.
 * The shared handlers expect an OslcMcpContext, but the standalone server uses
 * OSLCClient directly. This adapter bridges the gap for the generic tool handlers.
 */
export class HttpToolContext {
  readonly serverName: string;
  readonly serverBase: string;
  private client: OSLCClient;
  private catalogURL: string;

  constructor(client: OSLCClient, serverURL: string, catalogURL: string, serverName?: string) {
    this.client = client;
    this.serverName = serverName ?? 'oslc-mcp-server';
    this.serverBase = serverURL;
    this.catalogURL = catalogURL;
  }

  /**
   * Create a new ServiceProvider by POSTing Turtle to the catalog URL.
   */
  async createServiceProvider(title: string, slug: string, description?: string): Promise<string> {
    const descLine = description ? `\n   dcterms:description "${description}" .` : ' .';
    const turtle = `@prefix dcterms: <http://purl.org/dc/terms/> .\n<> dcterms:title "${title}" ;${descLine}`;
    const response = await (this.client as any).client.post(this.catalogURL, turtle, {
      headers: {
        'Content-Type': 'text/turtle',
        'Accept': 'text/turtle',
        'OSLC-Core-Version': '2.0',
        'Slug': slug,
      },
    });
    return response.headers?.location ?? `${this.catalogURL}/${slug}`;
  }

  async getResource(uri: string): Promise<{ turtle: string; etag: string }> {
    const resource = await this.client.getResource(uri, '2.0', ACCEPT_RDF);
    let turtle = '';
    // No base URI: keep every URI absolute (see handleUpdateResource).
    rdfSerialize(null, resource.store, undefined as unknown as string, 'text/turtle', (err, content) => {
      if (!err && content) turtle = content;
    });
    const etag = resource.etag ?? '';
    return { turtle, etag };
  }

  async createResource(factoryURI: string, turtle: string): Promise<string> {
    // POST RDF/XML, not Turtle -- the same reason updateResource does, and it
    // was fixed there first. RDF/XML is the OSLC Core 2.0 baseline every
    // provider must support; Turtle is optional, and ELM largely does not take
    // it on writes. DOORS Next rejects a Turtle creation body outright with
    //   415  CRRRS6402E  Content is not allowed. Content type must be application/rdf+xml
    // where the identical body as RDF/XML is accepted. The handler works in
    // Turtle because rdflib does; the wire format is this layer's decision, so
    // the conversion belongs here.
    const store = rdfGraph();
    rdfParse(turtle, store, factoryURI, 'text/turtle');
    let rdfxml = '';
    rdfSerialize(null, store, undefined as unknown as string, 'application/rdf+xml', (err, content) => {
      if (!err && content) rdfxml = content;
    });
    if (!rdfxml) throw new Error(`Could not serialize the new resource to RDF/XML for ${factoryURI}.`);

    // Same reasoning as the PUT hook: diagnosing a rejected create means seeing
    // the bytes that were actually sent.
    if (process.env.OSLC_MCP_DEBUG_PUT) {
      const { writeFileSync } = await import('node:fs');
      const name = `${Date.now()}-create-${factoryURI.split('/').pop()}.rdf`;
      writeFileSync(`${process.env.OSLC_MCP_DEBUG_PUT}/${name}`, rdfxml);
    }

    const response = await (this.client as any).client.post(factoryURI, rdfxml, {
      headers: {
        'Content-Type': 'application/rdf+xml',
        'Accept': 'application/rdf+xml',
        'OSLC-Core-Version': '2.0',
      },
    });
    return response.headers?.location ?? '';
  }

  async updateResource(uri: string, turtle: string, etag: string): Promise<void> {
    // PUT RDF/XML, not Turtle. RDF/XML is the OSLC Core 2.0 baseline every
    // provider must support; Turtle is optional, and ELM largely does not take
    // it on writes -- ETM answers `415 Unsupported Media Type` for a
    // VersionedTestCase, where the identical body as RDF/XML returns 200. The
    // handler works in Turtle because rdflib does; the wire format is this
    // layer's decision, so the conversion belongs here.
    const store = rdfGraph();
    rdfParse(turtle, store, uri, 'text/turtle');
    let rdfxml = '';
    rdfSerialize(null, store, undefined as unknown as string, 'application/rdf+xml', (err, content) => {
      if (!err && content) rdfxml = content;
    });
    if (!rdfxml) throw new Error(`Could not serialize the update to RDF/XML for ${uri}.`);

    // OSLC_MCP_DEBUG_PUT=<dir> writes each PUT body out. Diagnosing a rejected
    // write means seeing the bytes; reconstructing them by reasoning is how an
    // afternoon disappears.
    if (process.env.OSLC_MCP_DEBUG_PUT) {
      const { writeFileSync } = await import('node:fs');
      const name = `${Date.now()}-${uri.split('/').pop()}.rdf`;
      writeFileSync(`${process.env.OSLC_MCP_DEBUG_PUT}/${name}`, rdfxml);
    }

    await (this.client as any).client.put(uri, rdfxml, {
      headers: {
        'Content-Type': 'application/rdf+xml',
        'OSLC-Core-Version': '2.0',
        'If-Match': etag,
      },
    });
  }

  async deleteResource(uri: string): Promise<void> {
    const resource = await this.client.getResource(uri, '2.0', ACCEPT_RDF);
    await this.client.deleteResource(resource, '2.0');
  }

  async queryResources(queryURL: string, params: { where?: string; select?: string; orderBy?: string }): Promise<string> {
    const clauses = [params.where, params.select, params.orderBy];
    const parts: string[] = [];

    // Declare the prefixes the clauses use. Servers differ on what they
    // predefine and DOORS Next predefines nothing, so an undeclared `dcterms:`
    // is a 400 there and works elsewhere. Declaring costs nothing where the
    // server already knows the prefix.
    const prefixDeclaration = buildPrefixDeclaration(clauses);
    if (prefixDeclaration) parts.push(`oslc.prefix=${encodeURIComponent(prefixDeclaration)}`);

    if (params.where) parts.push(`oslc.where=${encodeURIComponent(params.where)}`);
    if (params.select) parts.push(`oslc.select=${encodeURIComponent(params.select)}`);
    if (params.orderBy) parts.push(`oslc.orderBy=${encodeURIComponent(params.orderBy)}`);

    // A queryBase may already carry query parameters — DOORS Next advertises
    // bases like `.../query?componentURI=…`. Appending '?' unconditionally
    // produced a URL with two '?', which the server accepts and silently
    // mishandles rather than rejecting.
    const separator = queryURL.includes('?') ? '&' : '?';
    const fullURL = parts.length > 0 ? `${queryURL}${separator}${parts.join('&')}` : queryURL;
    const resource = await this.client.getResource(fullURL, '2.0', ACCEPT_RDF);

    const store = resource.store;
    // The store's container subject uses the base URL without query parameters,
    // even though fullURL includes them.
    const containerBaseURL = fullURL.split('?')[0];
    const memberURIs = membersFromStore(store, containerBaseURL);
    const totalCount = totalCountFromStore(store);
    const undeclared = undeclarablePrefixes(clauses);

    if (memberURIs.length === 0) {
      // No members found. Return the container itself rather than an empty
      // list: an empty list reads as "nothing matched", and the likelier causes
      // are an undeclared prefix or a membership predicate we failed to read.
      return JSON.stringify({
        members: [],
        totalCount,
        note:
          'No members were read from this response. If the server reported a totalCount above zero, ' +
          'the membership predicate was not recognised. Check the container representation below.',
        undeclaredPrefixes: undeclared.length > 0 ? undeclared : undefined,
        container: resourceToJson(store, fullURL),
      }, null, 2);
    }

    const members = memberURIs.map((uri) => resourceToJson(store, uri));

    // totalCount is reported alongside, not instead: they differ legitimately
    // when a response is paged, and informatively when membership was misread.
    return JSON.stringify({
      members,
      count: members.length,
      totalCount,
      undeclaredPrefixes: undeclared.length > 0 ? undeclared : undefined,
    }, null, 2);
  }

  getGeneratedHandler(_name: string): ((args: Record<string, unknown>) => Promise<string>) | undefined {
    return undefined; // Not used — the standalone server has its own handler map
  }

  getDiscoveryResult(): DiscoveryResult | undefined {
    return undefined; // Not used directly
  }
}

// Generic tool definitions (same as embedded middleware)
export const GENERIC_TOOLS: McpToolDefinition[] = [
  {
    name: 'create_service_provider',
    description:
      'Create a new ServiceProvider in the catalog. A ServiceProvider is a container for OSLC resources — create one before creating domain resources. After creation, restart the MCP server to discover new create/query tools for this ServiceProvider.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Display name for the ServiceProvider (e.g., "EU-Rent")' },
        slug: { type: 'string', description: 'URL-safe identifier used in the ServiceProvider URI (e.g., "eu-rent" produces /oslc/eu-rent)' },
        description: { type: 'string', description: 'Optional description of the ServiceProvider' },
      },
      required: ['title', 'slug'],
    },
  },
  {
    name: 'describe_discovery',
    description:
      'Report what OSLC discovery found for this server and which URL each generated tool will actually hit: the catalog URL and how it was resolved, every service provider, every creation factory and query capability, and every resource shape that failed to fetch. Read-only — makes no requests. Use it when a tool is missing or appears to reach the wrong place.',
    inputSchema: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'probe_oslc',
    description:
      'Measure what this server actually implements of OSLC Query, by creating a small fixture, querying it, and removing it again. Where the server cannot be written to, it queries existing content instead and reports which measurements it could not make. Records every HTTP exchange as evidence. Writes only resources it creates and marks PROBE-, and deletes them; it never modifies pre-existing content.',
    inputSchema: {
      type: 'object',
      properties: {
        serviceProviderURI: { type: 'string', description: 'Service provider to probe. Defaults to the first discovered.' },
        queryBase: { type: 'string', description: 'Query capability base to probe. Defaults to the first advertised by that service provider.' },
        onDeleteUnsupported: {
          type: 'string',
          enum: ['stop', 'proceed', 'read-only'],
          description: 'What to do if the server does not support DELETE: stop and report (default), proceed and accept a permanently populated target, or fall back to read-only.',
        },
        reportPath: { type: 'string', description: 'Where to write the full report, transcripts included: a .md file inside the configuration folder. Relative paths start there.' },
        timeoutMs: { type: 'number', description: "Per-request timeout in milliseconds. Defaults to the client's own (30000). Raise it for large query bases whose unpaged queries are slow." },
      },
      required: [],
    },
  },
  {
    name: 'check_turtle_support',
    description:
      'Ask this server for Turtle and report what it returned: Turtle that parses, an error status, another representation, or a body typed as Turtle that does not parse. Records the full HTTP exchange as evidence. Defaults to the catalog URL. Note that a server may disregard the Accept header and still be conformant, so this reports what the server did, not what it can do.',
    inputSchema: {
      type: 'object',
      properties: {
        uri: {
          type: 'string',
          description: "Resource to request as Turtle. Defaults to this server's catalog URL.",
        },
      },
      required: [],
    },
  },
  {
    name: 'get_resource',
    description: 'Fetch an OSLC resource by URI and return all its properties.',
    inputSchema: {
      type: 'object',
      properties: {
        uri: { type: 'string', description: 'The URI of the resource to fetch' },
      },
      required: ['uri'],
    },
  },
  {
    name: 'update_resource',
    description:
      'Update an OSLC resource. Provided properties replace existing values; omitted properties are unchanged.',
    inputSchema: {
      type: 'object',
      properties: {
        uri: { type: 'string', description: 'The URI of the resource to update' },
        properties: {
          type: 'object',
          description: 'Properties to set (key-value pairs)',
        },
      },
      required: ['uri', 'properties'],
    },
  },
  {
    name: 'delete_resource',
    description: 'Delete an OSLC resource by URI.',
    inputSchema: {
      type: 'object',
      properties: {
        uri: { type: 'string', description: 'The URI of the resource to delete' },
      },
      required: ['uri'],
    },
  },
  {
    name: 'list_resource_types',
    description:
      'List all discovered OSLC resource types with their creation factories, query capabilities, and property summaries.',
    inputSchema: {
      type: 'object',
      properties: {},
      required: [],
    },
  },
  {
    name: 'query_resources',
    description:
      'Query OSLC resources using a query capability URL. With one consolidated QueryCapability per ServiceProvider, narrow by resource type by passing rdf:type=<...> in the where argument. '
      + 'Prefixes used in where/select/orderBy are declared automatically for well-known vocabularies (dcterms, oslc, rdf, the OSLC domains, and the Jazz vocabularies); a prefix that cannot be declared is reported back as undeclaredPrefixes. '
      + 'Returns { members, count, totalCount } — totalCount is the server\'s own count of the whole result set and may exceed count when the response is paged.',
    inputSchema: {
      type: 'object',
      properties: {
        queryBase: {
          type: 'string',
          description: 'The query capability URL',
        },
        where: {
          type: 'string',
          description:
            'OSLC query constraint (oslc.where). Example: rdf:type=<http://www.omg.org/spec/BMM#Vision> or dcterms:title="My Resource"',
        },
        select: {
          type: 'string',
          description: 'Property projection (oslc.select)',
        },
        orderBy: {
          type: 'string',
          description: 'Sort order (oslc.orderBy)',
        },
      },
      required: ['queryBase'],
      // Reject an unknown property rather than ignoring it. Without this a
      // caller who names the constraint `filter` -- as this tool once did, and
      // as no OSLC server does -- gets an UNFILTERED result set and a 200,
      // indistinguishable from a constraint that matched everything. A
      // validation error naming the allowed properties is self-correcting.
      additionalProperties: false,
    },
  },
  // Mirrors the oslc://catalog MCP resource. Some MCP host transports
  // (notably Claude Desktop's stdio chat-style mode) surface tools but
  // not generic resources to the assistant; this tool wrapper makes
  // catalog content reachable from any tool-only client.
  {
    name: 'read_catalog',
    description:
      'Return the OSLC ServiceProvider Catalog: every ServiceProvider on this server with its creation factories, query capabilities, resource types, vocabulary references (oslc:domain), and shape references (oslc:resourceShape). Mirrors the oslc://catalog MCP resource. Fetch the referenced vocabulary and shape URIs with get_resource for their full content.',
    inputSchema: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'list_configurations',
    description:
      'List the configurations a configuration-management server offers, so the user can choose one. Reads whichever configured server advertises a configuration catalog in its rootservices — an ELM GCM or CDCM server — and prefers the GLOBAL configuration catalog, because a global configuration is what spans applications and makes links between versioned requirements, model elements, test cases and work items resolve. Follow with set_configuration_context, normally with allServers:true.',
    inputSchema: {
      type: 'object',
      properties: {
        server: {
          type: 'string',
          description: 'Alias of the configuration server to read. Omit to search every configured server for one that advertises a configuration catalog.',
        },
      },
      required: [],
    },
  },
  {
    name: 'get_configuration_context',
    description:
      'Report the OSLC Configuration-Context this server currently sends, and whether one is set at all. Read-only, makes no requests. A configuration-enabled ELM project area resolves every request against a stream or baseline; without a context the server picks one for you, so a query that looks right can be answering about the wrong configuration.',
    inputSchema: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'set_configuration_context',
    description:
      'Set or clear the OSLC Configuration-Context sent with every subsequent request, without restarting. Use when the user names a global configuration to work in, or switches to a different one — a global configuration spans several applications, so pass allServers:true to point every configured server at it in one call. Pass an empty uri to clear. The URI is checked for reachability and the result is reported, but it is still applied if unreachable, so a context can be set before its configuration exists.',
    inputSchema: {
      type: 'object',
      properties: {
        uri: {
          type: 'string',
          description: 'Configuration URI — a global configuration from the GC application, or a local stream/baseline. Empty string clears the context.',
        },
        allServers: {
          type: 'boolean',
          description: 'Apply to every configured server, not just this one. Use for a global configuration. Default false.',
        },
      },
      required: ['uri'],
    },
  },
  {
    name: 'read_service_provider',
    description:
      'Return one ServiceProvider in the same format as read_catalog — its creation factories, query capabilities, resource types, vocabulary references (oslc:domain), and shape references — fetched on demand from the supplied ServiceProvider URL. Use this when read_catalog returns many ServiceProviders and you want to drill into one without forcing the server to crawl every SP at startup. The shape documents referenced by factories are fetched too; their content can be retrieved with get_resource.',
    inputSchema: {
      type: 'object',
      properties: {
        serviceProviderURL: {
          type: 'string',
          description: 'The OSLC ServiceProvider resource URL (the URI listed under oslc:serviceProvider in the catalog).',
        },
      },
      required: ['serviceProviderURL'],
    },
  },
];

/** Names of the generic tools, for routing a prefixed call to its server. */
const GENERIC_TOOL_NAMES = new Set(GENERIC_TOOLS.map((t) => t.name));

/** One connected OSLC server, as prepared by `main()`. */
/**
 * The current `JSESSIONID`, which Jazz servers want echoed as
 * `X-Jazz-CSRF-Prevent` on a mutating request.
 *
 * Required by some operations and not others — measured, EWM accepted a `POST`
 * to a creation factory without it and refused the `DELETE` of the resource it
 * had just created, with a `403` that reads as a permission problem and is not
 * one. Worse, that refusal *masks* a genuine permission refusal underneath, so
 * a probe without the header can record "delete unsupported" for a server that
 * supports it.
 *
 * Returns undefined against a server that sets no such cookie, where the header
 * is simply not sent.
 */
/**
 * Apply a Configuration-Context to a running server, or clear it with null.
 *
 * Three places have to agree or the change is half-made: the client's own
 * field, the axios default header that actually goes on the wire, and the
 * ServerConfig that `describe_discovery` and `get_configuration_context`
 * report from. Setting only the first is the easy mistake — requests would
 * carry the old context while every report claimed the new one.
 */
function applyConfigurationContext(spec: StartedServer, uri: string | null): void {
  spec.config.configurationContext = uri ?? undefined;
  spec.client.configuration_context = uri;
  const common = spec.client.client.defaults.headers.common;
  if (uri) common['Configuration-Context'] = uri;
  else delete common['Configuration-Context'];
}

/** Is this configuration URI reachable? Advisory only — never blocks a set. */
async function configurationReachable(
  client: OSLCClient, uri: string
): Promise<{ ok: boolean; detail: string }> {
  try {
    const r = await client.client.get(uri, {
      headers: { Accept: 'application/rdf+xml', 'OSLC-Core-Version': '2.0' },
      validateStatus: () => true,
    });
    const status = r?.status;
    if (status >= 200 && status < 300) return { ok: true, detail: `HTTP ${status}` };
    return { ok: false, detail: `HTTP ${status}` };
  } catch (e) {
    return { ok: false, detail: e instanceof Error ? e.message : String(e) };
  }
}

async function jazzCsrfToken(client: OSLCClient, serverURL: string): Promise<string | undefined> {
  try {
    const jar = (client as any).jar;
    if (!jar?.getCookies) return undefined;
    const cookies = await jar.getCookies(serverURL);
    return cookies?.find((c: { key: string }) => c.key === 'JSESSIONID')?.value;
  } catch {
    return undefined;
  }
}

export interface StartedServer {
  alias: string;
  client: OSLCClient;
  discovery: DiscoveryResult;
  config: ServerConfig;
  /** How `config.catalogURL` was arrived at — reported by describe_discovery. */
  catalog: CatalogResolution;
  /** '' for a single server; `${alias}_` when several are configured. */
  prefix: string;
}

/**
 * Per-server mutable runtime: its context, current discovery, and the tools
 * and resources derived from them. Tool names and resource URIs are already
 * namespaced by the server's prefix, so the MCP surface is flat.
 */
interface ServerRuntime {
  spec: StartedServer;
  context: HttpToolContext;
  /** Present only when the entry names one. Null is the whole of the
   *  removability guarantee: every handler below falls through to the OSLC
   *  path it has always used. */
  adapter: RseAdapter | null;
  discovery: DiscoveryResult;
  handlers: Map<string, (args: any) => Promise<string>>;
  tools: McpToolDefinition[];
  resources: McpResourceDefinition[];
  rebuild(): void;
}

/**
 * Build and start the MCP server over one or more OSLC servers.
 *
 * With a single server, tool names and the `oslc://catalog` resource URI are
 * exactly as before — existing configurations are unaffected. With several,
 * each is prefixed by its alias so a call is unambiguous about which server
 * it reaches.
 */
/**
 * Write what discovery found to a file, every start.
 *
 * The `describe_discovery` tool renders the same thing on demand, but a tool
 * cannot answer the question it is most needed for — a server that started and
 * generated the wrong tools, or none. A file is there either way, and is small
 * enough to hand to an assistant as context describing what the tools can do.
 *
 * A failure to write is reported and otherwise ignored: the report is
 * diagnostic, and losing it is no reason to refuse to serve.
 */
function writeDiscoveryReport(
  runtimes: ServerRuntime[], path: string, baseDir?: string,
  probes?: ReadonlyMap<string, ReadonlyMap<string, ProbeRun>>
): void {
  const target = resolveReportPath(path, baseDir);
  try {
    const document = describeDiscoveryDocument(runtimes.map((r) => ({
      alias: r.spec.alias,
      prefix: r.spec.prefix,
      catalog: r.spec.catalog,
      discovery: r.discovery,
      probes: probes?.get(r.spec.alias),
    })));
    writeFileSync(target, document, 'utf8');
    // The ABSOLUTE path, always. A relative one cannot be checked by the reader:
    // a report written elsewhere and a stale file beside the config print the
    // same line, which is how a stale report gets read as fresh output.
    console.error(
      `[report] wrote ${target} (${lineCount(document)} lines, ` +
      `${runtimes.length} server${runtimes.length === 1 ? '' : 's'})`
    );
  } catch (err) {
    console.error(`[report] could not write ${target}:`, err instanceof Error ? err.message : err);
  }
}

/**
 * Probe every query capability of every discovered service provider, keyed
 * `alias -> queryBase -> run`.
 *
 * Every capability, not one per provider: whether a server's query support is
 * uniform across its capabilities is itself a finding, and assuming it would put
 * a verdict in the report for a queryBase nobody measured. A deployment where the
 * cost matters should not pass `--probe-oslc` at all.
 *
 * A probe that throws costs that one capability, not the startup: the server's
 * job is to serve tools, and a measurement failure is not a reason to refuse.
 */
async function probeEveryQueryCapability(
  runtimes: ServerRuntime[],
  requestTimeoutMs?: number
): Promise<Map<string, Map<string, ProbeRun>>> {
  const all = new Map<string, Map<string, ProbeRun>>();
  const total = runtimes.reduce((n, r) => n + r.discovery.serviceProviders
    .reduce((m, sp) => m + sp.queries.length, 0), 0);
  let done = 0;
  console.error(`[probe] --probe-oslc: measuring ${total} query capabilit${total === 1 ? 'y' : 'ies'}`);

  for (const runtime of runtimes) {
    const byQueryBase = new Map<string, ProbeRun>();
    all.set(runtime.spec.alias, byQueryBase);
    for (const sp of runtime.discovery.serviceProviders) {
      for (const query of sp.queries) {
        done++;
        console.error(
          `[probe] ${done}/${total} ${runtime.spec.alias}: ${query.title || query.queryBase}`
        );
        try {
          byQueryBase.set(query.queryBase, await runProbe({
            http: (runtime.spec.client as any).client,
            sp,
            queryBase: query.queryBase,
            // Residue is worse than a weaker verdict here, because nobody asked
            // this run a question — it happens on the way to serving tools. Left
            // fixtures are named on stderr by the manifest either way.
            onDeleteUnsupported: 'read-only',
            manifestWrite: (line: string) => console.error(`[probe:manifest] ${line}`),
            // So the fixture is created from a factory this capability can see.
            resourceType: query.resourceType || undefined,
            csrfToken: await jazzCsrfToken(runtime.spec.client, runtime.spec.config.serverURL),
            requestTimeoutMs,
          }));
        } catch (err) {
          console.error(
            `[probe] ${runtime.spec.alias}: ${query.queryBase} could not be probed:`,
            err instanceof Error ? err.message : err
          );
        }
      }
    }
  }
  return all;
}

/** Lines as `wc -l` counts them: the trailing newline does not start a new one. */
function lineCount(document: string): number {
  const parts = document.split('\n');
  return parts[parts.length - 1] === '' ? parts.length - 1 : parts.length;
}

/**
 * Where a report actually goes. A relative path resolves against `baseDir` — the
 * configuration file's directory, or the working directory when the servers were
 * given as command-line flags. An absolute path is honoured as given.
 */
function resolveReportPath(path: string, baseDir?: string): string {
  return isAbsolute(path) ? path : resolve(baseDir ?? process.cwd(), path);
}

export interface StartOptions {
  /** Where to write the discovery report; `DEFAULT_REPORT_PATH` when absent. */
  reportPath?: string;

  /**
   * Directory a relative `reportPath` resolves against, and the only one the
   * probe tool's `reportPath` argument can write in. The configuration file's directory when
   * the servers came from one; the working directory otherwise. Without it a
   * report lands wherever the process happened to be started.
   */
  reportBaseDir?: string;

  /**
   * Probe every discovered query capability before serving, and put what each
   * one supports into the discovery report. Off by default, and nothing is
   * probed without it: a full probe creates a fixture, reads it back and deletes
   * it, then issues the query cases — side effects and load on the very server
   * this process exists to serve. Meant for a test environment.
   */
  probeOslc?: boolean;

  /** Per-request timeout for the startup probe, in ms. The client's default otherwise. */
  probeTimeoutMs?: number;
}

export async function startServer(
  servers: StartedServer[],
  options: StartOptions = {}
): Promise<void> {
  const server = new Server(
    { name: 'oslc-mcp-server', version: '2.0.0' },
    { capabilities: { tools: { listChanged: true }, resources: { listChanged: true } } }
  );

  const runtimes: ServerRuntime[] = servers.map((spec) => {
    const context = new HttpToolContext(
      spec.client, spec.config.serverURL, spec.config.catalogURL, spec.alias
    );

    const adapter = spec.config.adapter === 'rse-sysml'
      ? createRseAdapter({
          baseUrl: spec.config.serverURL.replace(/\/+$/, ''),
          // Read per call, not captured: set_configuration_context changes it.
          currentContext: () => spec.config.configurationContext,
          http: httpFromAxios((spec.client as any).client),
        })
      : null;
    if (adapter) {
      console.error(
        `[startup] ${spec.alias}: rse-sysml adapter ENABLED — reads are served from the SysML v2 ` +
        `services, which carry dcterms:description and typed links that RSE's OSLC AM surface ` +
        `does not. Remove \`adapter: rse-sysml\` to see the raw provider.`);
    }

    const runtime: ServerRuntime = {
      spec,
      context,
      adapter,
      discovery: spec.discovery,
      handlers: new Map(),
      tools: [],
      resources: [],
      rebuild(): void {
        const generatedTools = generateTools(this.context as any, this.discovery);
        this.handlers = new Map<string, (args: any) => Promise<string>>();
        for (const tool of generatedTools) {
          this.handlers.set(tool.name, tool.handler);
        }
        this.tools = [
          ...generatedTools.map((t) => ({
            name: `${spec.prefix}${t.name}`,
            description: t.description,
            inputSchema: t.inputSchema,
          })),
          ...GENERIC_TOOLS.map((t) => ({ ...t, name: `${spec.prefix}${t.name}` })),
        ];
        // Exactly one resource per server (`oslc://catalog`), so namespace
        // it by alias when several servers are configured.
        this.resources = buildMcpResources(
          this.discovery, this.context.serverName, this.context.serverBase
        ).map((r) => ({
          ...r,
          uri: spec.prefix ? r.uri.replace('oslc://', `oslc://${spec.alias}/`) : r.uri,
        }));
        console.error(
          `[rebuild] ${spec.alias}: ${generatedTools.length} per-type tools, ` +
          `${this.resources.length} resources`
        );
      },
    };

    runtime.rebuild();
    return runtime;
  });

  // Probed BEFORE the report is written, so one artifact carries both what was
  // discovered and what was measured. Discovery cannot answer the query-feature
  // question: a query capability advertises a queryBase and its resource types
  // and says nothing about which of oslc.where/select/orderBy/paging, or which
  // where constructs, the server implements.
  const probes = options.probeOslc
    ? await probeEveryQueryCapability(runtimes, options.probeTimeoutMs)
    : undefined;

  writeDiscoveryReport(
    runtimes, options.reportPath ?? DEFAULT_REPORT_PATH, options.reportBaseDir, probes
  );

  /**
   * Route a tool call to the server that owns it. Longest prefix wins, so an
   * unprefixed single-server setup still matches everything.
   */
  function routeTool(name: string): { runtime: ServerRuntime; inner: string } | null {
    const candidates = runtimes
      .filter((r) => name.startsWith(r.spec.prefix))
      .sort((a, b) => b.spec.prefix.length - a.spec.prefix.length);
    for (const runtime of candidates) {
      const inner = name.slice(runtime.spec.prefix.length);
      if (runtime.handlers.has(inner) || GENERIC_TOOL_NAMES.has(inner)) {
        return { runtime, inner };
      }
    }
    return null;
  }

  const scopes = new Map<ServerRuntime, OriginScope>(runtimes.map((r) => [r, {
    alias: r.spec.alias,
    prefix: r.spec.prefix,
    trusts: (url) => r.spec.client.isTrustedOrigin(url),
  }]));

  // Register handlers
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: runtimes.flatMap((r) => r.tools),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;

    const route = routeTool(name);
    if (!route) {
      return {
        content: [{ type: 'text' as const, text: `Unknown tool: ${name}` }],
        isError: true,
      };
    }
    const { runtime, inner } = route;
    const { context, spec } = runtime;
    const { client, config } = spec;

    try {
      let result: string;

      assertToolUrls(inner, args, scopes.get(runtime)!, [...scopes.values()]);

      const generatedHandler = runtime.handlers.get(inner);
      // The generated create_* and query_* tools are the OSLC factories and
      // query capabilities. With an adapter they are served from the SysML
      // side instead; without one this is untouched.
      if (runtime.adapter && inner.startsWith('query_')) {
        result = await runtime.adapter.queryResources();
      } else if (runtime.adapter && inner.startsWith('create_') && inner !== 'create_service_provider') {
        result = await runtime.adapter.createResource((args ?? {}) as Record<string, unknown>);
      } else if (generatedHandler) {
        result = await generatedHandler(args ?? {});
      } else {
        switch (inner) {
          case 'create_service_provider': {
            const spArgs = args as { title: string; slug: string; description?: string };
            const spURI = await context.createServiceProvider(spArgs.title, spArgs.slug, spArgs.description);
            console.error(`[create_service_provider] Created ${spURI}`);

            // Rediscover catalog so the new SP's create/query tools become
            // available to the AI without restarting the MCP server.
            let rediscoverStatus = '';
            const beforeToolCount = runtime.tools.length;
            try {
              console.error('[create_service_provider] Rediscovering catalog...');
              runtime.discovery = await discover(client, config);
              console.error(`[create_service_provider] Discovery complete: ${runtime.discovery.serviceProviders.length} SPs, ${runtime.discovery.serviceProviders.reduce((n, sp) => n + sp.factories.length, 0)} factories`);
              runtime.rebuild();
              console.error(`[create_service_provider] Rebuilt tools: ${beforeToolCount} -> ${runtime.tools.length}`);
              try {
                await server.sendToolListChanged();
                await server.sendResourceListChanged();
                console.error('[create_service_provider] Sent list_changed notifications');
              } catch (notifErr) {
                const nmsg = notifErr instanceof Error ? notifErr.message : String(notifErr);
                console.error(`[create_service_provider] Notification failed: ${nmsg}`);
              }
              rediscoverStatus = `Server-side rediscovery complete (${runtime.tools.length} tools, was ${beforeToolCount}). IMPORTANT: Claude Desktop does not honor notifications/tools/list_changed, so the new per-type create_* and query_* tools will not appear in your tool palette until you quit Claude Desktop (Cmd+Q) and relaunch. After relaunching, retry the resource creation.`;
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              console.error(`[create_service_provider] Rediscovery failed:`, err);
              rediscoverStatus = `Rediscovery failed (${msg}); restart the MCP server to pick up the new ServiceProvider.`;
            }

            result = JSON.stringify({
              uri: spURI,
              title: spArgs.title,
              slug: spArgs.slug,
              toolCount: runtime.tools.length,
              message: `ServiceProvider "${spArgs.title}" created at ${spURI}. ${rediscoverStatus}`,
            });
            break;
          }
          case 'get_resource':
            // The adapter answers when the entry enabled one; otherwise this is
            // byte for byte what it has always been.
            result = runtime.adapter
              ? await runtime.adapter.getResource((args as { uri: string }).uri)
              : await handleGetResource(context as any, args as { uri: string });
            break;
          case 'update_resource': {
            const a = args as { uri: string; properties: Record<string, unknown> };
            result = runtime.adapter
              ? await runtime.adapter.updateResource(a.uri, a.properties)
              : await handleUpdateResource(context as any, runtime.discovery, a);
            break;
          }
          case 'delete_resource':
            result = await handleDeleteResource(context as any, args as { uri: string });
            break;
          case 'describe_discovery':
            result = describeDiscovery({
              alias: runtime.spec.alias,
              prefix: runtime.spec.prefix,
              catalog: runtime.spec.catalog,
              discovery: runtime.discovery,
            });
            break;
          case 'probe_oslc': {
            const probeArgs = (args ?? {}) as {
              serviceProviderURI?: string; queryBase?: string;
              onDeleteUnsupported?: 'stop' | 'proceed' | 'read-only'; reportPath?: string;
              timeoutMs?: number;
            };
            const target = probeArgs.serviceProviderURI
              ? runtime.discovery.serviceProviders.find((p) => p.uri === probeArgs.serviceProviderURI)
              : runtime.discovery.serviceProviders[0];
            if (!target) {
              result = probeArgs.serviceProviderURI
                ? `No discovered service provider matches ${probeArgs.serviceProviderURI}. Call read_catalog to see what was found.`
                : 'No service provider was discovered, so there is nothing to probe.';
              break;
            }
            const probeBase = probeArgs.queryBase ?? target.queries[0]?.queryBase;
            if (!probeBase) {
              result = `${target.title} advertises no query capability, so there is no query to measure.`;
              break;
            }
            // Neither outcome of an unsupported delete is decided by default
            // (§5.7): stopping leaves the caller to choose between residue and
            // weaker verification, and that is their call rather than this tool's.
            const probeRun = await runProbe({
              http: (client as any).client,
              sp: target,
              queryBase: probeBase,
              onDeleteUnsupported: probeArgs.onDeleteUnsupported ?? 'stop',
              manifestWrite: (line: string) => console.error(`[probe:manifest] ${line}`),
              csrfToken: await jazzCsrfToken(client, config.serverURL),
              requestTimeoutMs: probeArgs.timeoutMs,
            });
            // The file carries the transcripts; the tool result carries the
            // findings. A run over a provider with hundreds of members produces
            // megabytes of exchange, which is evidence on disk and noise here.
            let reportNote = '';
            if (probeArgs.reportPath) {
              // Said in the result, not only on stderr: the caller chose the path and
              // cannot see this process's log.
              try {
                const written = writeProbeReport(
                  probeArgs.reportPath, formatProbeReport(probeRun), options.reportBaseDir ?? process.cwd());
                reportNote = `\n\nFull report: ${written}`;
                console.error(`[probe] wrote ${written}`);
              } catch (err) {
                reportNote = `\n\nThe full report was not written: ${describeError(err)}`;
                console.error(`[probe] could not write ${probeArgs.reportPath}: ${describeError(err)}`);
              }
            }
            result = formatProbeReport(probeRun, { transcripts: false }) + reportNote;
            break;
          }
          case 'check_turtle_support': {
            const turtleArgs = (args ?? {}) as { uri?: string };
            const target = turtleArgs.uri || config.catalogURL;
            const axiosClient = (client as any).client as HttpGetter;
            result = formatTurtleCheck(await checkTurtleSupport(axiosClient, target));
            break;
          }
          case 'list_resource_types':
            result = handleListResourceTypes(context as any, runtime.discovery);
            break;
          case 'query_resources':
            result = await handleQueryResources(context as any, args as { queryBase: string; where?: string; select?: string; orderBy?: string });
            break;
          case 'read_catalog': {
            const catalogHeader = `**Server:** ${context.serverName}\n**Base URL:** ${context.serverBase}\n\n`;
            result = catalogHeader + runtime.discovery.catalogContent;
            break;
          }
          case 'read_service_provider': {
            const spArgs = args as { serviceProviderURL: string };
            if (!spArgs?.serviceProviderURL) {
              throw new Error("read_service_provider requires 'serviceProviderURL'");
            }
            console.error(`[read_service_provider] Fetching ${spArgs.serviceProviderURL}`);
            const sp = await discoverServiceProvider(client, spArgs.serviceProviderURL);
            if (!sp) {
              throw new Error(`Could not fetch or parse ServiceProvider at ${spArgs.serviceProviderURL}`);
            }
            // Reuse the shared formatter for a single SP so the output
            // matches the format of read_catalog.
            const header = `**Server:** ${context.serverName}\n**Base URL:** ${context.serverBase}\n\n`;
            result = header + formatCatalogContent([sp]);
            break;
          }
          case 'list_configurations': {
            const lcArgs = args as { server?: string } | undefined;
            const pool = lcArgs?.server
              ? runtimes.filter((r) => r.spec.alias === lcArgs.server)
              : runtimes;
            if (pool.length === 0) {
              throw new Error(`No configured server aliased '${lcArgs?.server}'. Configured: ` +
                              runtimes.map((r) => r.spec.alias).join(', '));
            }

            const CONFIG_NS = ['open-services.net/ns/config', 'jazz.net/ns/globalconfig'];
            const isConfigish = (s2: string | undefined) =>
              !!s2 && CONFIG_NS.some((ns) => s2.includes(ns));

            const found: string[] = [];
            const rejected: string[] = [];

            for (const r of pool) {
              // A configuration server is an OSLC server like any other: its
              // service providers are project areas (GCM) or configuration
              // areas (CDCM), and their query capabilities are how
              // configurations are listed. Prefer those over any catalog walk.
              const sps = (r.discovery?.serviceProviders ?? []).filter((sp: any) =>
                (sp.queries ?? []).some((q: any) => isConfigish(q.resourceType)) ||
                (sp.domains ?? []).some((d: any) => isConfigish(String(d))));

              const queries = sps.flatMap((sp: any) =>
                (sp.queries ?? [])
                  .filter((q: any) => isConfigish(q.resourceType) || (sp.domains ?? []).some((d: any) => isConfigish(String(d))))
                  .map((q: any) => ({ sp, q })));

              if (queries.length === 0) {
                // Nothing discovered. Fall back to the rootservices catalog,
                // which is all that is available when no service providers
                // were scoped in the configuration file.
                let cat;
                try {
                  cat = await resolveConfigurationCatalogUrl(r.spec.client, r.spec.config.serverURL);
                } catch (e) {
                  rejected.push(`- **${r.spec.alias}**: rootservices unreadable — ${e instanceof Error ? e.message : String(e)}`);
                  continue;
                }
                if (!cat) { rejected.push(`- **${r.spec.alias}**: no configuration service providers discovered and no configuration catalog advertised`); continue; }
                rejected.push(
                  `- **${r.spec.alias}**: advertises a configuration catalog (\`${cat.url}\`) but no ` +
                  `service providers were discovered for it. Scope one in the configuration file — ` +
                  `a configuration server needs \`serviceProviders\` for the same scalability reason ` +
                  `as any other, and discovery of its query capabilities is what lists configurations.`);
                continue;
              }

              for (const { sp, q } of queries) {
                let body: string;
                try {
                  const resp = await r.spec.client.client.get(q.queryBase, {
                    headers: { Accept: 'application/rdf+xml', 'OSLC-Core-Version': '2.0' },
                    validateStatus: () => true,
                  });
                  if (resp.status < 200 || resp.status >= 300) {
                    const hint = resp.status === 401
                      ? '  \n  ⚠ 401. A configuration server may require OAuth2 or a bearer token ' +
                        'rather than username and password, which is not yet supported — see the ' +
                        'credentials note in the configuration file.'
                      : '';
                    rejected.push(`- **${r.spec.alias}** ${sp.title}: query \`${q.queryBase}\` returned HTTP ${resp.status}${hint}`);
                    continue;
                  }
                  body = String(resp.data);
                } catch (e) {
                  rejected.push(`- **${r.spec.alias}** ${sp.title}: query failed — ${e instanceof Error ? e.message : String(e)}`);
                  continue;
                }

                const entries: string[] = [];
                const re = /<[^>]*rdf:about="([^"]+)"[^>]*>([\s\S]{0,600}?)<\/[a-zA-Z_:]+>/g;
                let m: RegExpExecArray | null;
                while ((m = re.exec(body)) !== null) {
                  const title = /<dcterms:title[^>]*>([^<]*)</.exec(m[2])?.[1];
                  if (title) entries.push(`  - **${title}** — \`${m[1]}\``);
                  if (entries.length >= 100) break;
                }
                const global = isConfigish(q.resourceType) && String(q.resourceType).includes('globalconfig');
                found.push(
                  `### ${r.spec.alias} — ${sp.title}${global ? ' (global)' : ''}\n` +
                  `Query: \`${q.queryBase}\`  \n_resourceType ${q.resourceType || '(none declared)'}_\n\n` +
                  (entries.length
                    ? entries.join('\n')
                    : `_No titled entries parsed from ${body.length} bytes — fetch the query base with get_resource to look._`)
                );
              }
            }

            const parts: string[] = ['## Configurations'];
            if (found.length) {
              parts.push(found.join('\n\n'));
              parts.push('Apply one with `set_configuration_context`. Use **allServers:true** for a ' +
                         'global configuration: an application group has a single configuration ' +
                         'management server, and every application must resolve against the same ' +
                         'global configuration for links between versioned resources to resolve. ' +
                         'A local configuration is right only when driving one server on its own.');
            } else {
              parts.push('**No configurations could be listed.**');
            }
            if (rejected.length) parts.push(`### Servers that offered nothing\n${rejected.join('\n')}`);
            result = parts.join('\n\n');
            break;
          }

          case 'get_configuration_context': {
            const lines = runtimes.map((r) => {
              const set = r.spec.config.configurationContext;
              const onWire = r.spec.client.client.defaults.headers.common['Configuration-Context'];
              const agree = (set ?? undefined) === (onWire ?? undefined);
              return `- **${r.spec.alias}** (${r.spec.config.serverURL})\n` +
                     `  - context: ${set ? `\`${set}\`` : '_none set_'}\n` +
                     `  - sent on the wire: ${onWire ? `\`${onWire}\`` : '_no header_'}` +
                     (agree ? '' : '  ⚠ **disagrees with the configured value**');
            });
            const anySet = runtimes.some((r) => r.spec.config.configurationContext);
            result = `## Configuration-Context\n\n${lines.join('\n')}\n\n` + (anySet
              ? 'Requests resolve against this configuration. Change it with `set_configuration_context`.'
              : '**No context is set.** Against a configuration-enabled project area the server ' +
                'resolves each request against a configuration of its choosing, so results may be ' +
                'correct-looking and about the wrong stream. Set one with `set_configuration_context`.');
            break;
          }

          case 'set_configuration_context': {
            const ccArgs = args as { uri?: string; allServers?: boolean };
            if (typeof ccArgs?.uri !== 'string') {
              throw new Error("set_configuration_context requires 'uri' (empty string to clear)");
            }
            const uri = ccArgs.uri.trim() === '' ? null : ccArgs.uri.trim();
            const targets = ccArgs.allServers ? runtimes.map((r) => r.spec) : [spec];

            let check = '';
            if (uri) {
              // Asked by whichever configured server it belongs to; no other host is contacted.
              const owner = [runtime, ...runtimes].find((r) => r.spec.client.isTrustedOrigin(uri));
              const { ok, detail } = owner
                ? await configurationReachable(owner.spec.client, uri)
                : { ok: false, detail: 'not checked: it is on a host no server is configured for' };
              check = ok
                ? `\nReachable (${detail}).`
                : `\n⚠ **Not reachable (${detail}).** Applied anyway — set it before the ` +
                  `configuration exists if you mean to. If this is a typo, every subsequent ` +
                  `request resolves against a configuration that is not there.`;
            }
            for (const t of targets) applyConfigurationContext(t, uri);
            const names = targets.map((t) => t.alias).join(', ');
            console.error(`[set_configuration_context] ${uri ?? '(cleared)'} on ${names}`);
            result = uri
              ? `Configuration-Context set to \`${uri}\` on: **${names}**.${check}\n\n` +
                `Every subsequent request from ${targets.length > 1 ? 'these servers' : 'this server'} ` +
                `carries it. This lasts for the life of the process — put it in the configuration ` +
                `file to make it the default.`
              : `Configuration-Context cleared on: **${names}**. Requests no longer send the header.`;
            break;
          }

          default:
            return {
              content: [{ type: 'text' as const, text: `Unknown tool: ${name}` }],
              isError: true,
            };
        }
      }

      return { content: [{ type: 'text' as const, text: result }] };
    } catch (err: any) {
      const message = err?.response?.data
        ? `HTTP ${err.response.status}: ${JSON.stringify(err.response.data)}`
        : describeError(err);
      return {
        content: [{ type: 'text' as const, text: `Error: ${message}` }],
        isError: true,
      };
    }
  });

  server.setRequestHandler(ListResourcesRequestSchema, async () => ({
    resources: runtimes.flatMap((rt) => rt.resources).map((r) => ({
      uri: r.uri,
      name: r.name,
      description: r.description,
      mimeType: r.mimeType,
    })),
  }));

  server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    const resource = runtimes
      .flatMap((rt) => rt.resources)
      .find((r) => r.uri === request.params.uri);
    if (!resource) {
      throw new Error(`Unknown resource: ${request.params.uri}`);
    }
    return {
      contents: [
        {
          uri: resource.uri,
          mimeType: resource.mimeType,
          text: resource.content,
        },
      ],
    };
  });

  // Connect stdio transport
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error('[server] OSLC MCP server running on stdio');
}
