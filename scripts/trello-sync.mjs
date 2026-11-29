// Sync open Trello Bid Pipeline lists onto Command Center deal stages.
//
// Action logs for this repository are public. This script logs counts and
// stage transitions by deal id only. It never prints names, values, notes,
// emails, tokens, or the password.

import { pathToFileURL } from 'node:url';

// Same public project values as index.html. Not secrets.
export const SUPABASE_URL = 'https://gppskzsoxprwqymfcjtu.supabase.co';
export const SUPABASE_KEY = 'sb_publishable_rrCuKe-DfCoz5A05yJ-dFA_BT4QpXKa';
export const BOARD_ID = 'uuUJprLL';

// Stored stage strings from index.html PIPELINE_STAGES / PRODUCTION_STAGES.
// stageLabel() is display-only and is not what deals.stage holds.
const PIPELINE_STAGES = ['Prospect', 'Qualified', 'Proposal', 'Negotiation', 'Closed Won', 'Closed Lost'];
const PRODUCTION_STAGES = ['New Contracts', 'Planning', 'Execution', 'Delivery', 'Completed/Invoiced', 'Paid/Closed'];
const KNOWN_STAGES = new Set([...PIPELINE_STAGES, ...PRODUCTION_STAGES]);
const HOLD_STAGE = 'New Contracts';
const SAFE_ID = /^[A-Za-z0-9_-]{1,200}$/;

// Case-insensitive phrase match. Longer phrases are listed first only for reading.
// A list whose name contains phrases for two different stages is not mapped.
const LIST_STAGE_RULES = [
  ['proposal in progress', 'Proposal'],
  ['new to review', 'Prospect'],
  ['final review', 'Negotiation'],
  ['lost bids', 'Closed Lost'],
  ['go bid', 'Qualified'],
  ['submitted', 'Negotiation'],
];

const REQUIRED_ENV = ['TRELLO_KEY', 'TRELLO_TOKEN', 'SYNC_EMAIL', 'SYNC_PASSWORD'];

export function createSafeLogger(rawLog) {
  const secrets = [];
  return {
    mask(value) {
      if (typeof value !== 'string' || value.length === 0) return;
      secrets.push(value);
      // Encode workflow-command characters so a secret cannot break the log line.
      const encoded = value.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
      rawLog(`::add-mask::${encoded}`);
    },
    log(line) {
      let out = String(line);
      if (!out.startsWith('::add-mask::')) {
        for (const secret of secrets) {
          if (secret.length >= 8 && out.includes(secret)) out = out.split(secret).join('***');
          else if (secret.includes('@') && secret.length >= 5 && out.includes(secret)) out = out.split(secret).join('***');
        }
      }
      rawLog(out);
    },
  };
}

export function stageForListName(name) {
  const normalized = String(name ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
  if (!normalized) return null;
  const stages = new Set();
  for (const [phrase, stage] of LIST_STAGE_RULES) {
    if (normalized.includes(phrase)) stages.add(stage);
  }
  if (stages.size !== 1) return null;
  return [...stages][0];
}

export function normalizeTitle(value) {
  return String(value ?? '').trim().toLowerCase();
}

export function shortLinkFromUrl(url) {
  const match = String(url ?? '').match(/trello\.com\/c\/([A-Za-z0-9]+)/i);
  return match ? match[1] : '';
}

export function cardShortLink(card) {
  if (!card || typeof card !== 'object') return '';
  const direct = typeof card.shortLink === 'string' ? card.shortLink.trim() : '';
  if (direct) return direct;
  return shortLinkFromUrl(card.shortUrl) || shortLinkFromUrl(card.url);
}

// Closed Won is not stored as that string once the app promotes the job.
// saveDeal / moveCard set board production, stage New Contracts, and won_hold.
// won_hold stays true until the job reaches Delivery, and the Pipeline Closed Won
// column keeps showing those rows.
export function isProtectedDeal(deal) {
  if (!deal) return false;
  if (deal.won_hold === true) return true;
  const stage = String(deal.stage ?? '').trim();
  if (stage === 'Closed Won') return true;
  const board = String(deal.board ?? '').trim().toLowerCase();
  if (board === 'production' && stage === HOLD_STAGE) return true;
  return false;
}

export function slimDeal(row) {
  if (!row || typeof row !== 'object') return null;
  const id = typeof row.id === 'string' ? row.id : '';
  if (!SAFE_ID.test(id)) return null;
  let trelloUrl = '';
  if (typeof row.trelloUrl === 'string') trelloUrl = row.trelloUrl;
  else if (row.extra && typeof row.extra === 'object' && !Array.isArray(row.extra) && typeof row.extra.trelloUrl === 'string') {
    trelloUrl = row.extra.trelloUrl;
  }
  const archivedAt = row.archived_at;
  const archived = row.archived === true || (archivedAt != null && String(archivedAt).trim() !== '');
  return {
    id,
    title: typeof row.title === 'string' ? row.title : '',
    stage: typeof row.stage === 'string' ? row.stage.trim() : '',
    board: typeof row.board === 'string' ? row.board : '',
    won_hold: row.won_hold === true,
    archived,
    trelloUrl,
  };
}

function usableCards(cards) {
  const seen = new Set();
  const out = [];
  for (const card of cards || []) {
    if (!card || typeof card !== 'object' || card.closed === true) continue;
    const id = typeof card.id === 'string' ? card.id : '';
    if (id) {
      if (seen.has(id)) continue;
      seen.add(id);
    }
    out.push(card);
  }
  return out;
}

function classifyCard(card, deals) {
  const link = cardShortLink(card);
  if (link) {
    const byUrl = deals.filter((deal) => shortLinkFromUrl(deal.trelloUrl) === link);
    if (byUrl.length > 1) return { kind: 'ambiguous' };
    if (byUrl.length === 1) return { kind: 'match', deal: byUrl[0], via: 'url' };
  }
  const title = normalizeTitle(card.name);
  if (!title) return { kind: 'none' };
  const byTitle = deals.filter((deal) => normalizeTitle(deal.title) === title);
  if (byTitle.length > 1) return { kind: 'ambiguous' };
  if (byTitle.length === 1) return { kind: 'match', deal: byTitle[0], via: 'title' };
  return { kind: 'none' };
}

export function planUpdates({ cards, lists, deals }) {
  const openCards = usableCards(cards);
  const stageByList = new Map();
  for (const list of lists || []) {
    if (!list || typeof list !== 'object' || list.closed === true) continue;
    if (typeof list.id !== 'string' || !list.id) continue;
    stageByList.set(list.id, stageForListName(list.name));
  }
  const eligible = [];
  for (const row of deals || []) {
    const deal = slimDeal(row);
    if (deal && !deal.archived) eligible.push(deal);
  }

  const counts = { cardsRead: openCards.length, matched: 0, skipped: 0, ambiguous: 0 };
  const preliminary = [];
  for (const card of openCards) {
    const listId = typeof card.idList === 'string' ? card.idList : '';
    const stage = listId ? stageByList.get(listId) : null;
    if (!stage) {
      counts.skipped += 1;
      continue;
    }
    const found = classifyCard(card, eligible);
    if (found.kind === 'ambiguous') {
      counts.ambiguous += 1;
      continue;
    }
    if (found.kind !== 'match') {
      counts.skipped += 1;
      continue;
    }
    preliminary.push({ deal: found.deal, via: found.via, stage });
  }

  const groups = new Map();
  for (const item of preliminary) {
    const group = groups.get(item.deal.id);
    if (group) group.push(item);
    else groups.set(item.deal.id, [item]);
  }

  const changes = [];
  for (const group of groups.values()) {
    let winners = group;
    if (group.length > 1) {
      const urlOnes = group.filter((item) => item.via === 'url');
      if (urlOnes.length === 1) {
        winners = urlOnes;
        counts.ambiguous += group.length - 1;
      } else {
        counts.ambiguous += group.length;
        continue;
      }
    }
    const item = winners[0];
    counts.matched += 1;
    if (isProtectedDeal(item.deal)) {
      counts.skipped += 1;
      continue;
    }
    const from = item.deal.stage;
    if (from === item.stage) {
      counts.skipped += 1;
      continue;
    }
    changes.push({
      id: item.deal.id,
      from,
      to: item.stage,
      // moveCard clears lostReason whenever the card leaves Closed Lost.
      // dealLostReason then stores null. Moving into Closed Lost leaves the column alone.
      clearLostReason: from === 'Closed Lost',
    });
  }
  return { counts, changes };
}

function displayStage(stage) {
  const value = String(stage ?? '').trim();
  if (!value) return '(none)';
  if (KNOWN_STAGES.has(value)) return value;
  return '(unrecognized)';
}

function safeId(id) {
  const value = String(id ?? '');
  return SAFE_ID.test(value) ? value : 'unknown';
}

function formatTransition(change, dryRun) {
  const prefix = dryRun ? 'dry_run transition' : 'transition';
  const tail = change.clearLostReason ? ' lost_reason_cleared' : '';
  return `${prefix} ${safeId(change.id)} ${displayStage(change.from)} -> ${displayStage(change.to)}${tail}`;
}

function formatSummary(counts, updated, dryRun) {
  return `trello-sync cards_read=${counts.cardsRead} matched=${counts.matched} updated=${updated} skipped=${counts.skipped} ambiguous=${counts.ambiguous} dry_run=${dryRun ? 'true' : 'false'}`;
}

function readDryRun(env, options) {
  if (typeof options.dryRun === 'boolean') return options.dryRun;
  const value = String(env.DRY_RUN ?? '').trim().toLowerCase();
  return value === 'true' || value === '1' || value === 'yes';
}

function pageSizeOf(options) {
  const value = options.pageSize;
  if (Number.isInteger(value) && value > 0 && value <= 1000) return value;
  return 1000;
}

async function requestJson(fetchImpl, url, options, label) {
  let response;
  try {
    response = await fetchImpl(url, { ...options, redirect: 'manual' });
  } catch {
    throw new Error(`${label} request failed`);
  }
  let text = '';
  try {
    text = await response.text();
  } catch {
    throw new Error(`${label} request failed`);
  }
  let body = null;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
  }
  return { response, body };
}

function supabaseHeaders(token) {
  return {
    apikey: SUPABASE_KEY,
    Authorization: `Bearer ${token}`,
    Accept: 'application/json',
  };
}

async function signIn(fetchImpl, email, password, mask) {
  const { response, body } = await requestJson(fetchImpl, `${SUPABASE_URL}/auth/v1/token?grant_type=password`, {
    method: 'POST',
    headers: {
      apikey: SUPABASE_KEY,
      Authorization: `Bearer ${SUPABASE_KEY}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({ email, password }),
  }, 'Supabase');
  const token = body && typeof body.access_token === 'string' ? body.access_token : '';
  if (!response.ok || token.length < 20 || /[\r\n%]/.test(token)) {
    throw new Error(`Supabase sign-in failed (HTTP ${response.status})`);
  }
  mask(token);
  const refresh = body && typeof body.refresh_token === 'string' ? body.refresh_token : '';
  if (refresh && !/[\r\n%]/.test(refresh)) mask(refresh);
  return token;
}

function trelloAuthHeader(key, token) {
  if (/["\r\n]/.test(key) || /["\r\n]/.test(token)) {
    throw new Error('Trello credentials are not usable');
  }
  return `OAuth oauth_consumer_key="${key}", oauth_token="${token}"`;
}

async function trelloGet(fetchImpl, url, authHeader) {
  const { response, body } = await requestJson(fetchImpl, url, {
    headers: { Authorization: authHeader, Accept: 'application/json' },
  }, 'Trello');
  if (response.status === 401 || response.status === 403) {
    throw new Error(`Trello authentication failed (HTTP ${response.status})`);
  }
  if (!response.ok || !Array.isArray(body)) {
    throw new Error(`Trello request failed (HTTP ${response.status})`);
  }
  return body;
}

async function fetchLists(fetchImpl, authHeader) {
  const url = new URL(`https://api.trello.com/1/boards/${BOARD_ID}/lists`);
  url.searchParams.set('filter', 'open');
  url.searchParams.set('fields', 'id,name,closed');
  return trelloGet(fetchImpl, url, authHeader);
}

async function fetchCards(fetchImpl, authHeader) {
  // One response is the whole open set. Trello's `before` cursor is creation
  // order, not board order, so it is not used to page this endpoint.
  const url = new URL(`https://api.trello.com/1/boards/${BOARD_ID}/cards`);
  url.searchParams.set('filter', 'open');
  url.searchParams.set('fields', 'id,name,url,shortUrl,shortLink,idList,closed');
  return trelloGet(fetchImpl, url, authHeader);
}

async function fetchDeals(fetchImpl, token, pageSize) {
  const deals = [];
  for (let offset = 0; ; offset += pageSize) {
    const url = new URL(`${SUPABASE_URL}/rest/v1/deals`);
    url.searchParams.set('select', 'id,title,stage,board,won_hold,archived_at,extra');
    url.searchParams.set('order', 'id.asc');
    url.searchParams.set('limit', String(pageSize));
    url.searchParams.set('offset', String(offset));
    const { response, body } = await requestJson(fetchImpl, url, { headers: supabaseHeaders(token) }, 'Supabase');
    if (response.status === 401 || response.status === 403) {
      throw new Error(`Supabase authorization failed (HTTP ${response.status})`);
    }
    if (!response.ok || !Array.isArray(body)) {
      throw new Error(`Supabase request failed (HTTP ${response.status})`);
    }
    for (const row of body) {
      const deal = slimDeal(row);
      if (deal) deals.push(deal);
    }
    if (body.length < pageSize) break;
  }
  return deals;
}

async function patchDeal(fetchImpl, token, change, stampedAt) {
  const url = new URL(`${SUPABASE_URL}/rest/v1/deals`);
  url.searchParams.set('id', `eq.${change.id}`);
  const payload = {
    stage: change.to,
    stage_entered_at: stampedAt,
    updated_at: stampedAt,
  };
  if (change.clearLostReason) payload.lost_reason = null;
  const { response, body } = await requestJson(fetchImpl, url, {
    method: 'PATCH',
    headers: {
      ...supabaseHeaders(token),
      'Content-Type': 'application/json',
      Prefer: 'return=representation',
    },
    body: JSON.stringify(payload),
  }, 'Supabase');
  const row = Array.isArray(body) ? body[0] : null;
  const stage = row && typeof row.stage === 'string' ? row.stage.trim() : '';
  if (!response.ok || !row || row.id !== change.id || stage !== change.to) {
    throw new Error(`Supabase update failed for deal ${safeId(change.id)} (HTTP ${response.status})`);
  }
}

function requireEnv(env, mask) {
  const missing = [];
  const values = {};
  for (const name of REQUIRED_ENV) {
    const value = env[name];
    if (typeof value !== 'string' || value.trim() === '') {
      missing.push(name);
      continue;
    }
    if (/[\r\n]/.test(value)) throw new Error(`Environment variable ${name} is not a single line`);
    mask(value);
    values[name] = value;
  }
  if (missing.length) throw new Error(`Missing environment variables: ${missing.join(', ')}`);
  return values;
}

export async function syncTrelloDeals(options = {}) {
  const rawLog = options.log ?? ((line) => console.log(line));
  const { log, mask } = createSafeLogger(rawLog);
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const dryRun = readDryRun(env, options);
  const pageSize = pageSizeOf(options);
  const stampedAt = (options.now ?? (() => new Date()))().toISOString();
  const values = requireEnv(env, mask);
  const token = await signIn(fetchImpl, values.SYNC_EMAIL, values.SYNC_PASSWORD, mask);
  const authHeader = trelloAuthHeader(values.TRELLO_KEY, values.TRELLO_TOKEN);
  const [lists, cards, deals] = await Promise.all([
    fetchLists(fetchImpl, authHeader),
    fetchCards(fetchImpl, authHeader),
    fetchDeals(fetchImpl, token, pageSize),
  ]);
  const { counts, changes } = planUpdates({ cards, lists, deals });
  let updated = 0;
  try {
    for (const change of changes) {
      if (!dryRun) await patchDeal(fetchImpl, token, change, stampedAt);
      log(formatTransition(change, dryRun));
      updated += 1;
    }
  } catch (error) {
    log(formatSummary(counts, updated, dryRun));
    throw error;
  }
  log(formatSummary(counts, updated, dryRun));
  return { counts: { ...counts, updated }, dryRun };
}

function isDirectRun() {
  const entry = process.argv[1];
  if (!entry) return false;
  return import.meta.url === pathToFileURL(entry).href;
}

if (isDirectRun()) {
  syncTrelloDeals().catch((error) => {
    const message = error instanceof Error && error.message ? error.message : 'trello-sync failed';
    console.error(message);
    process.exitCode = 1;
  });
}
