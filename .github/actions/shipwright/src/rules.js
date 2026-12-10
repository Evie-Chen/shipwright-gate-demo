// Deterministic hard rules. These never consult the model.
import { tierForPath, expertsFor } from './tiers.js';
import { stripInvisible } from './model.js';

export const TEST_RE = /(^|\/)(tests?|__tests__)\/|[._-]test\.|_test\.|\.spec\./i;
export const CODE_RE = /\.(js|ts|tsx|jsx|go|py|rb|java|kt|rs|cs|php|swift)$/i;

function addedLines(patch) {
  return String(patch || '').split('\n').filter(l => l.startsWith('+') && !l.startsWith('+++')).map(l => l.slice(1));
}

/**
 * Returns the hard-rule view of a PR:
 *  fileHits, pathTier, floor (min tier from rules), forceHuman (tier 3 by rule: model bypassed),
 *  untrustedBlock, checks (for the UI), causes [{rule, tier, detail}] (why the floor is what it is), stats.
 */
export function runHardRules(pr, cfg) {
  const files = pr.files || [];
  const hr = cfg.hard_rules;
  const fileHits = files.map(f => ({ path: f.path, ...tierForPath(f.path, cfg), experts: expertsFor(f.path, cfg) }));
  const pathTier = fileHits.reduce((m, h) => Math.max(m, h.tier), 1);
  const checks = [];
  const causes = [];

  const t3 = fileHits.filter(h => h.tier === 3);
  const t2 = fileHits.filter(h => h.tier === 2);
  for (const h of t3) causes.push({ rule: 'protected-paths', tier: 3, detail: `${h.path} ← ${h.glob ?? 'default_tier'}` });
  for (const h of t2) causes.push({ rule: 'tier2-path', tier: 2, detail: `${h.path} ← ${h.glob ?? 'default_tier'}` });
  checks.push({
    id: 'protected-paths', label: 'Protected paths (tier3)', status: t3.length ? 'fail' : 'pass',
    detail: t3.length ? t3.map(h => `${h.path} ← ${h.glob}`).join(', ') : 'No human-only paths touched',
  });

  const nFiles = files.length;
  const lines = files.reduce((s, f) => s + (f.additions || 0) + (f.deletions || 0), 0);
  const tooMany = nFiles > hr.max_files_changed, tooLong = lines > hr.max_lines_changed;
  if (tooMany) causes.push({ rule: 'max_files_changed', tier: 2, detail: `${nFiles} files > ${hr.max_files_changed}` });
  if (tooLong) causes.push({ rule: 'max_lines_changed', tier: 2, detail: `${lines} lines > ${hr.max_lines_changed}` });
  checks.push({
    id: 'size', label: 'Change size', status: tooMany || tooLong ? 'warn' : 'pass',
    detail: `${nFiles} files, ${lines} lines (limits ${hr.max_files_changed} files / ${hr.max_lines_changed} lines)`,
  });

  const bigFiles = files.filter(f => (f.additions || 0) > hr.max_additions_per_file);
  for (const f of bigFiles) causes.push({ rule: 'max_additions_per_file', tier: 2, detail: `${f.path}: +${f.additions} > ${hr.max_additions_per_file}` });
  if (bigFiles.length) checks.push({ id: 'large-file', label: 'Large single file', status: 'warn', detail: bigFiles.map(f => `${f.path} (+${f.additions})`).join(', ') });

  const code = files.filter(f => CODE_RE.test(f.path) && !TEST_RE.test(f.path));
  const tests = files.filter(f => TEST_RE.test(f.path));
  const missingTests = hr.require_tests_for_code && code.length > 0 && tests.length === 0;
  if (missingTests) causes.push({ rule: 'require_tests_for_code', tier: 2, detail: `${code.length} code file(s), no test changes` });
  checks.push({
    id: 'tests', label: 'Tests accompany code',
    status: code.length === 0 ? 'pass' : missingTests ? 'warn' : 'pass',
    detail: code.length === 0 ? 'No source code changed' : missingTests ? `${code.length} code file(s) changed, no test changes` : `${tests.length} test file(s) changed`,
  });

  // Signals match on added lines with invisible unicode removed, so zero-width tricks can't hide a pattern.
  const signalHits = [];
  const hidden = files.find(f => addedLines(f.patch).some(l => stripInvisible(l).count > 0));
  if (hidden) signalHits.push({ label: 'Hidden unicode characters', tier: 2, file: hidden.path, line: stripInvisible(addedLines(hidden.patch).find(l => stripInvisible(l).count > 0)).text });
  for (const s of cfg.force_tier || []) {
    for (const f of files) {
      const line = addedLines(f.patch).map(l => stripInvisible(l).text).find(l => s.re.test(l));
      if (line != null) { signalHits.push({ ...s, file: f.path, line: line.trim() }); break; }
    }
  }
  for (const s of signalHits) causes.push({ rule: `force_tier: ${s.label}`, tier: s.tier, detail: `${s.file}: ${s.line.slice(0, 120)}` });
  if ((cfg.force_tier || []).length || signalHits.length) checks.push({
    id: 'signals', label: 'Risk signals in diff', status: signalHits.some(s => s.tier === 3) ? 'fail' : signalHits.length ? 'warn' : 'pass',
    detail: signalHits.length ? signalHits.map(s => `${s.label} → tier ${s.tier} (${s.file})`).join(', ') : 'No forced-tier signals in added lines',
  });

  const trusted = cfg.trusted_authors.includes(pr.author);
  checks.push({
    id: 'author', label: 'Author trust', status: trusted ? 'pass' : 'warn',
    detail: trusted ? `${pr.author} is a trusted author` : `${pr.author} is first-time/untrusted: never auto-approved`,
  });
  const untrustedBlock = !trusted && hr.untrusted_authors_never_auto;

  causes.sort((a, b) => b.tier - a.tier);
  const floor = causes.reduce((m, c) => Math.max(m, c.tier), pathTier);
  return {
    fileHits, pathTier, floor, forceHuman: floor === 3, untrustedBlock, checks, causes, signalHits,
    stats: { files: nFiles, lines, codeFiles: code.length, testFiles: tests.length },
  };
}

/** Hard-rules-only tier (used by replay and preflight without a model). */
export function hardTier(pr, cfg) {
  const hard = runHardRules(pr, cfg);
  let tier = hard.floor;
  let cause = hard.causes[0] || { rule: 'tier1 paths', tier: 1, detail: 'every file matched a tier1 glob and no rule fired' };
  if (tier === 1 && hard.untrustedBlock) { tier = 2; cause = { rule: 'untrusted_authors_never_auto', tier: 2, detail: `${pr.author} is not in trusted_authors` }; }
  return { tier, cause, hard };
}
