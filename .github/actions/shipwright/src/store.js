import fs from 'node:fs';
import path from 'node:path';

export const DATA_PATH = path.resolve(process.env.SHIP_DATA || new URL('../data/results.json', import.meta.url).pathname);

export function load() {
  try { return JSON.parse(fs.readFileSync(DATA_PATH, 'utf8')); } catch { return { runs: [] }; }
}
export function save(db) {
  fs.mkdirSync(path.dirname(DATA_PATH), { recursive: true });
  const tmp = DATA_PATH + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
  fs.renameSync(tmp, DATA_PATH);
}
export function upsert(run) {
  const db = load();
  const i = db.runs.findIndex(r => r.id === run.id);
  if (i >= 0) db.runs[i] = { ...db.runs[i], ...run }; else db.runs.unshift(run);
  save(db);
  return run;
}
