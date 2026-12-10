// Single place for the product name. Rename here and everything follows.
export const APP_NAME = 'Shipwright';
export const APP_TAGLINE = 'Tiered PR Gate';

export const DEFAULTS = {
  port: Number(process.env.SHIP_PORT || 4747),
  preflightRepoDir: process.env.SHIP_PREFLIGHT_DIR || new URL('../../shipwright-gate-demo', import.meta.url).pathname,
  // Default 'fireworks' (API, key only from env FIREWORKS_API_KEY). Local fallback: 'claude' (`claude -p`).
  // With no key and no explicit backend, local runs use claude -p; the GitHub Action uses hard rules only.
  backend: process.env.SHIP_MODEL_BACKEND || (process.env.FIREWORKS_API_KEY ? 'fireworks' : 'claude'),
  // GLM 5.3: current Fireworks serverless model with JSON-schema structured output. Override with FIREWORKS_MODEL.
  fireworksModel: process.env.FIREWORKS_MODEL || 'accounts/fireworks/models/glm-5p3',
  baseBranch: process.env.SHIP_BASE || 'main',
  // Minutes of human review a Tier-1 auto-merge saves (dashboard estimate).
  minutesSavedPerAutoMerge: 25,
  minutesSavedPerTriage: 5,
};

// Safety: Shipwright only ever writes (push, PR, label, merge) to these repos.
export const ALLOWED_REPOS = (process.env.SHIP_ALLOWED_REPOS || 'Evie-Chen/shipwright-gate-demo').split(',').map(s => s.trim()).filter(Boolean);
