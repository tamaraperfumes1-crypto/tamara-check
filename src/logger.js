// Minimal structured logger -> stderr, so stdout stays clean for piped JSON/CSV.
const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
let current = LEVELS[process.env.LOG_LEVEL] ?? LEVELS.info;

export function setLevel(name) {
  if (LEVELS[name]) current = LEVELS[name];
}

function log(level, msg, data) {
  if (LEVELS[level] < current) return;
  const line = { ts: new Date().toISOString(), level, msg, ...(data || {}) };
  process.stderr.write(JSON.stringify(line) + '\n');
}

export const logger = {
  debug: (m, d) => log('debug', m, d),
  info: (m, d) => log('info', m, d),
  warn: (m, d) => log('warn', m, d),
  error: (m, d) => log('error', m, d),
};
