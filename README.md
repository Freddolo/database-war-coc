# CoC War Atlas — Snowball War Database & BD Meta Analyzer

Piattaforma automatica per raccogliere le War normali di Clash of Clans (escluse amichevoli e CWL) tramite effetto **Snowball** e **Scheduler Event-Driven**, calcolare una classifica **Strict Win Rate** in cui **i pareggi (incluso 100%-100%) valgono come sconfitta**, e scoprire statisticamente **quali Breakdown (BD) e composizioni di TH vincono di più**.

## Funzionalità principali
- **Motore Snowball automatico**: parte dalle classifiche Globali e Nazionali (`/locations/*/rankings/clans`), legge fino a 50 avversari a chiamata da `/warlog` e scopre continuamente nuovi clan con log pubblico.
- **Scheduler intelligente (cadenza 2h + snapshot esatti)**:
  - Clan fermi (`notInWar`): ricontrollati ogni 2 ore (con backoff adattivo se inattivi a lungo).
  - Clan in preparazione/war: aggiornati massimo ogni 2h e fotografati a **`startTime + 5m`** (BD definitivo) e **`endTime + 2m`** (esito finale prima della war successiva).
- **Filtro anti-Amichevoli & anti-CWL**: esclude `attacksPerMember != 2`, `battleModifier != NONE`, preparazioni/battaglie fuori standard (23h/24h) e riconcilia con `/warlog`.
- **Regola Strict Win Rate**: solo chi vince per stelle o % distruzione ottiene `is_strict_win = 1`. Qualsiasi pareggio (anche **100% vs 100%**) viene contato come sconfitta (`0`). Ordinamento tramite **Wilson Score Lower Bound** per premiare win-rate alto *e* campione solido.
- **BD & Lineup Meta Analyzer**: analizza ogni firma di Breakdown (es. `TH17:6 | TH16:6 | TH15:3`), TH spread, `3★ Hit Rate` e `Defense Hold %`.
- **Export CSV & Webhook Discord**: esportazione classifica in 1 clic e notifiche automatiche Discord a fine war (`DISCORD_WEBHOOK_URL`).

## Avvio rapido (Windows / Linux / VPS)

1. **Configura le API Key Supercell** (opzionale per provare l'anteprima demo, obbligatoria per i dati reali):
   - Copia `.env.example` in `.env`
   - Crea una o più chiavi su [developer.clashofclans.com](https://developer.clashofclans.com/) legate al tuo IP statico (consigliata una piccola VPS 24/7) e inseriscile in `COC_API_KEYS=token1,token2`.
2. **Avvia tutto (Crawler + Database SQLite + Dashboard Web)**:
   ```bash
   npm start
   ```
   Oppure su Windows fai doppio clic su `start.bat`.
3. Apri **`http://localhost:3000`**.

> Se avvii senza `COC_API_KEYS`, l'app carica automaticamente un **dataset Demo** per farti esplorare subito tabella, filtri e BD Analyzer. Appena inserisci una API Key reale e avvii, i dati demo vengono puliti automaticamente.

## Comandi disponibili
- `npm start`: avvia insieme il Crawler Snowball e la Web Dashboard (`http://localhost:3000`).
- `npm run crawler`: avvia solo il daemon di raccolta dati.
- `npm run web`: avvia solo la dashboard web.
- `npm test`: esegue i test automatici su classificatore war, database e API.

## Scalare su PostgreSQL / Supabase
Quando superi centinaia di migliaia di war, trovi già pronto lo schema PostgreSQL completo con vista `v_strict_clan_leaderboard` in [db/postgres_schema.sql](./db/postgres_schema.sql).
