import fs from 'node:fs';
import path from 'node:path';

function loadDotEnv(envPath) {
  if (!fs.existsSync(envPath)) return;
  const raw = fs.readFileSync(envPath, 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIndex = trimmed.indexOf('=');
    if (eqIndex === -1) continue;
    const key = trimmed.slice(0, eqIndex).trim();
    let val = trimmed.slice(eqIndex + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!(key in process.env)) {
      process.env[key] = val;
    }
  }
}

export function loadConfig(cwd = process.cwd()) {
  loadDotEnv(path.join(cwd, '.env'));

  const apiKeys = (process.env.COC_API_KEYS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  return {
    port: Number(process.env.PORT || 3000),
    dbPath: path.resolve(cwd, process.env.DB_PATH || './data/coc_war_atlas.sqlite'),
    apiKeys,
    rateLimitRps: Math.max(1, Number(process.env.RATE_LIMIT_RPS || 8)),
    minWarsForRanking: Math.max(1, Number(process.env.MIN_WARS_FOR_RANKING || 10)),
    inWarRefreshMinutes: Math.max(5, Number(process.env.INWAR_REFRESH_MINUTES || 120)),
    idleRefreshMinutes: Math.max(10, Number(process.env.IDLE_REFRESH_MINUTES || 120)),
    discordWebhookUrl: (process.env.DISCORD_WEBHOOK_URL || '').trim(),
    autoDemoWhenNoKeys: (process.env.AUTO_DEMO_WHEN_NO_KEYS || 'true').toLowerCase() !== 'false',
    concurrency: Math.max(1, Number(process.env.CONCURRENCY || 4)),
    retentionDays: Math.max(1, Number(process.env.RETENTION_DAYS || 180)),
    maxSnowballClans: Math.max(0, Number(process.env.MAX_SNOWBALL_CLANS ?? 25000)),
  };
}
