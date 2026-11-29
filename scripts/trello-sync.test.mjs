import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  SUPABASE_KEY,
  SUPABASE_URL,
  BOARD_ID,
  createSafeLogger,
  isProtectedDeal,
  normalizeTitle,
  planUpdates,
  slimDeal,
  stageForListName,
  syncTrelloDeals,
} from './trello-sync.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STAMP = '2026-11-29T20:15:00.000Z';
const TOKEN = 'access-token-from-supabase-value';
const REFRESH = 'refresh-token-from-supabase-value';
const ENV = {
  TRELLO_KEY: 'trello-key-not-for-logs',
  TRELLO_TOKEN: 'trello-token-not-for-logs',
  SYNC_EMAIL: 'sync-user@example.com',
  SYNC_PASSWORD: 'sync-password-not-for-logs',
};
const NOTE = 'confidential-note-xyz';
const VALUE = 987654321;

function deal(fields) {
  return {
    value: VALUE,
    board: 'pipeline',
    won_hold: false,
    lost_reason: null,
    archived_at: null,
    extra: { note: NOTE, ...(fields.extra || {}) },
    ...fields,
    extra: { note: NOTE, ...(fields.extra || {}) },
  };
}

function publicLines(lines) {
  return lines.filter((line) => !line.startsWith('::add-mask::'));
}

function assertPublic(lines, forbidden) {
  const text = publicLines(lines).join('\n');
  for (const secret of forbidden) {
    assert.equal(text.includes(secret), false);
  }
}

function makeFetch(state, calls) {
  return async (url, options = {}) => {
    const href = String(url);
    const method = options.method || 'GET';
    calls.push({ href, method, options });
    const parsed = new URL(href);
    if (href.includes('/auth/v1/token')) {
      return json(state.authStatus ?? 200, state.authBody ?? {
        access_token: TOKEN,
        refresh_token: REFRESH,
        user: { email: ENV.SYNC_EMAIL },
      });
    }
    if (href.includes(`/boards/${BOARD_ID}/lists`)) {
      return json(state.trelloStatus ?? 200, state.trelloStatus && state.trelloStatus !== 200 ? { message: 'nope' } : state.lists);
    }
    if (href.includes(`/boards/${BOARD_ID}/cards`)) {
      if ((state.trelloStatus ?? 200) !== 200) return json(state.trelloStatus, { message: 'nope' });
      const limit = Number(parsed.searchParams.get('limit') || '1000');
      const before = parsed.searchParams.get('before');
      let start = 0;
      if (before) {
        const index = state.cards.findIndex((card) => card.id === before);
        start = index >= 0 ? index + 1 : state.cards.length;
      }
      return json(200, state.cards.slice(start, start + limit));
    }
    if (href.includes('/rest/v1/deals') && method === 'GET') {
      if ((state.dealsStatus ?? 200) !== 200) {
        return json(state.dealsStatus, { message: NOTE, email: ENV.SYNC_EMAIL });
      }
      const limit = Number(parsed.searchParams.get('limit') || '1000');
      const offset = Number(parsed.searchParams.get('offset') || '0');
      return json(200, state.deals.slice(offset, offset + limit));
    }
    if (href.includes('/rest/v1/deals') && method === 'PATCH') {
      const id = (parsed.searchParams.get('id') || '').replace(/^eq\./, '');
      const payload = JSON.parse(options.body);
      state.patches = state.patches || [];
      state.patches.push({ id, payload, headers: options.headers });
      if (typeof state.patchStatus === 'function' && state.patchStatus(state.patches.length) !== 200) {
        return json(state.patchStatus(state.patches.length), { message: 'boom', title: 'Zephyr Bid Alpha', note: NOTE });
      }
      return json(200, [{ id, stage: payload.stage, title: 'Zephyr Bid Alpha', extra: { note: NOTE }, value: VALUE }]);
    }
    return json(404, { message: 'unmocked' });
  };
}

function json(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

async function run(state, options = {}) {
  const lines = [];
  const calls = [];
  let result = null;
  let error = null;
  try {
    result = await syncTrelloDeals({
      fetchImpl: makeFetch(state, calls),
      env: options.env ?? ENV,
      log: (line) => lines.push(line),
      now: () => new Date(STAMP),
      pageSize: options.pageSize ?? 1000,
      dryRun: options.dryRun,
    });
  } catch (err) {
    error = err;
  }
  return { lines, calls, result, error, patches: state.patches || [] };
}

test('list phrases map case-insensitively and skip conflicts', () => {
  assert.equal(stageForListName('  NEW TO REVIEW '), 'Prospect');
  assert.equal(stageForListName('Go Bid'), 'Qualified');
  assert.equal(stageForListName('  proposal   in   progress  '), 'Proposal');
  assert.equal(stageForListName('Final Review'), 'Negotiation');
  assert.equal(stageForListName('Negotiation / Final Review, Submitted'), 'Negotiation');
  assert.equal(stageForListName('Closed Lost / Lost Bids'), 'Closed Lost');
  assert.equal(stageForListName('Go Bidding Extra'), 'Qualified');
  assert.equal(stageForListName('New to Review / Go Bid'), null);
  assert.equal(stageForListName('Parking Lot'), null);
  assert.equal(stageForListName('   '), null);
});

test('titles are trimmed and case-folded, and internal spaces stay', () => {
  assert.equal(normalizeTitle('  Alpha Bid '), 'alpha bid');
  assert.equal(normalizeTitle('Alpha  Bid'), 'alpha  bid');
  assert.notEqual(normalizeTitle('Alpha  Bid'), normalizeTitle('Alpha Bid'));
});

test('won deals are the Closed Won column and the production holding row', () => {
  assert.equal(isProtectedDeal({ stage: 'Closed Won', board: 'pipeline', won_hold: false }), true);
  assert.equal(isProtectedDeal({ stage: 'Planning', board: 'production', won_hold: true }), true);
  assert.equal(isProtectedDeal({ stage: 'New Contracts', board: 'production', won_hold: false }), true);
  assert.equal(isProtectedDeal({ stage: 'New Contracts', board: 'Production', won_hold: false }), true);
  assert.equal(isProtectedDeal({ stage: 'Proposal', board: 'pipeline', won_hold: false }), false);
  assert.equal(isProtectedDeal({ stage: 'Delivery', board: 'production', won_hold: false }), false);
});

test('slim deals keep the trello link and drop notes and value', () => {
  const slim = slimDeal(deal({
    id: 'dealA',
    title: 'Zephyr Bid Alpha',
    stage: 'Prospect',
    extra: { trelloUrl: 'https://trello.com/c/AbCdEf12/zephyr', note: NOTE },
  }));
  assert.equal(slim.trelloUrl, 'https://trello.com/c/AbCdEf12/zephyr');
  assert.equal(JSON.stringify(slim).includes(NOTE), false);
  assert.equal(JSON.stringify(slim).includes(String(VALUE)), false);
  assert.equal(slimDeal({ id: 'bad id', title: 'x' }), null);
});

test('one url match wins over a same-titled card, and two titles do not write', () => {
  const lists = [
    { id: 'go', name: 'Go Bid' },
    { id: 'lost', name: 'Lost Bids' },
  ];
  const deals = [
    deal({ id: 'dealA', title: 'Something Else', stage: 'Prospect', extra: { trelloUrl: 'https://trello.com/c/AbCdEf12/old' } }),
    deal({ id: 'dealB', title: 'Zephyr Bid Alpha', stage: 'Proposal' }),
    deal({ id: 'twin1', title: 'Twin Bid', stage: 'Prospect' }),
    deal({ id: 'twin2', title: 'Twin Bid', stage: 'Qualified' }),
  ];
  const cards = [
    { id: 'c1', name: 'Zephyr Bid Alpha', shortLink: 'AbCdEf12', shortUrl: 'https://trello.com/c/AbCdEf12', url: 'https://trello.com/c/AbCdEf12/zephyr', idList: 'go' },
    { id: 'c2', name: 'Twin Bid', idList: 'lost' },
    { id: 'c3', name: 'Twin Bid', idList: 'go' },
  ];
  const plan = planUpdates({ cards, lists, deals });
  assert.deepEqual(plan.changes, [{ id: 'dealA', from: 'Prospect', to: 'Qualified', clearLostReason: false }]);
  assert.equal(plan.counts.ambiguous, 2);
  assert.equal(plan.counts.cardsRead, plan.counts.skipped + plan.counts.ambiguous + plan.changes.length);
});

test('a url match and a title match for the same deal keep the url match only', () => {
  const plan = planUpdates({
    lists: [{ id: 'go', name: 'Go Bid' }, { id: 'new', name: 'New to Review' }],
    deals: [deal({ id: 'dealA', title: 'Shared', stage: 'Prospect', extra: { trelloUrl: 'https://trello.com/c/AbCdEf12/shared' } })],
    cards: [
      { id: 'c1', name: 'Other', shortLink: 'AbCdEf12', idList: 'go' },
      { id: 'c2', name: 'Shared', idList: 'new' },
    ],
  });
  assert.deepEqual(plan.changes.map((change) => change.id), ['dealA']);
  assert.equal(plan.changes[0].to, 'Qualified');
  assert.equal(plan.counts.ambiguous, 1);
  assert.equal(plan.counts.matched, 1);
});

test('sync writes only stage fields and counts every card once', async () => {
  const state = {
    lists: [
      { id: 'go', name: 'Go Bid', closed: false },
      { id: 'lost', name: 'Lost Bids', closed: false },
      { id: 'new', name: '  New to Review  ', closed: false },
      { id: 'park', name: 'Parking Lot', closed: false },
      { id: 'both', name: 'New to Review / Go Bid', closed: false },
      { id: 'shut', name: 'Lost Bids', closed: true },
    ],
    cards: [
      { id: 'c-url', name: 'Zephyr Bid Alpha', shortLink: 'AbCdEf12', shortUrl: 'https://trello.com/c/AbCdEf12', url: 'https://trello.com/c/AbCdEf12/zephyr-bid-alpha', idList: 'go', closed: false },
      { id: 'c-into', name: 'Into Lost', idList: 'lost', closed: false },
      { id: 'c-out', name: 'Out Of Lost', idList: 'new', closed: false },
      { id: 'c-park', name: 'Parked Card', idList: 'park', closed: false },
      { id: 'c-twin', name: 'Twin Bid', idList: 'go', closed: false },
      { id: 'c-miss', name: 'Missing Person', idList: 'go', closed: false },
      { id: 'c-hold', name: 'Won Hold Job', idList: 'go', closed: false },
      { id: 'c-won', name: 'Still Won String', idList: 'go', closed: false },
      { id: 'c-newc', name: 'Holding Contract', idList: 'go', closed: false },
      { id: 'c-same', name: 'Already Qualified', idList: 'go', closed: false },
      { id: 'c-arch', name: 'Old Archive', idList: 'go', closed: false },
      { id: 'c-both', name: 'Split List', idList: 'both', closed: false },
      { id: 'c-reuse', name: 'Reuse Name', idList: 'go', closed: false },
      { id: 'c-closed', name: 'Closed Card', idList: 'go', closed: true },
    ],
    deals: [
      deal({ id: 'dealA', title: 'Something Else', stage: 'Prospect', extra: { trelloUrl: 'https://trello.com/c/AbCdEf12/old-name' } }),
      deal({ id: 'dealB', title: 'Zephyr Bid Alpha', stage: 'Proposal' }),
      deal({ id: 'dealC', title: 'Into Lost', stage: 'Qualified', lost_reason: null }),
      deal({ id: 'dealD', title: 'Out Of Lost', stage: 'Closed Lost', lost_reason: 'passed' }),
      deal({ id: 'twin1', title: 'Twin Bid', stage: 'Prospect' }),
      deal({ id: 'twin2', title: '  twin bid  ', stage: 'Negotiation' }),
      deal({ id: 'hold', title: 'Won Hold Job', stage: 'Planning', board: 'production', won_hold: true }),
      deal({ id: 'won', title: 'Still Won String', stage: 'Closed Won', won_hold: false }),
      deal({ id: 'newc', title: 'Holding Contract', stage: 'New Contracts', board: 'production', won_hold: false }),
      deal({ id: 'same', title: 'Already Qualified', stage: 'Qualified' }),
      deal({ id: 'arch', title: 'Old Archive', stage: 'Prospect', archived_at: '2026-01-01T00:00:00Z' }),
      deal({ id: 'live', title: 'Reuse Name', stage: 'Prospect' }),
      deal({ id: 'oldlive', title: 'Reuse Name', stage: 'Qualified', archived_at: '2026-01-02T00:00:00Z' }),
    ],
  };
  const { lines, calls, result, error, patches } = await run(state, { dryRun: false });
  assert.equal(error, null);
  assert.equal(result.dryRun, false);
  assert.deepEqual(result.counts, { cardsRead: 13, matched: 8, updated: 4, skipped: 8, ambiguous: 1 });
  assert.equal(result.counts.cardsRead, result.counts.skipped + result.counts.ambiguous + result.counts.updated);

  const byId = Object.fromEntries(patches.map((patch) => [patch.id, patch.payload]));
  assert.deepEqual(Object.keys(byId).sort(), ['dealA', 'dealC', 'dealD', 'live']);
  assert.deepEqual(byId.dealA, { stage: 'Qualified', stage_entered_at: STAMP, updated_at: STAMP });
  assert.deepEqual(byId.dealC, { stage: 'Closed Lost', stage_entered_at: STAMP, updated_at: STAMP });
  assert.equal(Object.hasOwn(byId.dealC, 'lost_reason'), false);
  assert.deepEqual(byId.dealD, { stage: 'Prospect', stage_entered_at: STAMP, updated_at: STAMP, lost_reason: null });
  assert.deepEqual(byId.live, { stage: 'Qualified', stage_entered_at: STAMP, updated_at: STAMP });
  for (const patch of patches) {
    assert.deepEqual(patch.headers.Prefer, 'return=representation');
    assert.equal(patch.headers.Authorization, `Bearer ${TOKEN}`);
    assert.equal(patch.headers.apikey, SUPABASE_KEY);
    assert.equal(JSON.stringify(patch.payload).includes('extra'), false);
    assert.equal(JSON.stringify(patch.payload).includes('value'), false);
  }

  const dealsGet = calls.find((call) => call.method === 'GET' && call.href.includes('/rest/v1/deals'));
  assert.equal(new URL(dealsGet.href).searchParams.get('select'), 'id,title,stage,board,won_hold,archived_at,extra');
  const auth = calls.find((call) => call.href.includes('/auth/v1/token'));
  assert.equal(auth.method, 'POST');
  assert.equal(auth.href, `${SUPABASE_URL}/auth/v1/token?grant_type=password`);
  assert.deepEqual(JSON.parse(auth.options.body), { email: ENV.SYNC_EMAIL, password: ENV.SYNC_PASSWORD });
  assert.equal(auth.options.headers.apikey, SUPABASE_KEY);
  assert.equal(auth.options.headers.Authorization, `Bearer ${SUPABASE_KEY}`);
  for (const call of calls) {
    const parsed = new URL(call.href);
    assert.equal(parsed.searchParams.has('key'), false);
    assert.equal(parsed.searchParams.has('token'), false);
    assert.equal(call.href.includes(ENV.TRELLO_TOKEN), false);
    assert.equal(call.href.includes(ENV.TRELLO_KEY), false);
    if (call.href.includes('api.trello.com')) {
      assert.equal(call.options.headers.Authorization, `OAuth oauth_consumer_key="${ENV.TRELLO_KEY}", oauth_token="${ENV.TRELLO_TOKEN}"`);
    }
  }
  assert.equal(calls.some((call) => call.method === 'DELETE'), false);

  const shown = publicLines(lines);
  assert.deepEqual(shown.filter((line) => line.startsWith('transition')).sort(), [
    'transition dealA Prospect -> Qualified',
    'transition dealC Qualified -> Closed Lost',
    'transition dealD Closed Lost -> Prospect lost_reason_cleared',
    'transition live Prospect -> Qualified',
  ].sort());
  assert.match(shown.at(-1), /^trello-sync cards_read=13 matched=8 updated=4 skipped=8 ambiguous=1 dry_run=false$/);
  assertPublic(lines, [
    ENV.TRELLO_KEY,
    ENV.TRELLO_TOKEN,
    ENV.SYNC_EMAIL,
    ENV.SYNC_PASSWORD,
    TOKEN,
    REFRESH,
    NOTE,
    'Zephyr Bid Alpha',
    'Something Else',
    'passed',
    'submitted_lost',
    String(VALUE),
  ]);
  const masked = lines.filter((line) => line.startsWith('::add-mask::')).map((line) => line.slice('::add-mask::'.length));
  for (const secret of [ENV.TRELLO_KEY, ENV.TRELLO_TOKEN, ENV.SYNC_EMAIL, ENV.SYNC_PASSWORD, TOKEN, REFRESH]) {
    assert.equal(masked.includes(secret), true);
  }
});

test('dry_run logs the transition and does not patch', async () => {
  const state = {
    lists: [{ id: 'go', name: 'Go Bid' }],
    cards: [{ id: 'c1', name: 'Plain Title', idList: 'go' }],
    deals: [deal({ id: 'dealZ', title: 'Plain Title', stage: 'Prospect' })],
  };
  const fromOption = await run(state, { dryRun: true });
  assert.equal(fromOption.error, null);
  assert.equal(fromOption.patches.length, 0);
  assert.equal(publicLines(fromOption.lines).includes('dry_run transition dealZ Prospect -> Qualified'), true);
  assert.match(publicLines(fromOption.lines).at(-1), /updated=1 .* dry_run=true$/);

  const fromEnv = await run({ ...state, patches: [] }, { env: { ...ENV, DRY_RUN: 'true' } });
  assert.equal(fromEnv.patches.length, 0);
  assert.equal(fromEnv.result.dryRun, true);

  const writing = await run({ ...state, patches: [] }, { env: { ...ENV, DRY_RUN: 'false' } });
  assert.equal(writing.patches.length, 1);
  assert.equal(writing.result.dryRun, false);
});

test('auth and trello failures stay free of secrets', async () => {
  const base = {
    lists: [],
    cards: [],
    deals: [],
    authStatus: 400,
    authBody: { error: 'invalid_grant', error_description: 'Invalid login credentials', email: ENV.SYNC_EMAIL, password: ENV.SYNC_PASSWORD },
  };
  const auth = await run(base);
  assert.equal(auth.error.message, 'Supabase sign-in failed (HTTP 400)');
  assertPublic(auth.lines, [ENV.SYNC_EMAIL, ENV.SYNC_PASSWORD, ENV.TRELLO_KEY, ENV.TRELLO_TOKEN]);

  const trello = await run({ lists: [], cards: [], deals: [], trelloStatus: 401 });
  assert.equal(trello.error.message, 'Trello authentication failed (HTTP 401)');
  assertPublic(trello.lines, [ENV.SYNC_PASSWORD, TOKEN, NOTE]);

  const denied = await run({ lists: [], cards: [], deals: [], dealsStatus: 403 });
  assert.equal(denied.error.message, 'Supabase authorization failed (HTTP 403)');
  assertPublic(denied.lines, [ENV.SYNC_EMAIL, NOTE]);
});

test('a failed patch does not log the deal and stops after the rows already written', async () => {
  const state = {
    lists: [{ id: 'go', name: 'Go Bid' }],
    cards: [
      { id: 'c1', name: 'First Job', idList: 'go' },
      { id: 'c2', name: 'Second Job', idList: 'go' },
    ],
    deals: [
      deal({ id: 'deal1', title: 'First Job', stage: 'Prospect' }),
      deal({ id: 'deal2', title: 'Second Job', stage: 'Prospect' }),
    ],
    patchStatus: (n) => (n === 2 ? 500 : 200),
  };
  const { lines, error, patches } = await run(state);
  assert.equal(patches.length, 2);
  assert.equal(error.message, 'Supabase update failed for deal deal2 (HTTP 500)');
  assert.equal(error.message.includes('Second Job'), false);
  const shown = publicLines(lines);
  assert.equal(shown.includes('transition deal1 Prospect -> Qualified'), true);
  assert.equal(shown.some((line) => line.startsWith('transition deal2')), false);
  assert.match(shown.at(-1), /updated=1 /);
  assertPublic(lines, ['Second Job', 'First Job', NOTE, ENV.SYNC_PASSWORD]);
});

test('two cards with the same short link do not write', () => {
  const plan = planUpdates({
    lists: [{ id: 'go', name: 'Go Bid' }, { id: 'lost', name: 'Lost Bids' }],
    deals: [deal({ id: 'dealA', title: 'Shared', stage: 'Prospect', extra: { trelloUrl: 'https://trello.com/c/AbCdEf12/shared' } })],
    cards: [
      { id: 'c1', name: 'One', shortLink: 'AbCdEf12', idList: 'go' },
      { id: 'c2', name: 'Two', shortLink: 'AbCdEf12', idList: 'lost' },
    ],
  });
  assert.deepEqual(plan.changes, []);
  assert.equal(plan.counts.ambiguous, 2);
  assert.equal(plan.counts.matched, 0);
});

test('deals past the first page are still matched', async () => {
  const deals = [
    deal({ id: 'deal1', title: 'One', stage: 'Prospect' }),
    deal({ id: 'deal2', title: 'Two', stage: 'Prospect' }),
    deal({ id: 'deal3', title: 'Three', stage: 'Prospect' }),
  ];
  const cards = [
    { id: 'c1', name: 'One', idList: 'go' },
    { id: 'c2', name: 'Two', idList: 'go' },
    { id: 'c3', name: 'Three', idList: 'go' },
  ];
  const { error, patches, calls } = await run({ lists: [{ id: 'go', name: 'Go Bid' }], cards, deals }, { pageSize: 2 });
  assert.equal(error, null);
  assert.deepEqual(patches.map((patch) => patch.id).sort(), ['deal1', 'deal2', 'deal3']);
  const cardCalls = calls.filter((call) => call.href.includes('/cards'));
  assert.equal(cardCalls.length, 1);
  assert.equal(new URL(cardCalls[0].href).searchParams.has('before'), false);
  assert.equal(new URL(cardCalls[0].href).searchParams.get('filter'), 'open');
  const dealCalls = calls.filter((call) => call.method === 'GET' && call.href.includes('/rest/v1/deals'));
  assert.equal(dealCalls.length, 2);
  assert.equal(new URL(dealCalls[1].href).searchParams.get('offset'), '2');
});

test('the logger masks secrets and redacts them from later lines', () => {
  const lines = [];
  const logger = createSafeLogger((line) => lines.push(line));
  logger.mask(ENV.SYNC_PASSWORD);
  logger.mask(ENV.SYNC_EMAIL);
  logger.mask('abc%0Adefgh');
  logger.log(`saw ${ENV.SYNC_PASSWORD} and ${ENV.SYNC_EMAIL}`);
  assert.equal(lines[3], 'saw *** and ***');
  assert.equal(lines[0], `::add-mask::${ENV.SYNC_PASSWORD}`);
  assert.equal(lines[2].includes('\n'), false);
  assert.equal(lines[2], '::add-mask::abc%250Adefgh');
});

test('the workflow only reads the four approved secrets', () => {
  const workflow = fs.readFileSync(path.join(root, '.github/workflows/trello-sync.yml'), 'utf8');
  assert.match(workflow, /cron:\s*"\*\/15 \* \* \* \*"/);
  assert.match(workflow, /dry_run:/);
  assert.match(workflow, /default:\s*false/);
  assert.match(workflow, /contents:\s*read/);
  assert.match(workflow, /cancel-in-progress:\s*false/);
  assert.match(workflow, /node-version:\s*"20"/);
  assert.match(workflow, /node scripts\/trello-sync\.mjs/);
  const names = [...workflow.matchAll(/secrets\.([A-Z0-9_]+)/g)].map((match) => match[1]);
  assert.deepEqual(names.sort(), ['SYNC_EMAIL', 'SYNC_PASSWORD', 'TRELLO_KEY', 'TRELLO_TOKEN']);
});

test('the readme documents the mapping, dry run, and list renames', () => {
  const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8');
  for (const phrase of ['New to Review', 'Go Bid', 'Proposal in Progress', 'Final Review', 'Submitted', 'Lost Bids', 'dry run', 'Renaming a Trello list']) {
    assert.equal(readme.includes(phrase), true, phrase);
  }
});

test('running the script without secrets fails before any request', async () => {
  const script = path.join(root, 'scripts/trello-sync.mjs');
  const child = spawn(process.execPath, [script], {
    env: { PATH: process.env.PATH },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const code = await new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('exit', resolve);
  });
  assert.equal(code, 1);
  assert.equal(stderr.trim(), 'Missing environment variables: TRELLO_KEY, TRELLO_TOKEN, SYNC_EMAIL, SYNC_PASSWORD');
  assert.equal(stdout, '');
});
