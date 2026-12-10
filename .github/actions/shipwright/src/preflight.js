// Preflight: predict what `ship` will do for a branch, before anything is pushed.
import fs from 'node:fs';
import path from 'node:path';
import { hardTier, CODE_RE, TEST_RE } from './rules.js';
import { evaluate } from './gate.js';
import { DATA_PATH } from './store.js';

const PREFLIGHT_PATH = path.join(path.dirname(DATA_PATH), 'preflight.json');

function topDir(p) { const parts = p.split('/'); return parts.length > 2 ? parts.slice(0, 2).join('/') : parts[0]; }

export function suggestions(pr, cfg, tier) {
  const out = [];
  const files = pr.files || [];
  const base = hardTier(pr, cfg);
  if (tier === 1) out.push({ kind: 'ok', text: 'Qualifies for Tier 1: it will auto-merge once CI passes.' });

  // Split suggestion: files that are risky on their own vs the rest.
  if (tier > 1 && files.length > 1) {
    const blocking = files.filter(f => hardTier({ ...pr, files: [f] }, cfg).tier > 1);
    const rest = files.filter(f => !blocking.includes(f));
    if (blocking.length && rest.length) {
      const restTier = hardTier({ ...pr, files: rest }, cfg).tier;
      const splitTier = hardTier({ ...pr, files: blocking }, cfg).tier;
      if (restTier < tier) out.push({
        kind: 'split', move: blocking.map(f => f.path), keep: rest.map(f => f.path), restTier, splitTier,
        text: `Move ${blocking.map(f => f.path).join(', ')} into a separate PR. The other ${rest.length} file(s) then qualify for Tier ${restTier}${restTier === 1 ? ' (auto-merge)' : ''}, and only the split-out PR needs Tier ${splitTier} review.`,
      });
    }
  }
  for (const c of base.hard.causes) {
    if (c.rule === 'max_files_changed' || c.rule === 'max_lines_changed') {
      const dirs = [...new Set(files.map(f => topDir(f.path)))];
      out.push({ kind: 'size', text: `${c.detail}. Split it${dirs.length > 1 ? ` by area (${dirs.slice(0, 4).join(', ')}${dirs.length > 4 ? '…' : ''})` : ' into smaller PRs'} to stay under the limit.` });
    }
    if (c.rule === 'max_additions_per_file') out.push({ kind: 'size', text: `${c.detail}. Consider splitting that file's change.` });
    if (c.rule === 'require_tests_for_code') {
      const code = files.filter(f => CODE_RE.test(f.path) && !TEST_RE.test(f.path)).map(f => f.path);
      out.push({ kind: 'tests', text: `Add or update tests for ${code.slice(0, 3).join(', ')}${code.length > 3 ? '…' : ''} to clear the missing-tests flag.` });
    }
    if (c.rule.startsWith('force_tier')) out.push({ kind: 'signal', text: `Signal "${c.rule.replace('force_tier: ', '')}" in ${c.detail}. If that line is intended, it needs Tier ${c.tier} review; otherwise remove it.` });
  }
  if (base.cause.rule === 'untrusted_authors_never_auto') out.push({ kind: 'author', text: `${pr.author} is not a trusted author, so this cannot auto-merge. A trusted author can open it instead.` });
  return out;
}

export function reviewersFor(hard, tier, cfg) {
  const groups = new Map();
  for (const g of cfg.reviewers[`tier${tier}`] || []) groups.set(g, { group: g, why: `required for Tier ${tier}`, files: [] });
  for (const h of hard.fileHits) for (const g of h.experts || []) {
    if (!groups.has(g)) groups.set(g, { group: g, why: 'expert path', files: [] });
    groups.get(g).files.push(h.path);
  }
  return [...groups.values()];
}

/** Never pushes, opens or merges anything. */
export async function preflight(pr, cfg, { model = false, backend } = {}) {
  const ht = hardTier(pr, cfg);
  let tier = ht.tier, modelResult = null, reasons = [];
  if (model && !ht.hard.forceHuman) {
    const ev = await evaluate(pr, cfg, { backend });
    tier = ev.decision.tier; modelResult = ev.model; reasons = ev.decision.reasons;
  }
  return {
    tier, hardTierOnly: ht.tier, cause: ht.cause, modelUsed: !!modelResult, model: modelResult, reasons,
    causes: ht.hard.causes, checks: ht.hard.checks, stats: ht.hard.stats,
    files: ht.hard.fileHits.map(h => { const f = pr.files.find(x => x.path === h.path) || {}; return { path: h.path, tier: h.tier, glob: h.glob, experts: h.experts, additions: f.additions, deletions: f.deletions }; }),
    highRisk: [...ht.hard.fileHits.filter(h => h.tier === 3).map(h => ({ what: h.path, why: `matches ${h.glob}` })), ...ht.hard.signalHits.map(s => ({ what: `${s.file}: ${s.line.slice(0, 80)}`, why: s.label }))],
    reviewers: reviewersFor(ht.hard, tier, cfg),
    suggestions: suggestions(pr, cfg, tier),
  };
}

export function loadPreflights() { try { return JSON.parse(fs.readFileSync(PREFLIGHT_PATH, 'utf8')); } catch { return { runs: [] }; } }
export function savePreflight(run) {
  const db = loadPreflights();
  db.runs = [run, ...db.runs.filter(r => r.id !== run.id)].slice(0, 30);
  fs.mkdirSync(path.dirname(PREFLIGHT_PATH), { recursive: true });
  fs.writeFileSync(PREFLIGHT_PATH, JSON.stringify(db, null, 2));
  return run;
}
