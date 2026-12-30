import type { OSLCClient } from 'oslc-client';
import type { ServerConfig } from './server-config.js';

/**
 * Which hosts a configured server's client may deal with, and how.
 *
 * The model chooses URLs from text other people wrote, so a URL being offered is no evidence that
 * it belongs to the estate. Only the operator's configuration is. oslc-client keeps credentials
 * to these origins; this module adds what is specific to being driven by a model — an unlisted
 * host is not contacted at all because a tool argument or a redirect named it, since the answer
 * would come back to the model even without credentials, and may be from inside the network.
 */
export function trustedOriginsFor(config: ServerConfig, serviceProviderURIs: string[]): string[] {
  return [
    config.serverURL,
    config.catalogURL,
    config.oauth?.issuer,
    ...serviceProviderURIs,
    ...(config.trustedOrigins ?? []),
  ].filter((origin): origin is string => !!origin);
}

const HOW_TO_ALLOW =
  "If it is one of this deployment's servers, the operator can add it to `trustedOrigins` for this " +
  'server in the configuration. Do not work around this.';

function hostOf(url: unknown): string {
  try { return new URL(String(url)).origin; } catch { return String(url); }
}

/**
 * Refuse requests to unlisted hosts that nobody configured: redirects, and anything that writes.
 *
 * Reading a link that discovery found on a trusted server stays allowed, without credentials —
 * resource shapes are often published on a public host, and requiring that host to be listed
 * would mean trusting it with the password.
 */
export function guardRequests(client: OSLCClient, alias: string): void {
  client.client.interceptors.request.use((config: any) => {
    if (client.isTrustedOrigin(config.url)) return config;
    // Set by oslc-client on every hop after the first.
    if (config._oslcRequestedUrl) {
      throw new Error(
        `Server \`${alias}\`: refused to follow a redirect from ${config._oslcRequestedUrl} to ` +
        `${hostOf(config.url)}. ${HOW_TO_ALLOW}`);
    }
    if (!/^(get|head)$/i.test(config.method ?? 'get')) {
      throw new Error(
        `Server \`${alias}\`: refused to ${String(config.method).toUpperCase()} to ${hostOf(config.url)}. ${HOW_TO_ALLOW}`);
    }
    return config;
  });
}

/** Tool arguments that are requested as given. */
export const TOOL_URL_ARGUMENTS: Readonly<Record<string, readonly string[]>> = {
  get_resource: ['uri'],
  update_resource: ['uri'],
  delete_resource: ['uri'],
  query_resources: ['queryBase'],
  probe_oslc: ['queryBase'],
  check_turtle_support: ['uri'],
  read_service_provider: ['serviceProviderURL'],
};

/** Tool arguments that hold a URL but are not requested as given, and what happens instead. */
export const URL_ARGUMENTS_CHECKED_ELSEWHERE: Readonly<Record<string, readonly string[]>> = {
  // Only selects among the providers discovery already found.
  probe_oslc: ['serviceProviderURI'],
  // Sent as a header; its reachability check runs only where a server is trusted with it.
  set_configuration_context: ['uri'],
};

/** One configured server, as far as deciding whose URL this is. */
export interface OriginScope {
  alias: string;
  prefix: string;
  trusts(url: string): boolean;
}

/** Throw if a tool call names a URL on a host this server is not configured for. */
export function assertToolUrls(
  tool: string, args: Record<string, unknown> | undefined, scope: OriginScope, all: readonly OriginScope[]
): void {
  for (const name of TOOL_URL_ARGUMENTS[tool] ?? []) {
    const value = args?.[name];
    // Absent or empty takes the tool's own default, or its own error.
    if (value === undefined || value === null || value === '') continue;
    if (typeof value === 'string' && scope.trusts(value)) continue;

    const owner = all.find((other) => typeof value === 'string' && other.trusts(value));
    throw new Error(
      `\`${name}\` is on ${hostOf(value)}, which server \`${scope.alias}\` is not configured for, so ` +
      'nothing was requested. ' +
      (owner ? `It belongs to server \`${owner.alias}\`: use \`${owner.prefix}${tool}\`.` : HOW_TO_ALLOW));
  }
}

/** An error's message, with the refusal that caused a failed sign-in when there was one. */
export function describeError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause = error.cause as { code?: string; message?: string } | undefined;
  return cause?.code === 'UNTRUSTED_ORIGIN' ? `${error.message}. ${cause.message}` : error.message;
}
