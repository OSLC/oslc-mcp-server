import { OSLCClient } from 'oslc-client';
import { buildClientOptions, type TokenStore } from './oauth-credential.js';
import type { ServerConfig } from './server-config.js';
import { guardRequests, trustedOriginsFor } from './trusted-origins.js';

/**
 * The client for one configured server, limited to the hosts its configuration names.
 *
 * Lives here rather than in index.ts because index.ts calls `main()` at module scope.
 */
export function createServerClient(
  alias: string, config: ServerConfig, serviceProviderURIs: string[], tokens?: TokenStore
): OSLCClient {
  let client: OSLCClient;
  try {
    client = new OSLCClient(
      config.username || undefined,
      config.password || undefined,
      config.configurationContext ?? null,
      {
        ...buildClientOptions(config.oauth ?? null, tokens),
        trustedOrigins: trustedOriginsFor(config, serviceProviderURIs),
      }
    );
  } catch (error) {
    throw new Error(`Server \`${alias}\`: ${error instanceof Error ? error.message : error}`, { cause: error });
  }
  guardRequests(client, alias);
  return client;
}
