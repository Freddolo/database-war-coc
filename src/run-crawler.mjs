import { CocClient } from './coc-client.mjs';
import { loadConfig } from './config.mjs';
import { SnowballCrawler } from './crawler.mjs';
import { WarDatabase } from './db.mjs';

const config = loadConfig();
const db = new WarDatabase(config.dbPath, {
  retentionDays: config.retentionDays,
  maxSnowballClans: config.maxSnowballClans,
});
db.pruneExpiredWars();
const client = new CocClient(config.apiKeys, { rateLimitRps: config.rateLimitRps });
const crawler = new SnowballCrawler(db, client, config);

if (!client.hasKeys()) {
  console.error('Errore: COC_API_KEYS non configurata in .env');
  process.exit(1);
}

console.log('Crawler Snowball standalone avviato...');
crawler.start(20000);
