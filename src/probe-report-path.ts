import { lstatSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';

/** How `formatProbeReport` begins, and so how an earlier report is recognised. */
const REPORT_HEADING = '# OSLC capability probe';

/**
 * Write a probe report where the model asked, within limits.
 *
 * The path comes from a tool call, so it may only create a Markdown file inside `baseDir` or
 * replace an earlier probe report there — not reach another folder, by `..` or through a link,
 * and not overwrite the configuration, a token file or a document that happens to sit beside it.
 * The operator's own `reportPath` setting is not subject to this.
 *
 * @returns the absolute path written
 */
export function writeProbeReport(path: string, report: string, baseDir: string): string {
  const base = realpathSync(baseDir);
  const requested = resolve(baseDir, path);
  // Resolved through links, so the comparison is about where the file would really be.
  const target = join(realpathSync(dirname(requested)), basename(requested));

  const inside = relative(base, target);
  if (inside === '' || inside === '..' || /^\.\.[\\/]/.test(inside) || isAbsolute(inside)) {
    throw new Error(`a probe report can only be written inside ${base}`);
  }
  if (!/\.md$/i.test(target)) throw new Error('a probe report must be a .md file');

  const existing = lstatSync(target, { throwIfNoEntry: false });
  if (existing && !(existing.isFile() && readFileSync(target, 'utf8').startsWith(REPORT_HEADING))) {
    throw new Error(`${target} exists and is not a probe report, so it was left alone`);
  }
  writeFileSync(target, report, 'utf8');
  return target;
}
