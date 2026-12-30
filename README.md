# oslc-mcp-server

A [Model Context Protocol](https://modelcontextprotocol.io/) (MCP) server that connects to any OSLC 3.0 server, discovers its capabilities, and exposes them as MCP tools and resources for LLM-driven CRUD operations.

This module is the **AAKI bridge for third-party OSLC servers** — exposing them as AI-addressable knowledge stores when they don't embed MCP themselves. See the [AAKI framework](../docs/AAKI.md) for the architectural context.

## The Problem

AI assistants can't interact with OSLC servers directly. This module bridges that gap by dynamically discovering an OSLC server's service providers, creation factories, query capabilities, and resource shapes at startup, then exposing them as typed MCP tools that any MCP-compatible AI assistant can call.

## Prerequisites

- [Node.js](http://nodejs.org) v22 or later
- An OSLC 3.0 server running (e.g., oslc-server or mrm-server from this workspace)

## Build

```bash
cd oslc-mcp-server
npm install
npm run build
```

## Configuration

Two ways: a **configuration file** (needed for more than one server, for scoping to specific project areas, and for an OSLC configuration context), or **CLI arguments** for a single unscoped server.

### CLI arguments

CLI overrides environment variables.

| CLI Argument | Environment Variable | Description |
|-------------|---------------------|-------------|
| `--config <path>` | `OSLC_CONFIG_FILE` | Configuration file (see below). Supersedes the flags below |
| `--server <url>` | `OSLC_SERVER_URL` | **Required unless `--config` is given.** Base URL of the OSLC server |
| `--catalog <url>` | `OSLC_CATALOG_URL` | Catalog URL. Discovered when omitted (see *Catalog resolution*) |
| `--trusted-origin <url>` | `OSLC_TRUSTED_ORIGINS` (comma-separated) | Another host that may receive the credentials. Repeatable. See [Trusted hosts](#trusted-hosts) |
| `--username <user>` | `OSLC_USERNAME` | Username for authenticated servers |
| `--password <pass>` | `OSLC_PASSWORD` | Password for authenticated servers |
| `--configuration-context <uri>` | `OSLC_CONFIGURATION_CONTEXT` | OSLC `Configuration-Context` URI |
| `--probe-oslc` | — | Probe every query capability at startup and report what each supports. **Off by default; nothing is probed without it.** Writes a fixture — see *What `--probe-oslc` measures* |
| `--probe-timeout <ms>` | — | Per-request timeout for `--probe-oslc`. Defaults to the client's 30000. Raise it for large query bases whose unpaged queries are slow. `probe_oslc` takes the same as `timeoutMs` |

### Configuration file

Copy [`oslc-mcp-server.example.yaml`](oslc-mcp-server.example.yaml) to `oslc-mcp-server.yaml` and edit. **The real file is git-ignored** — it names a specific deployment and may carry credentials; only the example is committed.

```yaml
reportPath: ./oslc-discovery.md                  # optional — top level, not per server

servers:
  - alias: dng                                   # required, unique
    baseUrl: https://elm.example.com/rm          # required
    catalogUrl: https://…/oslc_rm/catalog        # optional — discovered when omitted
    configurationContext: https://…/gc/configuration/17   # optional
    credentials:                                 # optional
      usernameEnv: ELM_USER
      passwordEnv: ELM_PASSWORD
    oauth:                                       # optional
      issuer: https://…/oidc/endpoint/jazzop     # required within the block
      grant: password                            # default when credentials is set
      clientIdEnv: CDCM_CLIENT_ID
      clientSecretEnv: CDCM_CLIENT_SECRET
      scope: service-user-roles                  # no default — see below
    serviceProviders:                            # optional — omit to walk the catalog
      - uri: https://…/oslc_rm/_ID/services.xml  # required within the list
        alias: requirements                      # optional
        configurationContext: https://…/gc/configuration/17   # optional
```

| Field | Required | Default |
|---|---|---|
| `reportPath` | no | `./oslc-discovery.md`. **Top level**, not per server — see [the discovery report](#the-discovery-report) |
| `alias` | yes | — must be unique across servers |
| `baseUrl` | yes | — |
| `catalogUrl` | no | discovered from `rootservices` |
| `trustedOrigins` | no | none beyond the hosts already named for this server — see [Trusted hosts](#trusted-hosts) |
| `configurationContext` | no | none. Fallback for the server's service providers |
| `credentials` | no | unauthenticated |
| `oauth` | no | none. For servers that accept no username and password |
| `oauth.issuer` | yes, within the block | — token endpoint is `${issuer}/token` |
| `oauth.clientId` / `clientIdEnv` | yes, within the block | — |
| `oauth.clientSecret` / `clientSecretEnv` | yes, within the block | — |
| `oauth.grant` | no | `password` when `credentials` is set, else `client_credentials` |
| `oauth.redirectUri` | yes for `authorization_code` | — must be loopback and registered on the client |
| `oauth.scope` | no | **none — not defaulted.** See below |
| `serviceProviders` | no | absent means walk the whole catalog |
| `serviceProviders[].uri` | yes, within the list | — |
| `serviceProviders[].alias` | no | — |
| `serviceProviders[].configurationContext` | no | the server's value |

**Credentials.** Prefer `usernameEnv` / `passwordEnv`, which name environment variables:

```yaml
    credentials:
      usernameEnv: ELM_USER
      passwordEnv: ELM_PASSWORD
```

Literal `username` / `password` also work, and emit one warning at load naming the server. The file is git-ignored, but it still travels in pastes, backups and screen shares — so environment references remain the better default. When both forms are present the environment references win, so an operator can override without editing the file. A half-specified `credentials` block (say `username` with no `password`) is an error rather than a warning, since that is a typo rather than a choice.

**OAuth 2.0.** Some servers accept no username and password at all — CDCM, Rhapsody Systems Engineering, and ELM applications fronted by a Jazz Authorization Server. Give those an `oauth` block instead of `credentials`:

```yaml
    oauth:
      issuer: https://cdcm.example.com/oidc/endpoint/jazzop
      clientIdEnv: CDCM_CLIENT_ID
      clientSecretEnv: CDCM_CLIENT_SECRET
      scope: service-user-roles
```

This server obtains its own token, caches it with a refresh margin, and renews it behind a single-flight guard so that concurrent discovery fetches cause one token exchange rather than one per request. It does **not** share a token with any other tool, and none passes between them — each host obtains its own.

**Which grant, and therefore whose identity.** `grant` selects this, and the default follows what the server already has:

| `grant` | Token represents | Needs |
|---|---|---|
| `authorization_code` | **the user who signs in** at the browser | `redirectUri`, registered on the client |
| `password` (default when `credentials` is set) | **the user** named by `credentials` | `credentials` plus the OAuth client |
| `client_credentials` (default without `credentials`) | the OAuth **client** itself, no user | the OAuth client only |

Prefer `password` where there is a user to represent. A deployment's access rules are written about people — CDCM's `requireReadAccessInConfigurationArea` tests whichever identity the token carries — so a service-principal token sees what *it* can see, not what you can see, and every change is attributed to the client in the audit log. The server states which grant and which identity it is using at startup, so this never has to be discovered from an audit log afterwards.

**`authorization_code` — the interactive flow.** Use it where the issuer will not accept a password directly. IBM Jazz Authorization Server is one such: it reads `grant_type=password` as WebSphere Liberty's **app-password** exchange rather than as RFC 6749 resource-owner credentials, so a correct registry password is answered with `CWOAU0074E … could not verify the application password`.

```yaml
    oauth:
      issuer: https://elm.example.com/oidc/endpoint/jazzop
      clientId: resource-navigator
      clientSecretEnv: ELM_SECRET
      grant: authorization_code
      redirectUri: http://127.0.0.1:8765/callback   # must match one registered on the client
      scope: general
```

The first start opens your browser, serves the redirect on that loopback port once, and redeems the code with PKCE (S256). The **refresh token is then stored 0600** in `.oslc-mcp-tokens.json` beside the configuration, so every later start is silent — that is what makes the flow practical for a server an MCP client launches rather than a person at a prompt. If no browser can be opened the authorize URL is printed instead; nothing is fatal about a headless host except that somebody must visit the URL.

`redirectUri` must be **loopback** (`127.0.0.1`, `::1` or `localhost`) — RFC 8252 §7.3. A server launched by an MCP client is not registered as a protocol handler, so a custom scheme could never reach it, and a remote redirect URI would send the code somewhere this process cannot read.

A refused refresh signs in again and clears the dead token. A *network* failure does neither: opening a browser because a proxy blipped would be hostile to a server running unattended.

Because the cache is keyed by identity rather than by server, **one sign-in covers the whole estate** — five entries behind one issuer share one token and one browser visit.

> OAuth 2.1 drops the password grant because a third-party client should never handle a user's password. That reasoning does not bite here: this process already holds the password and already submits it to the same organisation's token endpoint over oslc-client's JAS bearer path, so the grant adds no exposure that was not already present. For a host with a browser and a user at the keyboard — Resource Navigator, say — authorization code with PKCE remains the right choice.

**One token for the whole estate.** The cache is keyed by the identity a token represents — issuer, client, grant, user and scope — not by server. A deployment that is one ELM application group behind one issuer is five server entries but **one** identity, so it performs one exchange rather than five, and a rejection on any server refreshes the credential all of them use. Entries that differ in user or scope correctly get separate tokens, since a token minted for one carries the wrong access for the other. The key holds no secret: the client secret and the user's password authenticate a request for a token, they do not distinguish one.

**`scope` has no default, deliberately.** A service account's scope is not a user's, and it is specific to the deployment: CDCM service integrations use `service-user-roles`, while ELM applications behind a JSA require `general` of a user token. Guessing would produce a token that authenticates and then fails authorization — harder to diagnose than no scope at all.

`clientIdEnv` / `clientSecretEnv` are preferred over the literal `clientId` / `clientSecret` for the same reason as `usernameEnv` / `passwordEnv`, with the same precedence: an environment reference wins over a literal. A named-but-unset variable is an error rather than a silent fall back to the literal — naming the variable says where the value comes from, and quietly reading a different source is how a stale credential survives a rotation. Errors name the server and the variable, never a value.

This needs `oslc-client >= 5.0.0`, which sends credentials only to trusted hosts.

**Scoping discovery.** `serviceProviders` restricts startup to the listed providers and **the catalog is never fetched**. This matters because on an ELM application **one service provider is one project area**, and a production server may have thousands — an unscoped startup would crawl every one. Omit the list and the catalog is walked as before.

#### Trusted hosts

The assistant picks URLs out of text that other people wrote, so a link in a requirement must not decide where your password goes. Each server's credentials are sent only to the hosts of its `baseUrl`, `catalogUrl`, OAuth `issuer` and `serviceProviders`, plus any listed in `trustedOrigins`:

```yaml
    trustedOrigins:
      - https://jts.example.com
      - https://*.jazz.example.com     # subdomains, not jazz.example.com itself
```

Scheme, host and port must match; paths are ignored. Add a host only if it belongs to your deployment, typically JTS, a Jazz Authorization Server or an identity provider with a host of its own. Startup prints the resulting list.

For any other host:

- a tool call that names a URL on it is refused before anything is requested, and if another configured server owns that host, the error names the tool to use instead;
- a redirect to it is not followed, and nothing is written to it;
- a link that discovery follows, such as a resource shape on a public host, is still read, but without credentials.

**Catalog resolution**: an explicit `catalogUrl` wins; otherwise `${baseUrl}/rootservices` is read and the domain's service-providers predicate used. Both namespace generations are recognised — the ELM `oslc_rm:`/`oslc_qm:`/`oslc_cm:`/`oslc_am:` forms under `open-services.net/xmlns/<domain>/1.0/`, and the OSLC 3.0 forms under `open-services.net/ns/<domain>#` — with OSLC Core's generic `oslc:serviceProviderCatalog` as a last resort. An application may advertise several catalogs, so selection is by domain predicate rather than by taking the first found. `oslc_config:cmServiceProviders` is never matched: it is a catalog of configurations, not of service providers.

If neither route yields a catalog, startup fails with an error naming `catalogUrl`. It does **not** guess a URL. A client may not assume the shape of a catalog URL — that is what `rootservices` is for, and why `rootservices` itself is unauthenticated: discovery boots from it, and it carries the URLs a client needs in order to authenticate.

**Configuration context.** Required against configuration-enabled ELM project areas, where a request without one cannot say which stream or baseline it applies to. A service provider's value overrides its server's.

**Tool naming.** With one server, tool names are unprefixed (`create_requirement`) exactly as before. With several, each is prefixed by its server alias (`dng_create_requirement`, `etm_create_testcase`), and the `oslc://catalog` MCP resource becomes `oslc://<alias>/catalog`.

## Running

Start your OSLC server first, then either:

```bash
# Configuration file — several servers, scoped to specific project areas
node dist/index.js --config ./oslc-mcp-server.yaml

# Or a single unscoped server
node dist/index.js --server http://localhost:3002 --catalog http://localhost:3002/oslc
```

The server communicates via stdio using the MCP protocol. To use it with Claude Code, add it to your MCP server configuration:

```json
{
  "mcpServers": {
    "oslc": {
      "command": "node",
      "args": ["path/to/oslc-mcp-server/dist/index.js", "--server", "http://localhost:3002", "--catalog", "http://localhost:3002/oslc"]
    }
  }
}
```

## What It Does

At startup, the server:

1. Connects to the OSLC server's service provider catalog
2. Walks all service providers, collecting creation factories, query capabilities, and resource shapes
3. Generates per-type MCP tools from each creation factory and query capability (e.g., `create_programs`, `query_services`)
4. Registers generic CRUD tools (`get_resource`, `update_resource`, `delete_resource`, `list_resource_types`, `query_resources`)
5. Exposes catalog, vocabulary, and resource shapes as MCP resources for LLM context

### MCP Tools

**Per-type tools** (dynamically generated from discovery):
- `create_<type>` -- Creates a resource of that type. Input schema is derived from the OSLC resource shape, with proper types, descriptions, required fields, and allowed values.
- `query_<type>` -- Queries resources of that type using `oslc.where`, `oslc.select`, and `oslc.orderBy` parameters.

**Generic tools** (always available):
- `get_resource` -- Fetch any OSLC resource by URI
- `update_resource` -- Update properties on an existing resource (uses ETag for concurrency)
- `delete_resource` -- Delete a resource by URI
- `list_resource_types` -- List all discovered resource types with their factories and properties
- `query_resources` -- Query any resource type using a query capability URL
- `describe_discovery` -- Report what discovery found and which URL each generated tool will actually hit: the catalog URL and how it was resolved, every service provider, every creation factory and query capability, and every resource shape that failed to fetch. Makes no requests.
- `check_turtle_support` -- Ask the server for Turtle and report what came back, with the HTTP exchange as evidence. Defaults to the catalog URL.

### MCP Resources

- `oslc://catalog` -- Service provider catalog summary (providers, factories, query capabilities)
- `oslc://vocabulary` -- Resource types and their relationships
- `oslc://shapes` -- Property definitions for each resource type (names, types, cardinalities)

### Before probing a Jazz/ELM server

`probe_oslc` writes, so the account it runs as needs to be able to write. Two things are worth
settling first, because neither is visible to discovery — every creation factory advertises, every
shape fetches, every `create_*` tool generates, and the POST still fails:

- **A licence for each application you will probe.** Read access and write access are licensed
  separately. Without one, a create answers `403` / `CRJAZ1848E` naming the licences that would
  satisfy it.
- **Delete permission**, if you want the probe to clean up after itself. Without it, delete answers
  `403` / `CRJAZ6053E` and the fixture is left behind and reported as needing manual cleanup.

The probe classifies both and reports them under **Refusals — administrative, not capability**,
separately from the query cases, because neither is a finding about the server's OSLC support. It
sends `X-Jazz-CSRF-Prevent` on mutations where it can obtain a `JSESSIONID`; Jazz requires that
header on some operations and not others.

### Diagnosing a server

OSLC leaves a great deal to the implementor, and provides no way for a client to discover which
choices a server made. These two tools measure what asking cannot establish.

`describe_discovery` answers "why is this tool missing, or why does it reach the wrong place?".
Discovery turns advertisements into tools through several transformations, and a resource shape that
fails to fetch silently removes a `create_<type>` tool -- so the list of failed shapes is usually
where a missing tool is explained.

`check_turtle_support` answers "will this server give me Turtle?". OSLC 3.0 promotes Turtle as the
preferred representation; many ELM applications do not produce it, which is why this server asks for
`application/rdf+xml` first.

Note what this second tool can and cannot tell you. A server is permitted to disregard the `Accept`
header and return whatever representation it chooses, so the result records only what the server did
on that request -- never what it is able to produce. An `application/rdf+xml` response to a Turtle
request is conformant behaviour, not a fault.

### Measuring what a server actually implements — `probe_oslc`

`probe_oslc` answers "what does this server's OSLC Query actually do?". A capability is advertised
without saying which of it works: an `oslc:QueryCapability` publishes a `queryBase` and nothing about
which `oslc.where` operators exist, whether `oslc.select` nests, whether `oslc.orderBy` is honoured,
or how paging behaves. The probe creates a small fixture, queries it, updates it and removes it, and
records what the server did — with every HTTP exchange kept as evidence.

Read the verdicts carefully. **`ignored` is the one that matters**: a `200` means the parameter
parsed, not that it did anything, and a server that accepts `oslc.where` and returns the unfiltered
set is the failure a status code cannot show you. `inconclusive` is not a failure either — it is the
run saying what it could not settle, with what a correct result would have looked like so you can
check it against the server's own UI.

**What it writes.** Only resources it creates and marks `PROBE-`, only in the service provider you
name, and it deletes them again — anything it cannot delete is reported with its URI rather than left
silently behind. It never modifies pre-existing content. If the server does not support DELETE it
stops and asks, because leaving a permanently populated project area and accepting weaker
verification are both defensible and neither should be chosen for you (`onDeleteUnsupported`).

**A read-only run measures materially less.** Where a service provider advertises no creation
factory, or refuses a create, the probe samples ground truth from existing content instead. Filters
are still measured by identity, but three things cannot be: properties dropped on create, whether an
update is visible to query, and whether a created resource is visible to query at all. The report
names them as not measured rather than omitting them.

**Triage is yours.** The probe records mechanical facts and leaves six empty categories for a person
to sort them into. Whether a missing capability is a conformant choice or something to raise is a
judgement about the specification — and conflating the two wastes a vendor's time while costing the
reports that *are* worth raising their credibility. A server that does not implement `oslc.orderBy`
has done nothing wrong.

`reportPath` must be a `.md` file inside the configuration file's folder (the working directory without one). An existing file is replaced only if it is an earlier probe report.

### What `--probe-oslc` measures

`--probe-oslc` runs the same probe at startup, against **every** query capability of every discovered
service provider, and writes what each one supports into the discovery report. Without the flag
nothing is probed at all: startup discovers, generates tools and serves them.

```bash
node dist/index.js --config ./oslc-mcp-server.yaml --probe-oslc
```

It is for a test environment. Each capability probed means a fixture created, read back and deleted,
plus roughly thirty queries — 25 capabilities across three ELM servers is a few hundred requests and
25 create/delete cycles.

#### The cases, and what each verdict means

`Q` below is the capability's `queryBase`. Requests go by POST-form where case 2 showed POST works,
otherwise as `GET Q?…`. `R-7` stands for a `dcterms:identifier` value the run established identifies
exactly one resource — the *known* resource; the *baseline* is every member the unparameterised query
returned. No request declares `oslc.prefix`: the run is measuring which prefixes a server
**predefines**, which is what a client can rely on without declaring anything.

| Case | Request | `supported` means | Other verdicts |
|---|---|---|---|
| `bare-query` | `GET Q` | members came back with no parameters | `unsupported`: 4xx, or zero members. The specification does not say what a bare query returns, so this is not a defect |
| `post-versus-get` | `POST Q` (form) and `GET Q`, both carrying `oslc.pageSize=1` | both accepted | `unsupported`: only GET works, so queries are capped by URL length — which bites on a long `oslc.where`/`oslc.select`. **The request must carry a real query**: an empty form body is not an OSLC query, and a server answering 415 to one says nothing about POST-query support |
| `where-identity` | `oslc.where=dcterms:identifier="R-7"` | exactly the known resource came back, **by identity** | `ignored`: the whole baseline came back, so the filter did nothing. `unsupported`: 4xx, zero, or the wrong resources |
| `where:equality` | `dcterms:identifier="R-7"` | as above | as above |
| `where:inequality` | `dcterms:identifier!="R-7"` | *see the limitation below* | |
| `where:comparison` | `dcterms:identifier>"R-7"` | *see the limitation below* | |
| `where:set-membership` | `dcterms:identifier in ["R-7"]` | exactly the known resource | `unsupported`: 4xx, or a different set |
| `where:conjunction` | `dcterms:identifier="R-7" and dcterms:identifier="R-7"` | exactly the known resource | as above |
| `where:scoped-terms` | `dcterms:creator{foaf:name="R-7"}` | *see the limitation below* | |
| `where:disjunction` | `dcterms:identifier="R-7" or dcterms:identifier="R-7"` | exactly the known resource | `unsupported` is **conformant**: `or` is not in the OSLC query syntax. The reason text says so |
| `where:wildcard` | `dcterms:identifier="R-7*"` | exactly the known resource | `unsupported` is **conformant**: wildcards are not in the syntax either |
| `negation-pair` | `…="R-7"` then `…!="R-7"`, two requests | the two results partition the baseline: together exactly it, neither alone | `ignored`: both returned the whole baseline. `unsupported`: they overlap — which proves the filter was not applied *even though both answered 200* |
| `select` | `oslc.select=dcterms:title`, then `dcterms:creator{foaf:name}` | the flat projection narrowed what came back; the reason says whether the nested property actually appeared | `ignored`: accepted and the properties did not narrow. `unsupported`: the flat form 4xx'd |
| `order-by` | `oslc.orderBy=+dcterms:title`, then `-dcterms:title` | the leading member differs between the two | `ignored`: both orders lead with the same member, so ordering was not applied — **your EWM case**. `unsupported`: either direction 4xx'd |
| `paging` | `oslc.pageSize=2` | a page of exactly 2 **and** an `oslc:nextPage` | `ignored` twice over: the whole baseline came back, *or* a page of the server's own size with `nextPage` (administrator-configured paging, which OSLC permits — paging works, you just cannot size it). `unsupported` only when the collection is truncated with **no** `nextPage`, so the rest is unreachable |
| `search-terms` | `oslc.searchTerms="<word unique to one resource>"` — quoted, as the grammar's `string_esc` requires; a bare word is malformed | that resource is **among** the results, which are not the whole baseline — by containment, since the word is unique only within the sample | `unsupported`: 4xx — **your EWM case**, full-text search is not implemented. Optional in OSLC |
| `prefix-discovery:oslc.where` | `oslc.where=dcterms:identifier="R-7"` with **no `oslc.prefix` declaration** | the server predefines `dcterms`: the undeclared prefix was accepted *and took effect* | `unsupported`: 4xx, so `dcterms` is not predefined for filtering. `inconclusive` when the clause was accepted but **ignored** — acceptance then says nothing about the prefix. A server that ignores `oslc.where` accepts every prefix, and reading that as "all prefixes predefined" is exactly backwards |
| `prefix-discovery:oslc.select` | `oslc.select=dcterms:title`, likewise undeclared | `dcterms` is predefined for projection too | `unsupported`: 4xx. Probed separately from the above because a server may resolve prefixes when filtering but not when projecting |

The five verdicts:

- **`supported`** — the effect was observed, by identity where a filter is involved. Never inferred
  from a `200`.
- **`ignored`** — accepted and did nothing. **The one that matters.** A `200` means the parameter
  parsed, not that it acted, and a server returning the unfiltered set for a valid `oslc.where` is
  the failure no status code shows.
- **`unsupported`** — refused (4xx), or answered with something other than the expected effect. For
  `disjunction` and `wildcard` this is *conformant*, and the reason text says so.
- **`inconclusive`** — could not be settled, usually because the data could not distinguish anything:
  a baseline under two members cannot tell a filter from no filter. Carries what a correct result
  would look like, so you can check it in the server's own UI.
- **`error`** — the exchange itself failed.

#### Read-only mode weakens the run

`read-only: the creation factory refused a create with 403` in the report means no fixture was
established, so ground truth was **sampled from existing content**. Filters are still judged by
identity, but three things cannot be measured at all: properties silently dropped on create, whether
an update becomes visible to query, and whether a created resource becomes visible to query. A `403`
there is an authorization outcome, not a capability one — the probe reports what the server said and
does not guess which.

`no creation factory advertised` means the service provider has none. `no creation factory makes <type>`
means it has factories, but none makes the type this capability queries. A factory that publishes no
resource shape is still used when no shaped one matches: its requirements are unknown, but a create
carrying only a title is often enough (Polarion's are all like this).

A request that fails outright — a timeout, a dropped connection — is recorded as that case's `error`,
naming the request, and the remaining cases still run.

#### Each construct is judged against its own correct answer

A construct's clause decides what a correct response is, and three of the eight do not mean "exactly
the one known resource":

| Construct | A conformant server returns | Judged by |
|---|---|---|
| `inequality` — `…!="R-7"` | the baseline **without** R-7 | exclusion: R-7 absent and others present. A *paged* complement still counts, since the baseline is only page one — demanding the exact complement reported a working `!=` as broken |
| `comparison` — `…>"R-7"` | a **range**, boundary excluded | two collation-independent invariants: a strict `>` never returns R-7 itself, and a clause that was applied does not return the whole baseline. An **empty** result is `inconclusive`, because a boundary at the greatest value and a dropped clause look identical |
| `scoped-terms` — `dcterms:creator{foaf:name="R-7"}` | **nothing** — no creator is *named* like an identifier value | a refusal is the only sound signal, so a 4xx is `unsupported` and acceptance is `inconclusive`. It is not evidence either way |

The other five (`equality`, `set-membership`, `conjunction`, `disjunction`, `wildcard`) are judged by
identity, because as templated here each names a single value that one resource carries.

Reading a `NO` on the first three before this was fixed: it was only real when the reason said
`answered <4xx>`. `negation-pair` was unaffected throughout — it checks that a filter and its
negation *partition* the baseline rather than comparing against a fixed expected set, which is why a
server could report `inequality NO` and `negation-pair yes` at the same time. That contradiction was
the symptom.

### The discovery report

Every start writes the same content `describe_discovery` returns to a file — `reportPath`, default
`./oslc-discovery.md`, one section per configured server, rewritten each run so it always describes
the live tool set.

A file rather than only a tool, because **a tool cannot answer the question it is most needed for**:
a server that started and generated the wrong tools, or none at all. Nothing is there to call.

```
[discovery] Scoped discovery complete: 1/1 providers, 13 factories, 13 shapes from 13 document(s)
[rebuild] etm: 13 per-type tools, 1 resources
[report] wrote ./oslc-discovery.md (79 lines, 1 server)
```

It carries **no timestamp**, so an unchanged deployment produces a byte-identical file and a diff
shows only what actually changed — which is what makes it usable as committed context describing
what the tools can do. A scoped server costs a few hundred tokens; beyond 25 service providers the
report says how many it left out rather than growing without bound.

The default path is git-ignored as a runtime artifact. To keep one under version control, point
`reportPath` at a deliberate location such as `docs/discovery-<deployment>.md`.

### Alongside IBM Engineering AI Hub

IBM ships an MCP endpoint for ELM too, and the two are more complementary than competing. AI Hub's
tools are **written per application**; these are **derived from what a server advertises over OSLC**.
That produces opposite strengths:

| | AI Hub **1.3** (tool inventory dated 2026-06-18) | `oslc-mcp-server` |
|---|---|---|
| Reach | ELM only, including Rhapsody SysML v2 models | any conformant OSLC provider |
| Writes | read-mostly — 8 of 42 tools write; one creates an artifact, none updates or deletes | a `create_*` per advertised creation factory, plus generic update and delete |
| Beyond artifacts | folders, categories, releases, iterations, users, and configuration/stream resolution | none of these — OSLC advertises no such capability |
| Cost | separate entitlement | ELM licences only; self-hosted |

**An assistant can be configured with both**, and there is a reason to: AI Hub answers the questions
OSLC does not advertise — which stream is current, what the folder structure is, who a user is,
what a SysML v2 model contains — while this server creates and updates artifacts in ETM and EWM,
where AI Hub has no create tool at all, and reaches governed domains outside ELM entirely. Tool names
are namespaced per server on both sides, so the surfaces do not collide.

The AI Hub column counts a **specific release**. A later one may add creates, updates or deletes and
invalidate the middle rows — check IBM's *MCP tools for Engineering AI Hub* before relying on them.

[Full comparison](docs/comparison-ibm-engineering-ai-hub.md), including what neither inventory tells
you: what its search filters actually do.

### Further reading

- [Using `oslc-mcp-server` with IBM ELM](docs/elm-compatibility.md) — how ELM behaves as an OSLC
  provider, and the quirks that fail silently rather than with an error.
- [`oslc-mcp-server` and IBM Engineering AI Hub 1.3](docs/comparison-ibm-engineering-ai-hub.md) — the
  capability comparison summarised above, with the measured figures behind it.

## Architecture

```
oslc-mcp-server/src/
├── index.ts           CLI entry point, arg parsing, startup orchestration
├── server.ts          MCP Server setup, tool/resource registration, stdio transport
├── discovery.ts       Walks OSLC catalog, collects shapes/factories/queries
├── schema.ts          Converts OSLC resource shapes to JSON Schema
├── resources.ts       MCP resource definitions (catalog/vocabulary/shapes)
├── types.ts           Shared TypeScript interfaces
├── oslc-client.d.ts   Type declarations for oslc-client
└── tools/
    ├── generic.ts     Handlers for generic CRUD tools
    └── factory.ts     Generates per-type tool definitions from discovery
```

**Dependencies:** Uses [oslc-client](../oslc-client) for all OSLC operations (HTTP, RDF parsing via rdflib, authentication) and [@modelcontextprotocol/sdk](https://github.com/modelcontextprotocol/typescript-sdk) for the MCP server framework.

## License

Licensed under the Apache License, Version 2.0. See the workspace root LICENSE for details.
