// The gate: hard rules first, model second, safety overrides last.
import { runHardRules } from './rules.js';
import { classify } from './model.js';

export function decide(hard, model) {
  const reasons = [];
  let tier;
  if (hard.forceHuman) {
    tier = 3;
    reasons.push(`Hard rule (${hard.causes[0]?.rule || 'protected-paths'}): tier 3, so the model was bypassed.`);
    return { tier, reasons, modelUsed: false };
  }
  let modelTier;
  if (!model || !model.ok) {
    modelTier = 2;
    reasons.push(`Model unavailable (${model?.error || 'no result'}): fell back to human review.`);
  } else {
    const verified = model.evidence.filter(e => e.verified);
    if (model.tier >= 2 && verified.length === 0) {
      modelTier = 2;
      reasons.push(`Model said tier ${model.tier} but quoted no verbatim diff evidence: not trusted, kept for human review.`);
    } else {
      modelTier = model.tier;
      reasons.push(`Model classified tier ${model.tier}: ${model.reason}`);
    }
  }
  tier = Math.max(hard.floor, modelTier);
  if (hard.floor > modelTier) reasons.push(`Hard rules set a floor of tier ${hard.floor}.`);
  if (model?.ok && modelTier > hard.pathTier) reasons.push(`Model escalated above the path tier (${hard.pathTier} → ${modelTier}).`);
  if (tier === 1 && hard.untrustedBlock) {
    tier = 2;
    reasons.push('Untrusted / first-time author: never auto-approved, raised to tier 2.');
  }
  return { tier, reasons, modelUsed: true };
}

export function planActions(tier) {
  if (tier === 1) return { type: 'auto-merge', label: 'Open PR + auto-merge when CI passes' };
  if (tier === 2) return { type: 'request-review', label: 'Open PR + request reviewers (no auto-merge)' };
  return { type: 'human-only', label: 'Open PR + flag human-only (auto-merge off)' };
}

export function diffOf(pr) {
  if (pr.diff) return pr.diff;
  return (pr.files || []).map(f => `diff --git a/${f.path} b/${f.path}\n--- a/${f.path}\n+++ b/${f.path}\n${f.patch || ''}`).join('\n');
}

// Full evaluation. cachedModel lets re-evaluation skip a model call.
export async function evaluate(pr, cfg, { backend, cachedModel } = {}) {
  const hard = runHardRules(pr, cfg);
  const diff = diffOf(pr);
  let model = null;
  if (!hard.forceHuman) model = cachedModel || await classify(pr, diff, { backend });
  else if (cachedModel) model = { ...cachedModel, skipped: true };
  const decision = decide(hard, model);
  return { hard, model, decision, plan: planActions(decision.tier), diff };
}
