'use strict';

const {describe, it, before, after} = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const share = require('../sportybet-share');

const VALID = {
  eventId: 'sr:match:72202780',
  marketId: '1',
  specifier: null,
  outcomeId: '1',
};

function jsonResponse(status, payload) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async text() { return JSON.stringify(payload); },
  };
}

describe('sportybet share helpers', () => {
  it('matches share paths and country aliases', () => {
    assert.equal(share.isSharePath('/sportybet/share'), true);
    assert.equal(share.isSharePath('/api/gh/orders/share'), true);
    assert.equal(share.isSharePath('/api/ng/orders/share'), true);
    assert.equal(share.isSharePath('/health'), false);
    assert.equal(share.countryFromPath('/api/gh/orders/share'), 'gh');
    assert.equal(share.countryFromPath('/sportybet/share'), null);
  });

  it('allows BetAgree, Predict2U, localhost, and *', () => {
    assert.equal(share.corsOrigin('https://betagree.com'), 'https://betagree.com');
    assert.equal(share.corsOrigin('https://www.betagree.com'), 'https://www.betagree.com');
    assert.equal(share.corsOrigin('https://predict2u.com'), 'https://predict2u.com');
    assert.equal(share.corsOrigin('http://localhost:5173'), 'http://localhost:5173');
    assert.equal(share.corsOrigin('https://example.com'), '*');
    const headers = share.corsHeaders('https://betagree.com');
    assert.equal(headers['Access-Control-Allow-Methods'], 'POST, OPTIONS');
    assert.equal(headers['Access-Control-Allow-Headers'], 'Content-Type');
  });

  it('strips SRL selections and rejects when none remain', () => {
    const mixed = share.prepareShareRequest({
      selections: [
        VALID,
        {eventId: 'sr:match:srl-1', marketId: '1', outcomeId: '1', league: 'SRL International'},
        {eventId: 'sr:match:9', marketId: '1', outcomeId: '2', home: 'Simulated Reality FC'},
      ],
    });
    assert.equal(mixed.selections.length, 1);
    assert.equal(mixed.strippedSrl, 2);
    assert.equal(mixed.selections[0].eventId, VALID.eventId);

    const none = share.prepareShareRequest({
      selections: [{eventId: 'sr:match:1', marketId: '1', outcomeId: '1', tournament: 'Simulated Reality League'}],
    });
    assert.equal(none.status, 400);
    assert.match(none.error, /Simulated Reality League/);
  });

  it('rejects more than 50 legs and empty selections', () => {
    const tooMany = share.prepareShareRequest({
      selections: Array.from({length: 51}, (_, i) => ({eventId: `sr:match:${i + 1}`, marketId: '1', outcomeId: '1'})),
    });
    assert.equal(tooMany.status, 400);
    assert.match(tooMany.error, /<= 50/);

    const empty = share.prepareShareRequest({selections: []});
    assert.equal(empty.status, 400);
  });

  it('parses a valid SportyBet share payload for BetAgree fields', () => {
    const parsed = share.parseSharePayload({
      bizCode: 10000,
      message: 'Success',
      data: {shareCode: 'C9Y74H', shareURL: 'http://www.sportybet.com/gh/?shareCode=C9Y74H'},
    }, 'gh', [VALID, VALID]);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.body.ok, true);
    assert.equal(parsed.body.shareCode, 'C9Y74H');
    assert.equal(parsed.body.code, 'C9Y74H');
    assert.equal(parsed.body.data.shareCode, 'C9Y74H');
    assert.equal(parsed.body.legCount, 2);
    assert.equal(parsed.body.loadUrl, 'https://www.sportybet.com/gh/?shareCode=C9Y74H');
  });

  it('never invents a code on upstream SportyBet errors', () => {
    const failed = share.parseSharePayload({
      bizCode: 19999,
      message: 'Sorry, something went wrong. Please try again later.',
      data: {},
    }, 'gh', [VALID]);
    assert.equal(failed.ok, false);
    assert.equal(failed.status, 400);
    assert.match(failed.error, /Sorry, something went wrong/);
    assert.equal(failed.body, undefined);
  });
});

describe('sportybet share HTTP', () => {
  let mock;
  let mockPort;
  let relay;
  let relayPort;
  let lastUpstream;

  before(async () => {
    mock = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      lastUpstream = {
        url: req.url,
        headers: req.headers,
        body: JSON.parse(Buffer.concat(chunks).toString() || '{}'),
      };
      if (req.url === '/api/gh/orders/share' && lastUpstream.body.selections?.[0]?.eventId === 'sr:match:fail') {
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({bizCode: 19999, message: 'Sorry, something went wrong. Please try again later.', data: {}}));
        return;
      }
      if (req.url === '/api/gh/orders/share' && lastUpstream.body.selections?.[0]?.eventId === 'sr:match:down') {
        res.writeHead(503, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({message: 'upstream unavailable'}));
        return;
      }
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({
        bizCode: 10000,
        message: 'Success',
        data: {shareCode: 'TEST12', shareURL: 'http://www.sportybet.com/gh/?shareCode=TEST12'},
      }));
    });
    await new Promise((resolve) => mock.listen(0, resolve));
    mockPort = mock.address().port;
    process.env.SPORTYBET_SHARE_BASE = `http://127.0.0.1:${mockPort}`;
    relay = require('../server');
    await relay.listen(0);
    relayPort = relay.server.address().port;
  });

  after(async () => {
    await new Promise((resolve) => relay.server.close(resolve));
    await new Promise((resolve) => mock.close(resolve));
  });

  async function call(path, {method = 'POST', origin = 'https://betagree.com', body, headers = {}} = {}) {
    const response = await fetch(`http://127.0.0.1:${relayPort}${path}`, {
      method,
      headers: {
        Origin: origin,
        ...(body ? {'Content-Type': 'application/json'} : {}),
        'X-Forwarded-For': `203.0.113.${Math.floor(Math.random() * 200) + 1}`,
        ...headers,
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await response.text();
    return {response, json: text ? JSON.parse(text) : null};
  }

  it('answers CORS preflight for BetAgree', async () => {
    const {response} = await call('/sportybet/share', {
      method: 'OPTIONS',
      headers: {
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'content-type',
      },
    });
    assert.equal(response.status, 204);
    assert.equal(response.headers.get('access-control-allow-origin'), 'https://betagree.com');
    assert.equal(response.headers.get('access-control-allow-methods'), 'POST, OPTIONS');
    assert.equal(response.headers.get('access-control-allow-headers'), 'Content-Type');
  });

  it('books a valid slip and returns BetAgree-compatible fields', async () => {
    const {response, json} = await call('/sportybet/share', {
      body: {selections: [VALID], country: 'gh'},
    });
    assert.equal(response.status, 200);
    assert.equal(json.ok, true);
    assert.equal(json.shareCode, 'TEST12');
    assert.equal(json.code, 'TEST12');
    assert.equal(json.data.shareCode, 'TEST12');
    assert.equal(json.legCount, 1);
    assert.equal(json.loadUrl, 'https://www.sportybet.com/gh/?shareCode=TEST12');
    assert.equal(lastUpstream.url, '/api/gh/orders/share');
    assert.equal(lastUpstream.headers['current-country'], 'GH');
    assert.deepEqual(lastUpstream.body, {selections: [VALID]});
  });

  it('accepts the SportyBet alias path and { selections } body', async () => {
    const {response, json} = await call('/api/gh/orders/share', {body: {selections: [VALID]}});
    assert.equal(response.status, 200);
    assert.equal(json.data.shareCode, 'TEST12');
  });

  it('strips SRL legs before booking', async () => {
    const {response, json} = await call('/sportybet/share', {
      body: {
        selections: [
          VALID,
          {eventId: 'sr:match:88', marketId: '1', outcomeId: '1', league: 'SRL England'},
        ],
      },
    });
    assert.equal(response.status, 200);
    assert.equal(json.legCount, 1);
    assert.equal(lastUpstream.body.selections.length, 1);
    assert.equal(lastUpstream.body.selections[0].eventId, VALID.eventId);
  });

  it('rejects slips with more than 50 legs', async () => {
    const {response, json} = await call('/sportybet/share', {
      body: {selections: Array.from({length: 51}, (_, i) => ({eventId: `sr:match:${i + 10}`, marketId: '1', outcomeId: '1'}))},
    });
    assert.equal(response.status, 400);
    assert.equal(json.ok, false);
    assert.match(json.error, /<= 50/);
  });

  it('returns the upstream SportyBet error and no fake code', async () => {
    const {response, json} = await call('/sportybet/share', {
      body: {selections: [{eventId: 'sr:match:fail', marketId: '1', outcomeId: '1'}]},
    });
    assert.equal(response.status, 400);
    assert.equal(json.ok, false);
    assert.match(json.error, /Sorry, something went wrong/);
    assert.equal(json.shareCode, undefined);
    assert.equal(json.code, undefined);
  });

  it('returns 502 when SportyBet is unavailable', async () => {
    const {response, json} = await call('/sportybet/share', {
      body: {selections: [{eventId: 'sr:match:down', marketId: '1', outcomeId: '1'}]},
    });
    assert.equal(response.status, 502);
    assert.equal(json.ok, false);
    assert.match(json.error, /upstream unavailable/);
  });

  it('keeps existing health and lookup routes intact', async () => {
    const health = await fetch(`http://127.0.0.1:${relayPort}/health`);
    const payload = await health.json();
    assert.equal(health.status, 200);
    assert.equal(payload.ok, true);
    assert.ok(Array.isArray(payload.books));

    const missing = await fetch(`http://127.0.0.1:${relayPort}/code/unknown/ABCD`);
    assert.equal(missing.status, 404);

    const events = await fetch(`http://127.0.0.1:${relayPort}/events?ids=`);
    assert.equal(events.status, 200);
    const eventsBody = await events.json();
    assert.deepEqual(eventsBody.events, {});
  });
});
