import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import picomatch from 'picomatch';

export const TIERS_PATH = path.resolve(process.env.SHIP_TIERS || new URL('../tiers.yml', import.meta.url).pathname);

export function loadTiersText() { return fs.readFileSync(TIERS_PATH, 'utf8'); }

const TOP_KEYS = ['tier1', 'tier2', 'tier3', 'hard_rules', 'trusted_authors', 'default_tier', 'reviewers', 'experts', 'force_tier', 'github_reviewers'];
const HARD_KEYS = { max_files_changed: 'number', max_lines_changed: 'number', max_additions_per_file: 'number', require_tests_for_code: 'boolean', untrusted_authors_never_auto: 'boolean' };
const HARD_DEFAULTS = { max_files_changed: 25, max_lines_changed: 800, max_additions_per_file: 400, require_tests_for_code: true, untrusted_authors_never_auto: true };

/**
 * Validate tiers.yml text. Never throws.
 * Returns { cfg|null, errors:[{line, message}], warnings:[{line, message}] }.
 */
export function validateTiers(text) {
  const lineCounter = new YAML.LineCounter();
  const doc = YAML.parseDocument(String(text ?? ''), { lineCounter, prettyErrors: false });
  const errors = [], warnings = [];
  const lineOf = (pathArr) => {
    try {
      const node = pathArr.length ? doc.getIn(pathArr, true) : doc.contents;
      const off = node?.range?.[0] ?? node?.key?.range?.[0];
      return off != null ? lineCounter.linePos(off).line : null;
    } catch { return null; }
  };
  const keyLine = (key) => {
    const pair = doc.contents?.items?.find?.(p => p.key?.value === key);
    return pair?.key?.range ? lineCounter.linePos(pair.key.range[0]).line : null;
  };
  for (const e of doc.errors) errors.push({ line: e.linePos?.[0]?.line ?? null, message: e.message.split('\n')[0] });
  if (errors.length) return { cfg: null, errors, warnings };

  const raw = doc.toJS() || {};
  if (typeof raw !== 'object' || Array.isArray(raw)) return { cfg: null, errors: [{ line: 1, message: 'tiers.yml must be a mapping of keys' }], warnings };
  const err = (p, message) => errors.push({ line: lineOf(p) ?? keyLine(p[0]), message });

  for (const k of Object.keys(raw)) if (!TOP_KEYS.includes(k)) warnings.push({ line: keyLine(k), message: `Unknown key "${k}" (ignored). Known: ${TOP_KEYS.join(', ')}` });

  const cfg = {};
  for (const t of ['tier1', 'tier2', 'tier3']) {
    const v = raw[t] ?? [];
    if (!Array.isArray(v)) { err([t], `${t} must be a list of path globs`); continue; }
    cfg[t] = [];
    v.forEach((g, i) => {
      if (typeof g !== 'string' || !g.trim()) return err([t, i], `${t}[${i}] must be a non-empty glob string`);
      try { picomatch.makeRe(g); cfg[t].push(g); } catch (e) { err([t, i], `${t}[${i}] "${g}" is not a valid glob: ${e.message}`); }
    });
  }

  cfg.hard_rules = { ...HARD_DEFAULTS };
  if (raw.hard_rules != null) {
    if (typeof raw.hard_rules !== 'object' || Array.isArray(raw.hard_rules)) err(['hard_rules'], 'hard_rules must be a mapping');
    else for (const [k, v] of Object.entries(raw.hard_rules)) {
      if (!HARD_KEYS[k]) { warnings.push({ line: lineOf(['hard_rules', k]), message: `Unknown hard rule "${k}" (ignored)` }); continue; }
      if (HARD_KEYS[k] === 'number' && !(Number.isFinite(v) && v > 0)) { err(['hard_rules', k], `hard_rules.${k} must be a positive number`); continue; }
      if (HARD_KEYS[k] === 'boolean' && typeof v !== 'boolean') { err(['hard_rules', k], `hard_rules.${k} must be true or false`); continue; }
      cfg.hard_rules[k] = v;
    }
  }

  cfg.trusted_authors = [];
  if (raw.trusted_authors != null && !Array.isArray(raw.trusted_authors)) err(['trusted_authors'], 'trusted_authors must be a list of GitHub logins');
  else cfg.trusted_authors = (raw.trusted_authors || []).map(String);

  cfg.default_tier = raw.default_tier ?? 2;
  if (![1, 2, 3].includes(cfg.default_tier)) { err(['default_tier'], 'default_tier must be 1, 2 or 3'); cfg.default_tier = 2; }

  // reviewers: required reviewer groups per tier (shown in preflight / replay).
  cfg.reviewers = { tier1: [], tier2: [], tier3: [] };
  if (raw.reviewers != null) {
    if (typeof raw.reviewers !== 'object' || Array.isArray(raw.reviewers)) err(['reviewers'], 'reviewers must map tier1/tier2/tier3 to lists of reviewer groups');
    else for (const [k, v] of Object.entries(raw.reviewers)) {
      if (!['tier1', 'tier2', 'tier3'].includes(k)) { err(['reviewers', k], `reviewers.${k}: use tier1, tier2 or tier3`); continue; }
      if (!Array.isArray(v)) { err(['reviewers', k], `reviewers.${k} must be a list`); continue; }
      cfg.reviewers[k] = v.map(String);
    }
  }

  // experts: path glob -> reviewer group that must review when touched.
  cfg.experts = [];
  if (raw.experts != null && !Array.isArray(raw.experts)) err(['experts'], 'experts must be a list of {path, group}');
  else (raw.experts || []).forEach((e, i) => {
    if (!e || typeof e.path !== 'string' || typeof e.group !== 'string') return err(['experts', i], `experts[${i}] needs "path" and "group"`);
    try { picomatch.makeRe(e.path); cfg.experts.push({ path: e.path, group: e.group }); } catch (x) { err(['experts', i, 'path'], `experts[${i}].path is not a valid glob`); }
  });

  // force_tier: content signals in added lines that force a minimum tier.
  cfg.force_tier = [];
  if (raw.force_tier != null && !Array.isArray(raw.force_tier)) err(['force_tier'], 'force_tier must be a list of {pattern, tier, label}');
  else (raw.force_tier || []).forEach((s, i) => {
    if (!s || typeof s.pattern !== 'string') return err(['force_tier', i], `force_tier[${i}] needs a "pattern"`);
    if (![2, 3].includes(s.tier)) return err(['force_tier', i, 'tier'], `force_tier[${i}].tier must be 2 or 3`);
    let re; try { re = new RegExp(s.pattern, 'i'); } catch (x) { return err(['force_tier', i, 'pattern'], `force_tier[${i}].pattern is not a valid regex: ${x.message}`); }
    cfg.force_tier.push({ pattern: s.pattern, re, tier: s.tier, label: String(s.label || s.pattern) });
  });

  cfg.github_reviewers = Array.isArray(raw.github_reviewers) ? raw.github_reviewers.map(String) : [];

  return { cfg: errors.length ? null : cfg, errors, warnings };
}

export function parseTiers(text) {
  const { cfg, errors } = validateTiers(text);
  if (!cfg) throw new Error(errors.map(e => (e.line ? `line ${e.line}: ` : '') + e.message).join('; '));
  return cfg;
}

export function loadTiers() { return parseTiers(loadTiersText()); }

export function saveTiersText(text) {
  parseTiers(text); // validate before writing
  fs.writeFileSync(TIERS_PATH, text);
}

// Returns {tier, glob} for one file path. Highest tier wins.
export function tierForPath(p, cfg) {
  for (const t of [3, 2, 1]) {
    for (const g of cfg[`tier${t}`]) {
      if (picomatch.isMatch(p, g, { dot: true })) return { tier: t, glob: g };
    }
  }
  return { tier: cfg.default_tier, glob: null };
}

export function expertsFor(p, cfg) {
  return cfg.experts.filter(e => picomatch.isMatch(p, e.path, { dot: true })).map(e => e.group);
}
