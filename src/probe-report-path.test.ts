import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, symlinkSync, realpathSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeProbeReport } from './probe-report-path.js';

const REPORT = '# OSLC capability probe\n\nnew';
let root: string, base: string, outside: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'probe-path-')));
  base = join(root, 'base'); outside = join(root, 'outside');
  mkdirSync(join(base, 'reports'), { recursive: true }); mkdirSync(outside);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('writeProbeReport', () => {
  it.each(['probe.md', 'reports/probe.md'])('writes %s beside the configuration', (path) => {
    expect(writeProbeReport(path, REPORT, base)).toBe(join(base, path));
    expect(readFileSync(join(base, path), 'utf8')).toBe(REPORT);
  });
  it('accepts an absolute path inside the folder, and replaces an earlier report', () => {
    const target = join(base, 'probe.md');
    writeFileSync(target, '# OSLC capability probe\n\nold');
    writeProbeReport(target, REPORT, base);
    expect(readFileSync(target, 'utf8')).toBe(REPORT);
  });
  it('refuses to leave the folder', () => {
    symlinkSync(outside, join(base, 'link'));
    for (const path of [join(outside, 'a.md'), '../outside/a.md', 'link/a.md', '../base-evil/a.md']) {
      expect(() => writeProbeReport(path, REPORT, base)).toThrow();
    }
    expect(existsSync(join(outside, 'a.md'))).toBe(false);
  });
  it('refuses to replace anything that is not a probe report', () => {
    writeFileSync(join(base, 'README.md'), 'mine');
    writeFileSync(join(outside, 'victim.md'), 'mine');
    symlinkSync(join(outside, 'victim.md'), join(base, 'link.md'));
    for (const path of ['README.md', 'link.md', 'config.yaml', '.zshrc', 'reports']) {
      expect(() => writeProbeReport(path, REPORT, base)).toThrow();
    }
    expect(readFileSync(join(base, 'README.md'), 'utf8')).toBe('mine');
    expect(readFileSync(join(outside, 'victim.md'), 'utf8')).toBe('mine');
  });
});
