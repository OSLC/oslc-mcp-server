import { readFileSync } from 'node:fs';

it('reports the package version to MCP clients', () => {
  const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
  expect(readFileSync('src/server.ts', 'utf8')).toContain(`{ name: 'oslc-mcp-server', version: '${version}' }`);
});
