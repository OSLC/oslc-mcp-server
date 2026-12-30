import { readFileSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';

/** One service provider (an ELM project area) to scope discovery to. */
export interface ServiceProviderEntry {
  uri: string;
  alias?: string;
  configurationContext?: string;
}

/**
 * How a server's credentials are supplied: either references to environment
 * variables (preferred) or literal values (accepted, warned about once).
 */
export interface CredentialsSpec {
  usernameEnv?: string;
  passwordEnv?: string;
  username?: string;
  password?: string;
}

/**
 * OAuth 2.0 client credentials for one server, for servers that accept no
 * username and password at all.
 *
 * Prefer the *Env forms for the same reason as usernameEnv/passwordEnv: the
 * configuration file is git-ignored but still travels in pastes, backups and
 * screen shares.
 */
export interface OAuthEntry {
  /** OIDC issuer. The token endpoint is `${issuer}/token`. */
  issuer: string;
  clientId?: string;
  clientIdEnv?: string;
  clientSecret?: string;
  clientSecretEnv?: string;
  /**
   * A file holding the client secret and nothing else, which is preferred to
   * `clientSecretEnv` for an interactive workstation: an environment variable
   * has to be exported before the process starts, so it reaches whichever
   * child inherited it and nothing else — a server launched with it in its
   * `env` block works while every script the operator runs alongside does not.
   *
   * Relative to the configuration file, or `~`-prefixed. Trailing whitespace is
   * stripped. Should be mode 600; a looser mode is reported, not refused.
   */
  clientSecretFile?: string;
  /**
   * Which grant obtains the token, and therefore whose identity it carries.
   * Defaults to `password` when the server also configures `credentials`, and
   * to `client_credentials` when it does not.
   */
  grant?: 'password' | 'client_credentials' | 'authorization_code';
  /** Loopback redirect for `authorization_code`, e.g. http://127.0.0.1:8765/callback. */
  redirectUri?: string;
  /**
   * Deployment-specific and deliberately not defaulted: a service account's
   * scope is not a user's. CDCM service integrations use `service-user-roles`;
   * ELM applications behind JSA require `general` of a user token. A wrong
   * scope authenticates and then fails authorization, which is harder to
   * diagnose than no scope at all.
   */
  scope?: string;
}

/** One OSLC server. An ELM deployment needs one entry per application. */
export interface ServerEntry {
  alias: string;
  baseUrl: string;
  catalogUrl?: string;
  configurationContext?: string;
  credentials?: CredentialsSpec;
  oauth?: OAuthEntry;
  serviceProviders?: ServiceProviderEntry[];
  /**
   * Further hosts that may receive this server's credentials, as URLs or
   * `https://*.example.com`. The hosts of `baseUrl`, `catalogUrl`, the OAuth
   * `issuer` and `serviceProviders` are included already; this is for others
   * that take part in signing in, such as JTS on a host of its own.
   */
  trustedOrigins?: string[];
  /**
   * An adapter to put in front of this server's generated tools.
   *
   * Only `rse-sysml` exists: it serves Rhapsody SE from the OMG SysML v2 API
   * instead of RSE's OSLC AM surface, which handles links and little else.
   *
   * **Named explicitly and never detected.** A server whose behaviour changes
   * because something recognised it is the opposite of being able to check a
   * claim against the raw provider — which is the whole reason the adapter is
   * removable.
   */
  adapter?: 'rse-sysml';
}

export interface ConfigFile {
  servers: ServerEntry[];
  /**
   * Where the discovery report is written on every start. Defaults to
   * `DEFAULT_REPORT_PATH`. A report is always written: the case it is most
   * wanted for is a server that started and produced the wrong tools, and
   * asking an MCP client to call a tool cannot help when the tool is what is
   * missing.
   */
  reportPath?: string;

  /**
   * Directory that relative paths in this configuration resolve against — the
   * directory holding the file, for a configuration that came from one.
   * `undefined` for {@link parseConfigFile}, which is given text and has no
   * location to resolve against.
   */
  baseDir?: string;
}

/** Default `reportPath`. */
export const DEFAULT_REPORT_PATH = './oslc-discovery.md';

/**
 * Parse and validate configuration YAML.
 *
 * Credentials may be environment-variable references (`usernameEnv` /
 * `passwordEnv`, preferred) or literal values (`username` / `password`,
 * accepted with one warning). The configuration file is git-ignored, so a
 * literal is a reasonable local convenience — but it still travels in
 * pastes, backups and screen shares, which is what the warning is for.
 */
export function parseConfigFile(yamlText: string): ConfigFile {
  const raw = parseYaml(yamlText) as unknown;

  if (!raw || typeof raw !== 'object' || !Array.isArray((raw as any).servers)) {
    throw new Error('Configuration must have a top-level `servers` list.');
  }

  const servers = (raw as any).servers as unknown[];
  if (servers.length === 0) {
    throw new Error('Configuration must define at least one server.');
  }

  const seen = new Set<string>();
  const parsed: ServerEntry[] = servers.map((entry, i) => {
    const s = (entry ?? {}) as Record<string, unknown>;
    const where = `servers[${i}]`;

    const alias = s.alias;
    if (typeof alias !== 'string' || alias.length === 0) {
      throw new Error(`${where}: every server needs a non-empty \`alias\`.`);
    }
    if (seen.has(alias)) {
      throw new Error(`${where}: duplicate server alias \`${alias}\`.`);
    }
    seen.add(alias);

    const baseUrl = s.baseUrl;
    if (typeof baseUrl !== 'string' || baseUrl.length === 0) {
      throw new Error(`Server \`${alias}\`: \`baseUrl\` is required.`);
    }

    let credentials: CredentialsSpec | undefined;
    if (s.credentials !== undefined) {
      const c = (s.credentials ?? {}) as Record<string, unknown>;
      const hasEnvPair =
        typeof c.usernameEnv === 'string' && typeof c.passwordEnv === 'string';
      const hasLiteralPair =
        typeof c.username === 'string' && typeof c.password === 'string';

      if (!hasEnvPair && !hasLiteralPair) {
        throw new Error(
          `Server \`${alias}\`: \`credentials\` needs either both \`usernameEnv\` and ` +
          `\`passwordEnv\`, or both \`username\` and \`password\`.`
        );
      }

      if (hasLiteralPair && !hasEnvPair) {
        console.error(
          `[config] Server \`${alias}\` uses literal credentials. The configuration ` +
          `file is git-ignored, but it still travels in pastes, backups and screen ` +
          `shares — prefer \`usernameEnv\`/\`passwordEnv\` where you can.`
        );
      }

      credentials = {
        usernameEnv: hasEnvPair ? (c.usernameEnv as string) : undefined,
        passwordEnv: hasEnvPair ? (c.passwordEnv as string) : undefined,
        username: hasLiteralPair ? (c.username as string) : undefined,
        password: hasLiteralPair ? (c.password as string) : undefined,
      };
    }

    let oauth: OAuthEntry | undefined;
    if (s.oauth !== undefined) {
      const o = (s.oauth ?? {}) as Record<string, unknown>;
      // Without an issuer there is no token endpoint to ask, so the block
      // could not be acted on — say so here rather than at the first request.
      if (typeof o.issuer !== 'string' || o.issuer.length === 0) {
        throw new Error(`Server \`${alias}\`: \`oauth\` requires an \`issuer\`.`);
      }
      const str = (v: unknown) => (typeof v === 'string' && v.length > 0 ? v : undefined);
      oauth = {
        issuer: o.issuer,
        clientId: str(o.clientId),
        clientIdEnv: str(o.clientIdEnv),
        clientSecret: str(o.clientSecret),
        clientSecretEnv: str(o.clientSecretEnv),
        clientSecretFile: str(o.clientSecretFile),
        grant: str(o.grant) as OAuthEntry['grant'],
        redirectUri: str(o.redirectUri),
        scope: str(o.scope),
      };
      // Keyed on the SECRET, not the client id. A client id is an identifier,
      // not a credential — it travels in plain sight in every authorize URL.
      // Warning about it would fire on a correctly configured server and train
      // the operator to ignore the warning that does matter.
      if (!oauth.clientSecretEnv && !oauth.clientSecretFile && oauth.clientSecret) {
        console.error(
          `[config] Server \`${alias}\` uses a literal OAuth client secret. The ` +
          `configuration file is git-ignored, but it still travels in pastes, backups ` +
          `and screen shares — prefer \`clientSecretEnv\` where you can.`
        );
      }
    }

    const serviceProviders = (s.serviceProviders as unknown[] | undefined)?.map((sp, j) => {
      const p = (sp ?? {}) as Record<string, unknown>;
      if (typeof p.uri !== 'string' || p.uri.length === 0) {
        throw new Error(`Server \`${alias}\` serviceProviders[${j}]: \`uri\` is required.`);
      }
      return {
        uri: p.uri,
        alias: typeof p.alias === 'string' ? p.alias : undefined,
        configurationContext:
          typeof p.configurationContext === 'string' ? p.configurationContext : undefined,
      };
    });

    if (s.trustedOrigins !== undefined && !(Array.isArray(s.trustedOrigins)
        && s.trustedOrigins.every((o) => typeof o === 'string' && o.length > 0))) {
      throw new Error(`Server \`${alias}\`: \`trustedOrigins\` must be a list of URLs.`);
    }

    if (s.adapter !== undefined && s.adapter !== 'rse-sysml') {
      // Silently ignoring this would leave an operator believing a server is
      // adapted when it is not, which is the hardest kind of configuration
      // error to see: everything works, and answers are quietly worse.
      throw new Error(
        `Server \`${alias}\`: unknown \`adapter\` \`${String(s.adapter)}\` — the only ` +
        `adapter is \`rse-sysml\`.`
      );
    }

    return {
      alias,
      baseUrl,
      // Left undefined when absent: resolving it needs a rootservices fetch,
      // which belongs at startup, not in a pure parser.
      catalogUrl: typeof s.catalogUrl === 'string' ? s.catalogUrl : undefined,
      configurationContext:
        typeof s.configurationContext === 'string' ? s.configurationContext : undefined,
      credentials,
      oauth,
      serviceProviders,
      trustedOrigins: s.trustedOrigins as string[] | undefined,
      adapter: s.adapter === 'rse-sysml' ? 'rse-sysml' : undefined,
    };
  });

  const reportPath = typeof (raw as any).reportPath === 'string' && (raw as any).reportPath.trim()
    ? String((raw as any).reportPath).trim()
    : undefined;

  return { servers: parsed, reportPath };
}

export function loadConfigFile(path: string): ConfigFile {
  const parsed = parseConfigFile(readFileSync(path, 'utf8'));
  // A relative `reportPath` means "beside this configuration", NOT "beside
  // wherever node happened to be invoked from". Resolving it against the
  // process working directory made one configuration write to different places
  // depending on the caller's shell, and left a stale report sitting next to
  // the config looking like fresh output.
  const baseDir = dirname(resolve(path));
  return {
    ...parsed,
    baseDir,
    reportPath: parsed.reportPath === undefined || isAbsolute(parsed.reportPath)
      ? parsed.reportPath
      : resolve(baseDir, parsed.reportPath),
  };
}
