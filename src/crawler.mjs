import { sendWarReportWebhook } from '../bot/discord-webhook.mjs';
import { CocApiError } from './coc-client.mjs';

function addMinutesIso(baseMs, minutes) {
  return new Date(baseMs + minutes * 60 * 1000).toISOString();
}

export class SnowballCrawler {
  constructor(db, client, config) {
    this.db = db;
    this.client = client;
    this.config = config;
    this.running = false;
    this.timer = null;
    this.inFlight = false;
    this.status = {
      state: 'idle',
      lastCycleAt: null,
      processedCount: 0,
      discoveredCount: 0,
      lastError: null,
    };
  }

  getStatus() {
    return {
      ...this.status,
      hasApiKeys: this.client.hasKeys(),
      running: this.running,
    };
  }

  async seedFromRankings() {
    if (!this.client.hasKeys() || this.db.isSnowballCapReached()) return 0;

    let added = 0;
    const enqueueSearchItems = (items = [], sourceLabel = 'search', publicOnly = false) => {
      for (const item of items) {
        if (publicOnly && item.isWarLogPublic === false) continue;
        if (
          this.db.enqueueClan(item.tag, {
            name: item.name,
            clanLevel: item.clanLevel,
            locationId: item.location?.id ?? null,
            locationName: item.location?.name || '',
            warFrequency: item.warFrequency || 'unknown',
            isWarLogPublic: item.isWarLogPublic !== false,
            members: item.members,
            badgeUrl: item.badgeUrls?.small || '',
            discoveredFrom: sourceLabel,
            discoveryDepth: 0,
          })
        ) {
          added += 1;
        }
      }
    };

    try {
      // 1. Global & Regional Trophy Rankings (top max-TH clans)
      const globalRank = await this.client.getClanRankings('global', 50);
      enqueueSearchItems(globalRank.items || [], 'global_rankings', false);

      const locationsRes = await this.client.getLocations();
      const countryCodes = new Set(['IT', 'US', 'DE', 'JP', 'BR', 'IN', 'ID', 'PH', 'GB', 'FR', 'ES', 'TR']);
      const targetLocs = (locationsRes.items || [])
        .filter((loc) => loc.isCountry && countryCodes.has(loc.countryCode))
        .slice(0, 10);

      for (const loc of targetLocs) {
        try {
          const rank = await this.client.getClanRankings(loc.id, 25);
          enqueueSearchItems(rank.items || [], `ranking_${loc.countryCode}`, false);
        } catch {
          // continue seeding other regions
        }
      }

      // 2. Multi-BD Stratified Search (captures 10v10, 15v15, 20v20, 30v30, 50v50 & mixed TH clans)
      const brackets = [
        { minMembers: 10, maxMembers: 20, minClanLevel: 2, warFrequency: 'always', name: 'war' },
        { minMembers: 10, maxMembers: 25, minClanLevel: 5, warFrequency: 'always', name: 'ita' },
        { minMembers: 15, maxMembers: 35, minClanLevel: 5, warFrequency: 'always', name: 'pro' },
        { minMembers: 20, maxMembers: 45, minClanLevel: 10, warFrequency: 'always', name: 'win' },
        { minMembers: 30, maxMembers: 50, minClanLevel: 12, warFrequency: 'always', name: 'king' },
        { minMembers: 10, maxMembers: 50, minClanLevel: 3, warFrequency: 'moreThanOncePerWeek', name: 'clan' },
      ];

      for (const br of brackets) {
        try {
          const res = await this.client.searchClans({ ...br, limit: 40 });
          enqueueSearchItems(res.items || [], `multi_bd_${br.name}`, true);
        } catch {
          // continue other brackets
        }
      }

      for (const loc of targetLocs.slice(0, 5)) {
        try {
          const res = await this.client.searchClans({
            locationId: loc.id,
            warFrequency: 'always',
            minMembers: 12,
            maxMembers: 45,
            minClanLevel: 4,
            limit: 40,
          });
          enqueueSearchItems(res.items || [], `loc_war_${loc.countryCode}`, true);
        } catch {
          // continue
        }
      }

      this.status.discoveredCount += added;
      if (added > 0) {
        const msg = `Multi-BD Seed: aggiunti ${added} clan eterogenei (tutti i tagli e livelli TH).`;
        this.db.logEvent('info', msg);
        console.log(`[Snowball] ${msg}`);
      }
    } catch (err) {
      this.status.lastError = err.message;
      this.db.logEvent('error', `Seed fallito: ${err.message}`);
      console.error(`[Snowball ERRORE] Seed fallito: ${err.message}`);
    }

    return added;
  }

  async processClan(clanRow) {
    const tag = clanRow.tag;
    const nowMs = Date.now();
    let isPublic = clanRow.is_war_log_public === 1;
    let warlogChecked = false;

    try {
      // 1. Refresh clan profile if empty or >24h old
      const profileStale =
        !clanRow.name ||
        !clanRow.last_checked_at ||
        nowMs - new Date(clanRow.last_checked_at).getTime() > 24 * 3600 * 1000;

      if (profileStale) {
        const profile = await this.client.getClan(tag);
        this.db.upsertClanProfile(profile, clanRow.discovered_from || 'api', clanRow.discovery_depth || 0);
        isPublic = profile.isWarLogPublic !== false;
      }

      // 2. Snowball via /warlog (up to 50 opponents in 1 call!) if public and stale (>6h)
      const warlogStale =
        !clanRow.last_warlog_at || nowMs - new Date(clanRow.last_warlog_at).getTime() > 6 * 3600 * 1000;

      if (isPublic && warlogStale) {
        try {
          const logRes = await this.client.getWarLog(tag, 50);
          const { discovered, verified } = this.db.reconcileWarlogEntries(
            tag,
            logRes.items || [],
            clanRow.discovery_depth || 0
          );
          warlogChecked = true;
          this.status.discoveredCount += discovered;
          if (discovered > 0 || verified > 0) {
            this.db.logEvent(
              'info',
              `Snowball ${tag}: +${discovered} nuovi clan scoperti dal warlog, ${verified} war verificate.`
            );
          }
        } catch (err) {
          if (err instanceof CocApiError && err.status === 403) {
            isPublic = false;
          } else {
            throw err;
          }
        }
      }

      // 3. Check /currentwar (only if public)
      if (!isPublic) {
        this.db.scheduleClanNextCheck(tag, {
          nextCheckAt: addMinutesIso(nowMs, 24 * 60),
          warState: 'private',
          isWarLogPublic: false,
          warlogChecked,
        });
        return;
      }

      let warPayload;
      try {
        warPayload = await this.client.getCurrentWar(tag);
      } catch (err) {
        if (err instanceof CocApiError && err.status === 403) {
          this.db.scheduleClanNextCheck(tag, {
            nextCheckAt: addMinutesIso(nowMs, 24 * 60),
            warState: 'private',
            isWarLogPublic: false,
            warlogChecked,
          });
          return;
        }
        throw err;
      }

      const warState = warPayload?.state || 'notInWar';
      if (warState === 'notInWar') {
        const idleCount = Number(clanRow.consecutive_idle || 0) + 1;
        const waitMinutes =
          idleCount >= 6
            ? 12 * 60
            : idleCount >= 3
              ? 6 * 60
              : this.config.idleRefreshMinutes;
        this.db.scheduleClanNextCheck(tag, {
          nextCheckAt: addMinutesIso(nowMs, waitMinutes),
          warState: 'notInWar',
          isWarLogPublic: true,
          warlogChecked,
          resetIdle: false,
        });
        return;
      }

      // Persist war + both sides + member rosters
      const previouslyEnded = this.db.db
        .prepare("SELECT state FROM wars WHERE war_uid = (SELECT war_uid FROM war_sides WHERE clan_tag = ? ORDER BY rowid DESC LIMIT 1)")
        .get(tag);

      const saved = this.db.upsertWarFromPayload(warPayload, {
        sourceDepth: clanRow.discovery_depth || 0,
      });

      if (saved) {
        this.status.discoveredCount += saved.newlyDiscovered;
      }

      // Compute smart next check time
      let nextCheckAt = addMinutesIso(nowMs, this.config.idleRefreshMinutes);

      if (warState === 'preparation' && saved?.startIso) {
        const startPlus5m = new Date(saved.startIso).getTime() + 5 * 60 * 1000;
        const maxWait = nowMs + this.config.inWarRefreshMinutes * 60 * 1000;
        nextCheckAt = new Date(Math.max(nowMs + 5 * 60 * 1000, Math.min(startPlus5m, maxWait))).toISOString();
      } else if (warState === 'inWar' && saved?.endIso) {
        const endPlus2m = new Date(saved.endIso).getTime() + 2 * 60 * 1000;
        const maxWait = nowMs + this.config.inWarRefreshMinutes * 60 * 1000;
        nextCheckAt = new Date(Math.max(nowMs + 5 * 60 * 1000, Math.min(endPlus2m, maxWait))).toISOString();
      } else if (warState === 'warEnded') {
        nextCheckAt = addMinutesIso(nowMs, this.config.idleRefreshMinutes);
        if (
          saved &&
          !saved.skippedExpired &&
          saved.warType === 'regular' &&
          this.config.discordWebhookUrl &&
          previouslyEnded?.state !== 'warEnded'
        ) {
          await sendWarReportWebhook(this.config.discordWebhookUrl, {
            warUid: saved.warUid,
            teamSize: warPayload.teamSize,
            clanName: warPayload.clan?.name || tag,
            clanTag: tag,
            oppName: warPayload.opponent?.name || '',
            oppTag: warPayload.opponent?.tag || '',
            clanStars: warPayload.clan?.stars || 0,
            clanDest: warPayload.clan?.destructionPercentage || 0,
            oppStars: warPayload.opponent?.stars || 0,
            oppDest: warPayload.opponent?.destructionPercentage || 0,
            clanBd: saved.sideABd.bdSignature,
            oppBd: saved.sideBBd.bdSignature,
            rawResult: saved.sideAOutcome.rawResult,
            isPerfectTie: saved.sideAOutcome.isPerfectTie,
          });
        }
      }

      this.db.scheduleClanNextCheck(tag, {
        nextCheckAt,
        warState,
        isWarLogPublic: true,
        warlogChecked,
        resetIdle: true,
      });
    } catch (err) {
      if (err instanceof CocApiError && err.status === 404) {
        this.db.scheduleClanNextCheck(tag, {
          nextCheckAt: addMinutesIso(nowMs, 7 * 24 * 60),
          warState: 'notFound',
        });
        return;
      }

      this.status.lastError = `${tag}: ${err.message}`;
      this.db.logEvent('warn', `Errore su ${tag}: ${err.message}`);
      this.db.scheduleClanNextCheck(tag, {
        nextCheckAt: addMinutesIso(nowMs, 30),
        warState: clanRow.last_war_state || 'unknown',
      });
    } finally {
      this.status.processedCount += 1;
    }
  }

  async runCycle() {
    if (!this.client.hasKeys() || this.inFlight) return { processed: 0 };
    this.inFlight = true;
    this.status.state = 'running';

    try {
      // Clear demo data automatically once real ingestion begins
      if (this.db.getMeta('demo_mode') === 'true') {
        this.db.clearDemoData();
        this.db.logEvent('info', 'Dati demo rimossi automaticamente: avviata raccolta dati live da API Supercell.');
      }

      const realClanCount = this.db.getTrackedClanCount();
      if (realClanCount < 10 && !this.db.isSnowballCapReached()) {
        await this.seedFromRankings();
      }

      const dueClans = this.db.getDueClans(40);
      const workers = [];
      const queue = [...dueClans];
      const concurrency = Math.min(this.config.concurrency, queue.length || 1);

      for (let i = 0; i < concurrency; i += 1) {
        workers.push(
          (async () => {
            while (queue.length > 0) {
              const row = queue.shift();
              if (row) await this.processClan(row);
            }
          })()
        );
      }

      await Promise.all(workers);
      const pruned = this.db.pruneExpiredWars();
      if (pruned > 0) {
        this.db.logEvent('info', `Pulizia rolling 6 mesi: rimosse ${pruned} war più vecchie di ${this.db.retentionDays} giorni.`);
      }
      this.status.lastCycleAt = new Date().toISOString();
      const moreDue = this.db.getDueClans(1).length > 0;
      this.status.state = moreDue ? 'draining_queue' : 'waiting';
      return { processed: dueClans.length, moreDue };
    } finally {
      this.inFlight = false;
      if (!this.running) this.status.state = 'idle';
    }
  }

  start(intervalMs = 30000) {
    if (this.running) return;
    this.running = true;

    const tick = async () => {
      if (!this.running) return;
      const res = await this.runCycle();
      if (this.running) {
        const nextDelay = res?.moreDue ? 500 : intervalMs;
        this.timer = setTimeout(tick, nextDelay);
      }
    };

    if (this.client.hasKeys()) {
      this.db.logEvent('info', 'Motore Snowball avviato con API Key attiva.');
      tick();
    } else {
      this.status.state = 'no_api_key';
      this.db.logEvent('warn', 'In attesa di COC_API_KEYS nel file .env per avviare la raccolta live.');
    }
  }

  stop() {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.status.state = 'idle';
  }
}
