// Shipwright GitHub Action. Runs on `pull_request` (never pull_request_target).
// PR content is untrusted: rules come from the base branch, invisible unicode is stripped before the
// model sees the diff, and the model's answer only ever maps to one of three fixed tiers.
import fs from 'node:fs';
import { validateTiers } from '../src/tiers.js';
import { evaluate } from '../src/gate.js';
import { reviewersFor, suggestions } from '../src/preflight.js';
import { APP_NAME } from '../src/config.js';

const env = process.env;
const API = env.GITHUB_API_URL || 'https://api.github.com';
const [owner, name] = (env.GITHUB_REPOSITORY || '').split('/');
const MARKER = '<!-- shipwright:tier -->';
const LABELS = {
  1: ['tier-1', '2ea043', `${APP_NAME}: low risk, auto-merge after CI`],
  2: ['tier-2', 'd29922', `${APP_NAME}: AI + human review`],
  3: ['tier-3-human-only', 'cf222e', `${APP_NAME}: human-only review`],
};
const TIER_NAME = { 1: 'Auto-merge after CI', 2: 'AI + human review', 3: 'Human only' };
const warnings = [];
const log = (...a) => console.log(...a);
const warn = (m) => { warnings.push(m); console.log(`::warning::${m}`); };

async function gh(method, path, body, accept = 'application/vnd.github+json') {
  const res = await fetch(path.startsWith('http') ? path : `${API}${path}`, {
    method, body: body ? JSON.stringify(body) : undefined,
    headers: { Authorization: `Bearer ${env.GITHUB_TOKEN}`, Accept: accept, 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'shipwright-action' },
  });
  const text = await res.text();
  if (!res.ok) throw Object.assign(new Error(`${method} ${path} → ${res.status} ${text.slice(0, 200)}`), { status: res.status });
  if (accept.includes('raw')) return text;
  return text ? JSON.parse(text) : null;
}
const try_ = async (label, fn) => { try { return await fn(); } catch (e) { warn(`${label}: ${e.message}`); return null; } };
const graphql = (query, variables) => gh('POST', '/graphql', { query, variables }).then(j => { if (j.errors) throw new Error(j.errors.map(e => e.message).join('; ')); return j.data; });
function setOutput(k, v) { if (env.GITHUB_OUTPUT) fs.appendFileSync(env.GITHUB_OUTPUT, `${k}=${v}\n`); }

async function loadConfig(baseSha) {
  const p = env.SHIP_TIERS_PATH || '.github/shipwright/tiers.yml';
  let text = null, from = `${p} @ base`;
  try { text = await gh('GET', `/repos/${owner}/${name}/contents/${encodeURIComponent(p).replace(/%2F/g, '/')}?ref=${baseSha}`, null, 'application/vnd.github.raw'); }
  catch (e) { if (e.status !== 404) throw e; }
  if (text == null) { text = fs.readFileSync(new URL('../tiers.yml', import.meta.url), 'utf8'); from = 'Shipwright default tiers.yml'; }
  const v = validateTiers(text);
  if (!v.cfg) {
    warn(`${p} on the base branch is invalid (${v.errors.map(e => `line ${e.line}: ${e.message}`).join('; ')}); using Shipwright defaults.`);
    return { cfg: validateTiers(fs.readFileSync(new URL('../tiers.yml', import.meta.url), 'utf8')).cfg, from: 'Shipwright default tiers.yml (base file invalid)' };
  }
  return { cfg: v.cfg, from };
}

async function prFiles(number) {
  const out = [];
  for (let page = 1; page <= 30; page++) {
    const batch = await gh('GET', `/repos/${owner}/${name}/pulls/${number}/files?per_page=100&page=${page}`);
    out.push(...batch);
    if (batch.length < 100) break;
  }
  return out.map(f => ({ path: f.filename, additions: f.additions, deletions: f.deletions, patch: f.patch || '' }));
}

// Markdown-safe inline text from untrusted sources (diff quotes, model reason).
const safe = (s, n = 200) => String(s ?? '').replace(/[\r\n]+/g, ' ').replace(/`/g, "'").replace(/@/g, '@\u200b').replace(/<!--|-->/g, '').slice(0, n);

function commentBody({ tier, ev, cfgFrom, modelNote, reviewers, sugg, runUrl, trusted }) {
  const d = ev.decision, m = ev.model;
  const quotes = (m?.evidence || []).filter(e => e.verified).map(e => `> \`${safe(e.quote, 160)}\``).join('\n');
  const grouped = new Map();
  for (const c of ev.hard.causes) { const k = `${c.rule}|${c.tier}`; if (!grouped.has(k)) grouped.set(k, { ...c, details: [] }); grouped.get(k).details.push(c.detail); }
  const rules = grouped.size ? [...grouped.values()].slice(0, 8).map(c => `- **${safe(c.rule)}** (tier ${c.tier}): ${c.details.slice(0, 3).map(d => `\`${safe(d, 120)}\``).join(', ')}${c.details.length > 3 ? ` and ${c.details.length - 3} more` : ''}`).join('\n') : '- none (every file matched a tier 1 glob)';
  return [MARKER,
    `### ${['', '🟢', '🟡', '🔴'][tier]} ${APP_NAME}: Tier ${tier} · ${TIER_NAME[tier]}`,
    '',
    d.reasons.map(r => `- ${safe(r, 300)}`).join('\n'),
    quotes ? `\n**Evidence quoted from the diff** (checked verbatim):\n${quotes}` : '',
    `\n**Hard rules fired**\n${rules}`,
    reviewers.length ? `\n**Who should review:** ${reviewers.map(g => `\`${safe(g.group)}\``).join(', ')}` : '',
    sugg.filter(s => s.kind === 'split').map(s => `\n💡 ${safe(s.text, 400)}`).join(''),
    modelNote ? `\n> [!NOTE]\n> ${modelNote}` : '',
    m?.strippedChars ? `\n> [!WARNING]\n> Removed ${m.strippedChars} invisible unicode character(s) from the diff before the model saw it.` : '',
    !trusted ? `\n> [!NOTE]\n> Author is not in \`trusted_authors\` (or the PR comes from a fork), so this PR never auto-merges.` : '',
    warnings.length ? `\n<details><summary>Action warnings</summary>\n\n${warnings.map(w => `- ${safe(w, 300)}`).join('\n')}\n</details>` : '',
    `\n<sub>Rules: ${safe(cfgFrom)} · Model: ${m && !m.skipped ? safe(`${m.backend}${m.ok ? '' : ' (failed)'}`) : 'not called'} · [run](${runUrl})</sub>`,
  ].filter(Boolean).join('\n');
}

async function main() {
  const event = JSON.parse(fs.readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
  const p = event.pull_request;
  if (!p) { log('Not a pull_request event; nothing to do.'); return; }
  const runUrl = `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`;
  const statusUrl = `/repos/${owner}/${name}/statuses/${p.head.sha}`;
  await try_('status pending', () => gh('POST', statusUrl, { state: 'pending', context: 'shipwright/tier', description: 'Classifying…', target_url: runUrl }));

  const { cfg, from: cfgFrom } = await loadConfig(p.base.sha);
  const fork = p.head.repo?.full_name !== env.GITHUB_REPOSITORY;
  const files = await prFiles(p.number);
  const author = fork ? `${p.user.login} (fork)` : p.user.login; // a fork PR never matches trusted_authors
  const trusted = !fork && cfg.trusted_authors.includes(p.user.login);
  const pr = { title: p.title, author, branch: p.head.ref, files };

  let modelNote = '', cachedModel;
  if (!env.FIREWORKS_API_KEY) {
    modelNote = fork ? 'Fork PR: secrets are not available, so only hard rules ran. A human must review.' : 'No `FIREWORKS_API_KEY` secret: only hard rules ran. A human must review.';
    cachedModel = { ok: false, backend: 'none', error: 'no model key (hard rules only)', evidence: [] };
  }
  const ev = await evaluate(pr, cfg, { backend: 'fireworks', cachedModel });
  if (ev.model && !ev.model.ok && env.FIREWORKS_API_KEY) modelNote = `Model call failed (${safe(ev.model.error, 160)}), so this fell back to human review.`;
  const tier = ev.decision.tier;
  log(`Tier ${tier}: ${ev.decision.reasons.join(' | ')}`);
  setOutput('tier', tier);

  // Labels: exactly one tier label.
  const [lname, color, desc] = LABELS[tier];
  await try_('create label', () => gh('POST', `/repos/${owner}/${name}/labels`, { name: lname, color, description: desc }).catch(e => { if (e.status !== 422) throw e; }));
  for (const other of Object.values(LABELS).map(l => l[0]).filter(l => l !== lname)) {
    await gh('DELETE', `/repos/${owner}/${name}/issues/${p.number}/labels/${encodeURIComponent(other)}`).catch(e => { if (e.status !== 404) warn(`remove label ${other}: ${e.message}`); });
  }
  await try_('add label', () => gh('POST', `/repos/${owner}/${name}/issues/${p.number}/labels`, { labels: [lname] }));

  // Auto-merge only for Tier 1, only if the repo allows it; otherwise make sure it is off.
  let mergeNote = '';
  if (tier === 1 && env.SHIP_AUTO_MERGE !== 'false') {
    const r = await try_('read repo settings', () => gh('GET', `/repos/${owner}/${name}`));
    if (r?.allow_auto_merge) {
      const ok = await try_('enable auto-merge', () => graphql('mutation($id:ID!){enablePullRequestAutoMerge(input:{pullRequestId:$id,mergeMethod:SQUASH}){clientMutationId}}', { id: p.node_id }));
      mergeNote = ok ? 'Auto-merge is on: GitHub merges this once required checks pass.' : '';
    } else warn('Repo does not allow auto-merge; Tier 1 PR left for a normal merge.');
  } else if (p.auto_merge) {
    await try_('disable auto-merge', () => graphql('mutation($id:ID!){disablePullRequestAutoMerge(input:{pullRequestId:$id}){clientMutationId}}', { id: p.node_id }));
  }

  const body = commentBody({ tier, ev, cfgFrom, modelNote: [modelNote, mergeNote].filter(Boolean).join(' '), reviewers: reviewersFor(ev.hard, tier, cfg), sugg: suggestions(pr, cfg, tier), runUrl, trusted });
  await try_('comment', async () => {
    const comments = await gh('GET', `/repos/${owner}/${name}/issues/${p.number}/comments?per_page=100`);
    const mine = comments.find(c => c.user?.type === 'Bot' && c.body?.startsWith(MARKER));
    if (mine) await gh('PATCH', `/repos/${owner}/${name}/issues/comments/${mine.id}`, { body });
    else await gh('POST', `/repos/${owner}/${name}/issues/${p.number}/comments`, { body });
  });

  await gh('POST', statusUrl, { state: 'success', context: 'shipwright/tier', description: `Tier ${tier}: ${TIER_NAME[tier]}${ev.model?.ok ? '' : ' (hard rules only)'}`.slice(0, 140), target_url: runUrl });
}

main().catch(async (e) => {
  console.log(`::error::${e.message}`);
  // Fail closed: an error status blocks merging when shipwright/tier is a required check.
  try {
    const p = JSON.parse(fs.readFileSync(env.GITHUB_EVENT_PATH, 'utf8')).pull_request;
    if (p) await gh('POST', `/repos/${owner}/${name}/statuses/${p.head.sha}`, { state: 'error', context: 'shipwright/tier', description: 'Shipwright failed; needs human review', target_url: `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}` });
  } catch {}
  process.exit(1);
});
