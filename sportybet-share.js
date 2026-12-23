'use strict';

// CORS-enabled SportyBet booking-code proxy. Codes always come from SportyBet; never invented.
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36';
const SHARE_TIMEOUT_MS = 15000;
const MAX_LEGS = 50;
const COUNTRY_RE = /^[a-z]{2}$/;
const SRL_TOKEN = /\bsrl\b/i;
const SIMULATED_REALITY = /simulated\s+reality/i;
const SHARE_PATH_RE = /^\/(?:sportybet\/share|api\/([a-z]{2})\/orders\/share)\/?$/;
const ALLOWED_ORIGINS = [
  /^https:\/\/(www\.)?betagree\.com$/,
  /^https:\/\/(www\.)?predict2u\.com$/,
  /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/,
];

function isSharePath(pathname) {
  return SHARE_PATH_RE.test(String(pathname || ''));
}

function countryFromPath(pathname) {
  const match = String(pathname || '').match(SHARE_PATH_RE);
  return match && match[1] ? match[1] : null;
}

function corsOrigin(origin) {
  if (origin && ALLOWED_ORIGINS.some((rule) => rule.test(origin))) return origin;
  return '*';
}

function corsHeaders(origin) {
  return {
    'Access-Control-Allow-Origin': corsOrigin(origin),
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

function sendShare(res, status, payload, origin) {
  const headers = {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    ...corsHeaders(origin),
  };
  res.writeHead(status, headers);
  res.end(status === 204 ? '' : JSON.stringify(payload));
}

function isSrlText(value) {
  const text = String(value || '');
  return /srl/i.test(text) || SIMULATED_REALITY.test(text) || SRL_TOKEN.test(text);
}

function collectText(value, out, depth) {
  if (value == null || depth > 4) return;
  if (typeof value === 'string' || typeof value === 'number') {
    out.push(String(value));
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectText(item, out, depth + 1);
    return;
  }
  if (typeof value === 'object') {
    for (const item of Object.values(value)) collectText(item, out, depth + 1);
  }
}

function isSrlSelection(selection) {
  if (!selection || typeof selection !== 'object') return false;
  if (isSrlText(selection.eventId)) return true;
  const fields = [];
  collectText(selection, fields, 0);
  return fields.some(isSrlText);
}

function normalizeCountry(value, fallback) {
  const country = String(value || fallback || 'gh').trim().toLowerCase();
  return COUNTRY_RE.test(country) ? country : null;
}

function normalizeSelection(row) {
  if (!row || typeof row !== 'object') return null;
  const eventId = String(row.eventId || '').trim();
  const marketId = row.marketId == null ? '' : String(row.marketId).trim();
  const outcomeId = row.outcomeId == null ? '' : String(row.outcomeId).trim();
  if (!eventId || !marketId || !outcomeId) return null;
  return {
    eventId,
    marketId,
    specifier: row.specifier == null || row.specifier === '' ? null : row.specifier,
    outcomeId,
  };
}

function prepareShareRequest(body, pathCountry) {
  const input = body && typeof body === 'object' ? body : {};
  const country = normalizeCountry(pathCountry || input.country, 'gh');
  if (!country) return {status: 400, error: 'country must be a 2-letter SportyBet region code'};
  if (!Array.isArray(input.selections)) return {status: 400, error: 'selections required'};
  if (input.selections.length > MAX_LEGS) {
    return {status: 400, error: `selections.length must be <= ${MAX_LEGS}`, legCount: input.selections.length};
  }

  const kept = [];
  let strippedSrl = 0;
  for (const row of input.selections) {
    if (isSrlSelection(row)) {
      strippedSrl++;
      continue;
    }
    const selection = normalizeSelection(row);
    if (!selection) {
      return {status: 400, error: 'each selection needs eventId, marketId, and outcomeId'};
    }
    kept.push(selection);
  }

  if (!kept.length) {
    return {
      status: 400,
      error: strippedSrl
        ? 'Simulated Reality League selections are not allowed'
        : 'no valid selections remain',
      strippedSrl,
    };
  }

  return {country, selections: kept, strippedSrl};
}

function sportyHeaders(country) {
  const region = String(country || 'gh').toLowerCase();
  return {
    'User-Agent': UA,
    Accept: 'application/json',
    'Accept-Language': 'en-US,en;q=0.9',
    'Content-Type': 'application/json',
    'Current-Country': region.toUpperCase(),
    Origin: 'https://www.sportybet.com',
    Referer: `https://www.sportybet.com/${region}/`,
  };
}

function shareBaseUrl() {
  return String(process.env.SPORTYBET_SHARE_BASE || 'https://www.sportybet.com').replace(/\/$/, '');
}

function upstreamMessage(payload, fallback) {
  if (!payload || typeof payload !== 'object') return fallback;
  return String(payload.message || payload.error || payload.msg || fallback);
}

function parseSharePayload(payload, country, selections) {
  const data = payload && typeof payload === 'object' ? payload.data || {} : {};
  const shareCode = data.shareCode || payload?.shareCode || null;
  const biz = payload && payload.bizCode != null ? Number(payload.bizCode) : null;
  if (biz && biz !== 10000) {
    return {
      ok: false,
      status: biz === 19411 ? 502 : 400,
      error: upstreamMessage(payload, `SportyBet booking failed (bizCode ${payload.bizCode})`),
      bizCode: payload.bizCode,
      message: payload.message || null,
    };
  }
  if (!shareCode) {
    return {
      ok: false,
      status: 502,
      error: upstreamMessage(payload, 'SportyBet booking returned no share code'),
      bizCode: payload && payload.bizCode != null ? payload.bizCode : null,
      message: payload && payload.message ? payload.message : null,
    };
  }
  const code = String(shareCode);
  const shareURL = data.shareURL || payload.shareURL || `https://www.sportybet.com/${country}/?shareCode=${code}`;
  return {
    ok: true,
    status: 200,
    body: {
      ok: true,
      shareCode: code,
      code,
      shareURL,
      loadUrl: `https://www.sportybet.com/${country}/?shareCode=${code}`,
      legCount: selections.length,
      data: {shareCode: code, shareURL},
    },
  };
}

async function postSportyShare(country, selections, fetchImpl) {
  const fetchFn = fetchImpl || fetch;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), SHARE_TIMEOUT_MS);
  try {
    const response = await fetchFn(`${shareBaseUrl()}/api/${country}/orders/share`, {
      method: 'POST',
      headers: sportyHeaders(country),
      body: JSON.stringify({selections}),
      signal: ac.signal,
    });
    const text = await response.text();
    let payload = null;
    try { payload = text ? JSON.parse(text) : null; } catch (_) { payload = null; }
    if (!response.ok) {
      return {
        ok: false,
        status: response.status >= 400 && response.status < 500 ? 400 : 502,
        error: upstreamMessage(payload, `SportyBet upstream HTTP ${response.status}`),
        upstreamStatus: response.status,
        message: payload && payload.message ? payload.message : text.slice(0, 240) || null,
      };
    }
    return parseSharePayload(payload, country, selections);
  } catch (error) {
    const aborted = error && (error.name === 'AbortError' || /aborted/i.test(String(error.message || error)));
    return {
      ok: false,
      status: 502,
      error: aborted ? 'SportyBet booking timed out' : 'SportyBet booking unavailable',
      detail: String(error && error.message ? error.message : error),
    };
  } finally {
    clearTimeout(timer);
  }
}

async function handleShare(req, res, pathname, origin, readBody, fetchImpl) {
  if (req.method === 'OPTIONS') return sendShare(res, 204, {}, origin);
  if (req.method !== 'POST') return sendShare(res, 405, {ok: false, error: 'POST only'}, origin);

  let raw;
  try { raw = await readBody(req); }
  catch (error) { return sendShare(res, 400, {ok: false, error: String(error.message || error)}, origin); }

  let body;
  try { body = JSON.parse(raw || '{}'); }
  catch (_) { return sendShare(res, 400, {ok: false, error: 'JSON body required'}, origin); }

  const prepared = prepareShareRequest(body, countryFromPath(pathname));
  if (prepared.error) {
    return sendShare(res, prepared.status, {
      ok: false,
      error: prepared.error,
      ...(prepared.legCount != null ? {legCount: prepared.legCount} : {}),
      ...(prepared.strippedSrl ? {strippedSrl: prepared.strippedSrl} : {}),
    }, origin);
  }

  const result = await postSportyShare(prepared.country, prepared.selections, fetchImpl);
  if (!result.ok) {
    return sendShare(res, result.status, {
      ok: false,
      error: result.error,
      message: result.message || result.error,
      ...(result.bizCode != null ? {bizCode: result.bizCode} : {}),
      ...(result.upstreamStatus != null ? {upstreamStatus: result.upstreamStatus} : {}),
      ...(result.detail ? {detail: result.detail} : {}),
    }, origin);
  }
  return sendShare(res, 200, result.body, origin);
}

module.exports = {
  MAX_LEGS,
  SHARE_TIMEOUT_MS,
  isSharePath,
  countryFromPath,
  corsOrigin,
  corsHeaders,
  sendShare,
  isSrlSelection,
  prepareShareRequest,
  parseSharePayload,
  postSportyShare,
  handleShare,
  sportyHeaders,
};
