import { CocClient } from './coc-client.mjs';
import { loadConfig } from './config.mjs';
import { WarDatabase } from './db.mjs';
import { seedDemoDatabase } from './demo-seeder.mjs';
import { createAppServer } from './web-server.mjs';

const config = loadConfig();
const db = new WarDatabase(config.dbPath, {
  retentionDays: config.retentionDays,
  maxSnowballClans: config.maxSnowballClans,
});
db.pruneExpiredWars();
const client = new CocClient(config.apiKeys, { rateLimitRps: config.rateLimitRps });

if (!client.hasKeys() && config.autoDemoWhenNoKeys) {
  seedDemoDatabase(db, { force: false });
}

const server = createAppServer({ db, crawler: null, config });
server.listen(config.port, () => {
  console.log(`Web Dashboard attiva su http://localhost:${config.port}`);
});
