import { normalizeTag } from './war-classifier.mjs';

const BASE_URL = 'https://api.clashofclans.com/v1';

function encodeTag(tag) {
  return encodeURIComponent(normalizeTag(tag));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class CocApiError extends Error {
  constructor(status, message, reason = '') {
    super(message);
    this.name = 'CocApiError';
    this.status = status;
    this.reason = reason;
  }
}

export class CocClient {
  constructor(apiKeys = [], { rateLimitRps = 8 } = {}) {
    this.apiKeys = apiKeys.filter(Boolean);
    this.rateLimitRps = Math.max(1, rateLimitRps);
    this.keyIndex = 0;
    this.minIntervalMs = Math.ceil(1000 / (this.rateLimitRps * Math.max(1, this.apiKeys.length)));
    this.lastRequestAt = 0;
    this.rateGate = Promise.resolve();
  }

  hasKeys() {
    return this.apiKeys.length > 0;
  }

  nextToken() {
    if (!this.apiKeys.length) return null;
    const token = this.apiKeys[this.keyIndex % this.apiKeys.length];
    this.keyIndex = (this.keyIndex + 1) % this.apiKeys.length;
    return token;
  }

  async waitRateSlot() {
    const prev = this.rateGate;
    let release;
    this.rateGate = new Promise((res) => {
      release = res;
    });
    await prev;
    try {
      const now = Date.now();
      const elapsed = now - this.lastRequestAt;
      if (elapsed < this.minIntervalMs) {
        await sleep(this.minIntervalMs - elapsed);
      }
      this.lastRequestAt = Date.now();
    } finally {
      release();
    }
  }

  async request(endpoint, retries = 3) {
    if (!this.hasKeys()) {
      throw new CocApiError(401, 'No COC_API_KEYS configured');
    }

    for (let attempt = 0; attempt <= retries; attempt += 1) {
      await this.waitRateSlot();
      const token = this.nextToken();
      const res = await fetch(`${BASE_URL}${endpoint}`, {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
        },
      });

      if (res.ok) {
        return res.json();
      }

      let body = {};
      try {
        body = await res.json();
      } catch {
        // ignore non-json error body
      }

      if (res.status === 429 && attempt < retries) {
        const backoff = 1000 * 2 ** attempt;
        await sleep(backoff);
        continue;
      }

      if (res.status === 503 && attempt < retries) {
        await sleep(5000);
        continue;
      }

      throw new CocApiError(
        res.status,
        body.message || `Supercell API HTTP ${res.status}`,
        body.reason || ''
      );
    }
    throw new CocApiError(429, 'Exceeded retries on Supercell API');
  }

  getClan(clanTag) {
    return this.request(`/clans/${encodeTag(clanTag)}`);
  }

  getCurrentWar(clanTag) {
    return this.request(`/clans/${encodeTag(clanTag)}/currentwar`);
  }

  getWarLog(clanTag, limit = 50) {
    return this.request(`/clans/${encodeTag(clanTag)}/warlog?limit=${limit}`);
  }

  getLocations() {
    return this.request('/locations');
  }

  getClanRankings(locationId = 'global', limit = 50) {
    return this.request(`/locations/${encodeURIComponent(String(locationId))}/rankings/clans?limit=${limit}`);
  }

  searchClans({
    name = '',
    locationId = null,
    warFrequency = '',
    minMembers = null,
    maxMembers = null,
    minClanLevel = null,
    limit = 50,
  } = {}) {
    const params = new URLSearchParams({ limit: String(limit) });
    if (name) params.set('name', name);
    if (locationId) params.set('locationId', String(locationId));
    if (warFrequency) params.set('warFrequency', warFrequency);
    if (minMembers) params.set('minMembers', String(minMembers));
    if (maxMembers) params.set('maxMembers', String(maxMembers));
    if (minClanLevel) params.set('minClanLevel', String(minClanLevel));
    return this.request(`/clans?${params.toString()}`);
  }

  getPlayer(playerTag) {
    return this.request(`/players/${encodeTag(playerTag)}`);
  }
}
