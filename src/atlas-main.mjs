import { CocClient } from './coc-client.mjs';
import { loadConfig } from './config.mjs';
import { SnowballCrawler } from './crawler.mjs';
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
const crawler = new SnowballCrawler(db, client, config);

if (client.hasKeys()) {
  if (db.getMeta('demo_mode') === 'true') {
    db.clearDemoData();
    db.logEvent('info', 'Dati demo rimossi automaticamente: modalità LIVE attiva.');
  }
} else if (config.autoDemoWhenNoKeys) {
  seedDemoDatabase(db, { force: false });
}

const server = createAppServer({ db, crawler, config });

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`\n[ERRORE] La porta ${config.port} e' gia' occupata da un'altra finestra. Chiudi la vecchia finestra e riprova.\n`);
  } else {
    console.error('\n[ERRORE SERVER]', err.message);
  }
  process.exit(1);
});

server.listen(config.port, () => {
  console.log(`\n=== CoC War Atlas avviato ===`);
  console.log(`Dashboard & API : http://localhost:${config.port}`);
  console.log(`Database SQLite : ${config.dbPath}`);
  console.log(`Modalita'       : ${client.hasKeys() ? 'LIVE SUPERCELL API' : 'DEMO PREVIEW (aggiungi COC_API_KEYS in .env per dati reali)'}\n`);
  crawler.start(30000);
});

function shutdown() {
  crawler.stop();
  server.close(() => {
    db.close();
    process.exit(0);
  });
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
