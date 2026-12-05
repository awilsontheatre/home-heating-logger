const fs = require('fs');
const path = require('path');

const ENV_FILE_PATH = path.join(__dirname, '.env');
if (fs.existsSync(ENV_FILE_PATH)) {
  require('dotenv').config({ path: ENV_FILE_PATH });
}

const BRIGHT_API_BASE = 'https://api.glowmarkt.com/api/v0-1';
const BRIGHT_APP_ID = 'b0f1b774-a586-4f72-9edd-27ead8aa7a8d';
const BRIGHT_TOKENS_FILE_PATH = path.join(__dirname, 'bright-tokens.json');

const HALF_HOUR_MS = 30 * 60 * 1000;
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
const UPSERT_BATCH_SIZE = 2000;

const IS_GITHUB_ACTIONS = process.env.GITHUB_ACTIONS === 'true';

function requireEnv(name) {
  const value = process.env[name];
  if (!value || !value.trim()) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value.trim();
}

function optionalEnv(name) {
  const value = process.env[name];
  return value && value.trim() ? value.trim() : null;
}

function parseBooleanFlag(value) {
  if (typeof value === 'boolean') return value;
  if (typeof value !== 'string') return false;
  const normalized = value.trim().toLowerCase();
  return normalized === 'true' || normalized === '1' || normalized === 'yes';
}

function parseCliArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--dry-run') {
      args.dryRun = true;
    } else if (token.startsWith('--mode=')) {
      args.mode = token.slice('--mode='.length).trim();
    } else if (token === '--mode' && i + 1 < argv.length) {
      args.mode = argv[++i].trim();
    } else if (token.startsWith('--from=')) {
      args.fromDate = token.slice('--from='.length).trim();
    } else if (token === '--from' && i + 1 < argv.length) {
      args.fromDate = argv[++i].trim();
    } else if (token.startsWith('--to=')) {
      args.toDate = token.slice('--to='.length).trim();
    } else if (token === '--to' && i + 1 < argv.length) {
      args.toDate = argv[++i].trim();
    }
  }
  return args;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchWithRetry(url, options = {}, retryConfig = {}) {
  const maxAttempts = retryConfig.maxAttempts ?? 4;
  const baseDelayMs = retryConfig.baseDelayMs ?? 1500;
  const timeoutMs = retryConfig.timeoutMs ?? 30000;

  let lastError = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const res = await fetch(url, {
        ...options,
        signal: AbortSignal.timeout(timeoutMs),
      });

      if ((res.status >= 500 || res.status === 429) && attempt < maxAttempts) {
        const retryAfterHeader = res.headers.get('retry-after');
        const retryAfterSec = retryAfterHeader ? Number(retryAfterHeader) : NaN;
        const delayMs =
          Number.isFinite(retryAfterSec) && retryAfterSec > 0
            ? Math.min(retryAfterSec * 1000, 30000)
            : baseDelayMs * Math.pow(2, attempt - 1) + Math.floor(Math.random() * 400);
        console.warn(
          `Transient HTTP ${res.status} for ${url} (attempt ${attempt}/${maxAttempts}); retrying in ${delayMs}ms...`
        );
        await res.text().catch(() => '');
        await sleep(delayMs);
        continue;
      }

      return res;
    } catch (err) {
      lastError = err;
      if (attempt < maxAttempts) {
        const delayMs = baseDelayMs * Math.pow(2, attempt - 1) + Math.floor(Math.random() * 400);
        console.warn(
          `Transient network error for ${url} (attempt ${attempt}/${maxAttempts}: ${err.message || err}); retrying in ${delayMs}ms...`
        );
        await sleep(delayMs);
        continue;
      }
      throw lastError;
    }
  }

  throw lastError || new Error(`Request failed after ${maxAttempts} attempts: ${url}`);
}

function decodeJwtExp(token) {
  try {
    const parts = String(token).split('.');
    if (parts.length < 2) return null;
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    return typeof payload.exp === 'number' ? payload.exp : null;
  } catch {
    return null;
  }
}

function loadCachedBrightToken() {
  if (!fs.existsSync(BRIGHT_TOKENS_FILE_PATH)) {
    return null;
  }
  try {
    const cached = JSON.parse(fs.readFileSync(BRIGHT_TOKENS_FILE_PATH, 'utf8'));
    const nowSec = Math.floor(Date.now() / 1000);
    if (cached?.token && typeof cached.exp === 'number' && cached.exp > nowSec + 300) {
      return cached.token;
    }
    return null;
  } catch (err) {
    console.warn(
      `Warning: Could not parse ${BRIGHT_TOKENS_FILE_PATH} (${err.message}); will re-authenticate with Bright.`
    );
    return null;
  }
}

function saveBrightToken(token, exp) {
  const record = {
    token,
    exp,
    updatedAt: new Date().toISOString(),
  };
  try {
    fs.writeFileSync(
      BRIGHT_TOKENS_FILE_PATH,
      JSON.stringify(record, null, 2) + '\n',
      'utf8'
    );
    if (!IS_GITHUB_ACTIONS) {
      console.log(`Cached Bright JWT token to ${BRIGHT_TOKENS_FILE_PATH}`);
    }
  } catch (err) {
    console.warn(`Warning: Could not write ${BRIGHT_TOKENS_FILE_PATH} (${err.message}); continuing.`);
  }
}

async function authenticateBright() {
  const username = requireEnv('BRIGHT_USERNAME');
  const password = requireEnv('BRIGHT_PASSWORD');

  const res = await fetchWithRetry(`${BRIGHT_API_BASE}/auth`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      applicationId: BRIGHT_APP_ID,
    },
    body: JSON.stringify({ username, password }),
  });

  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Bright auth failed (${res.status}): ${text}`);
  }

  const data = JSON.parse(text);
  if (!data.token || data.valid === false) {
    throw new Error(`Bright auth rejected: ${text}`);
  }

  const fallbackExp = Math.floor(Date.now() / 1000) + 7 * 24 * 60 * 60;
  const exp =
    typeof data.exp === 'number'
      ? data.exp
      : decodeJwtExp(data.token) ?? fallbackExp;

  saveBrightToken(data.token, exp);
  return data.token;
}

async function getBrightToken() {
  const cached = loadCachedBrightToken();
  if (cached) {
    console.log('Using cached Bright JWT token...');
    return cached;
  }
  console.log('Authenticating with Bright (Glowmarkt)...');
  return authenticateBright();
}

async function brightGet(endpoint, tokenState) {
  const send = (token) =>
    fetchWithRetry(`${BRIGHT_API_BASE}${endpoint}`, {
      headers: {
        'Content-Type': 'application/json',
        applicationId: BRIGHT_APP_ID,
        token,
      },
    });

  let res = await send(tokenState.token);
  if (res.status === 401 || res.status === 403) {
    console.warn(`Bright returned ${res.status} for ${endpoint}; re-authenticating...`);
    tokenState.token = await authenticateBright();
    res = await send(tokenState.token);
  }

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Bright GET ${endpoint} failed (${res.status}): ${body}`);
  }

  return res.json();
}

function parseEpochMs(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    if (raw <= 0) return null;
    return raw > 1e12 ? raw : raw * 1000;
  }
  if (typeof raw === 'string' && raw.trim()) {
    const num = Number(raw.trim());
    if (Number.isFinite(num) && num > 0) {
      return num > 1e12 ? num : num * 1000;
    }
    const parsed = Date.parse(raw.trim());
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function formatGlowmarktUtc(ms) {
  return new Date(ms).toISOString().slice(0, 19);
}

function toCanonicalUtcIso(ms) {
  return new Date(ms).toISOString().replace('.000Z', 'Z');
}

function snapToHalfHourMs(ms) {
  return Math.round(ms / HALF_HOUR_MS) * HALF_HOUR_MS;
}

function floorToHalfHourMs(ms) {
  return Math.floor(ms / HALF_HOUR_MS) * HALF_HOUR_MS;
}

function parseDateInput(raw, isEnd) {
  if (!raw || !raw.trim()) return null;
  const trimmed = raw.trim();
  const dateOnlyMatch = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (dateOnlyMatch) {
    const year = Number(dateOnlyMatch[1]);
    const month = Number(dateOnlyMatch[2]);
    const day = Number(dateOnlyMatch[3]);
    const ms = isEnd
      ? Date.UTC(year, month - 1, day, 23, 30, 0, 0)
      : Date.UTC(year, month - 1, day, 0, 0, 0, 0);
    const check = new Date(ms);
    if (
      check.getUTCFullYear() !== year ||
      check.getUTCMonth() !== month - 1 ||
      check.getUTCDate() !== day
    ) {
      throw new Error(`Invalid calendar date: ${trimmed}`);
    }
    return ms;
  }

  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Invalid date value "${trimmed}". Expected YYYY-MM-DD or ISO-8601 UTC timestamp.`);
  }
  return parsed;
}

async function fetchResourceBoundMs(resourceId, boundName, tokenState) {
  const endpoint = `/resource/${encodeURIComponent(resourceId)}/${boundName}`;
  try {
    const res = await brightGet(endpoint, tokenState);
    const key = boundName === 'first-time' ? 'firstTs' : 'lastTs';
    const rawTs = res?.data?.[key] ?? res?.[key];
    return parseEpochMs(rawTs);
  } catch (err) {
    console.warn(
      `Warning: Bright ${boundName} lookup failed for resource ${resourceId} (${err.message || err}).`
    );
    return null;
  }
}

async function discoverAllResources(tokenState) {
  const entities = await brightGet('/virtualentity', tokenState);
  if (!Array.isArray(entities) || entities.length === 0) {
    throw new Error('No virtual entities found in Bright account.');
  }

  const byId = new Map();
  const addResource = (resource, veMeta) => {
    if (!resource || !resource.resourceId) return;
    if (!byId.has(resource.resourceId)) {
      byId.set(resource.resourceId, {
        ...resource,
        veId: resource.veId || veMeta?.veId || null,
        veName: veMeta?.name || null,
      });
    }
  };

  for (const entity of entities) {
    if (Array.isArray(entity.resources) && entity.resources.length > 0) {
      for (const r of entity.resources) {
        addResource(r, entity);
      }
    } else if (entity.veId) {
      const entityResources = await brightGet(
        `/virtualentity/${encodeURIComponent(entity.veId)}/resources`,
        tokenState
      );
      if (Array.isArray(entityResources)) {
        for (const r of entityResources) {
          addResource(r, entity);
        }
      }
    }
  }

  return Array.from(byId.values());
}

function filterCandidatesForFuel(resources, classifier, fallbackName) {
  const byClassifier = resources.filter(
    (r) => r && typeof r.classifier === 'string' && r.classifier.toLowerCase() === classifier
  );
  if (byClassifier.length > 0) {
    return byClassifier;
  }
  return resources.filter(
    (r) => r && typeof r.name === 'string' && r.name.toLowerCase() === fallbackName
  );
}

async function resolveFuelResource(fuelConfig, allResources, tokenState) {
  const { label, classifier, fallbackName, overrideEnvName } = fuelConfig;
  const overrideId = optionalEnv(overrideEnvName);

  if (overrideId) {
    const existingMeta = allResources.find((r) => r.resourceId === overrideId);
    const [firstTimeMs, lastTimeMs] = await Promise.all([
      fetchResourceBoundMs(overrideId, 'first-time', tokenState),
      fetchResourceBoundMs(overrideId, 'last-time', tokenState),
    ]);
    console.log(
      `[${label}] Using env override ${overrideEnvName}=${overrideId} ` +
        `(first-time=${firstTimeMs ? toCanonicalUtcIso(firstTimeMs) : 'null'}, ` +
        `last-time=${lastTimeMs ? toCanonicalUtcIso(lastTimeMs) : 'null'})`
    );
    return {
      label,
      resourceId: overrideId,
      name: existingMeta?.name || label,
      classifier: existingMeta?.classifier || classifier,
      firstTimeMs,
      lastTimeMs,
      overridden: true,
      candidateCount: 1,
    };
  }

  const candidates = filterCandidatesForFuel(allResources, classifier, fallbackName);
  if (candidates.length === 0) {
    console.warn(`[${label}] No candidate resources found matching classifier "${classifier}".`);
    return null;
  }

  const evaluated = [];
  for (const candidate of candidates) {
    const lastTimeMs = await fetchResourceBoundMs(candidate.resourceId, 'last-time', tokenState);
    const firstTimeMs = await fetchResourceBoundMs(candidate.resourceId, 'first-time', tokenState);
    evaluated.push({
      resourceId: candidate.resourceId,
      name: candidate.name || candidate.classifier || label,
      classifier: candidate.classifier || classifier,
      active: candidate.active !== false,
      veName: candidate.veName || null,
      firstTimeMs,
      lastTimeMs,
    });
  }

  evaluated.sort((a, b) => {
    const aLast = a.lastTimeMs ?? -1;
    const bLast = b.lastTimeMs ?? -1;
    if (bLast !== aLast) return bLast - aLast;
    if (a.active !== b.active) return a.active ? -1 : 1;
    const aFirst = a.firstTimeMs ?? -1;
    const bFirst = b.firstTimeMs ?? -1;
    return bFirst - aFirst;
  });

  if (evaluated.length > 1) {
    console.log(`[${label}] Found ${evaluated.length} candidate resources; comparing last-time:`);
    for (const c of evaluated) {
      console.log(
        `  - ${c.resourceId} (${c.name}${c.veName ? ` / ${c.veName}` : ''}, active=${c.active}): ` +
          `first-time=${c.firstTimeMs ? toCanonicalUtcIso(c.firstTimeMs) : 'null'}, ` +
          `last-time=${c.lastTimeMs ? toCanonicalUtcIso(c.lastTimeMs) : 'null'}`
      );
    }
  }

  const selected = evaluated[0];
  console.log(
    `[${label}] Selected resource ${selected.resourceId} (${selected.name}): ` +
      `first-time=${selected.firstTimeMs ? toCanonicalUtcIso(selected.firstTimeMs) : 'null'}, ` +
      `last-time=${selected.lastTimeMs ? toCanonicalUtcIso(selected.lastTimeMs) : 'null'}`
  );

  return {
    ...selected,
    label,
    overridden: false,
    candidateCount: evaluated.length,
  };
}

async function resolveResources(tokenState) {
  const veResources = await discoverAllResources(tokenState);
  const byId = new Map(veResources.map((r) => [r.resourceId, { ...r }]));

  // Always merge /resource metadata so classifier and active flags are populated
  // (and any newly provisioned post-swap resources are also discovered).
  try {
    const detailed = await brightGet('/resource', tokenState);
    if (Array.isArray(detailed)) {
      for (const r of detailed) {
        if (!r || !r.resourceId) continue;
        const existing = byId.get(r.resourceId);
        if (existing) {
          byId.set(r.resourceId, {
            ...existing,
            classifier: r.classifier ?? existing.classifier,
            active: r.active !== undefined ? r.active : existing.active,
            dataSourceType: r.dataSourceType ?? existing.dataSourceType,
          });
        } else {
          byId.set(r.resourceId, { ...r });
        }
      }
    }
  } catch (err) {
    console.warn(`Warning: GET /resource metadata enrichment failed (${err.message || err}).`);
  }

  const allResources = Array.from(byId.values());

  const gas = await resolveFuelResource(
    {
      label: 'gas',
      classifier: 'gas.consumption',
      fallbackName: 'gas consumption',
      overrideEnvName: 'BRIGHT_GAS_RESOURCE_ID',
    },
    allResources,
    tokenState
  );

  const electricity = await resolveFuelResource(
    {
      label: 'electricity',
      classifier: 'electricity.consumption',
      fallbackName: 'electricity consumption',
      overrideEnvName: 'BRIGHT_ELEC_RESOURCE_ID',
    },
    allResources,
    tokenState
  );

  if (!gas && !electricity) {
    throw new Error('No gas.consumption or electricity.consumption resources found in Bright account.');
  }

  return { gas, electricity };
}

async function triggerCatchup(resource, tokenState, dryRun) {
  if (!resource) return { skipped: true, reason: 'no resource' };
  const endpoint = `/resource/${encodeURIComponent(resource.resourceId)}/catchup`;
  if (dryRun) {
    console.log(`[DRY RUN] Would trigger GET ${endpoint} for ${resource.label}`);
    return { skipped: true, dryRun: true };
  }
  try {
    const res = await brightGet(endpoint, tokenState);
    console.log(
      `[${resource.label}] Catchup triggered for ${resource.resourceId}: ${JSON.stringify(res)}`
    );
    return { ok: true, response: res };
  } catch (err) {
    console.warn(
      `Warning: Catchup failed for ${resource.label} (${resource.resourceId}): ${err.message || err}`
    );
    return { ok: false, error: err.message || String(err) };
  }
}

function buildSevenDayChunks(startMs, endMs) {
  const chunks = [];
  if (startMs > endMs) return chunks;

  let cursor = startMs;
  while (cursor <= endMs) {
    const chunkEnd = Math.min(endMs, cursor + SEVEN_DAYS_MS - HALF_HOUR_MS);
    chunks.push({ fromMs: cursor, toMs: chunkEnd });
    cursor = chunkEnd + HALF_HOUR_MS;
  }
  return chunks;
}

async function fetchFuelReadings(resource, requestedFromMs, requestedToMs, tokenState, refreshLastTime) {
  const emptyResult = {
    pointsByUtcIso: new Map(),
    firstTimeMs: resource?.firstTimeMs ?? null,
    lastTimeMs: resource?.lastTimeMs ?? null,
    effectiveFromMs: null,
    effectiveToMs: null,
    chunkCount: 0,
    discardedAfterLastTime: 0,
    discardedInvalid: 0,
    zeroCount: 0,
  };

  if (!resource) {
    return emptyResult;
  }

  // Always check last-time independently right before pulling readings
  const lastTimeMs = refreshLastTime
    ? await fetchResourceBoundMs(resource.resourceId, 'last-time', tokenState)
    : resource.lastTimeMs;
  const firstTimeMs = resource.firstTimeMs;

  emptyResult.lastTimeMs = lastTimeMs;
  emptyResult.firstTimeMs = firstTimeMs;

  if (lastTimeMs === null) {
    console.warn(
      `[${resource.label}] Skipping readings pull: last-time is unavailable (strict last-time guard).`
    );
    return emptyResult;
  }

  let effectiveFromMs = requestedFromMs;
  if (firstTimeMs !== null && firstTimeMs > effectiveFromMs) {
    effectiveFromMs = floorToHalfHourMs(firstTimeMs);
  } else {
    effectiveFromMs = floorToHalfHourMs(effectiveFromMs);
  }

  const clampedLastMs = floorToHalfHourMs(lastTimeMs);
  const effectiveToMs = Math.min(floorToHalfHourMs(requestedToMs), clampedLastMs);

  emptyResult.effectiveFromMs = effectiveFromMs;
  emptyResult.effectiveToMs = effectiveToMs;

  if (effectiveFromMs > effectiveToMs) {
    console.log(
      `[${resource.label}] No queryable range after clamping ` +
        `(effectiveFrom=${toCanonicalUtcIso(effectiveFromMs)} > effectiveTo=${toCanonicalUtcIso(effectiveToMs)}).`
    );
    return emptyResult;
  }

  const chunks = buildSevenDayChunks(effectiveFromMs, effectiveToMs);
  emptyResult.chunkCount = chunks.length;

  console.log(
    `[${resource.label}] Fetching PT30M readings from ${toCanonicalUtcIso(effectiveFromMs)} ` +
      `to ${toCanonicalUtcIso(effectiveToMs)} in ${chunks.length} chunk(s) ` +
      `(last-time=${toCanonicalUtcIso(lastTimeMs)})...`
  );

  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i];
    const query =
      `from=${formatGlowmarktUtc(chunk.fromMs)}` +
      `&to=${formatGlowmarktUtc(chunk.toMs)}` +
      `&period=PT30M&offset=0&function=sum`;
    const endpoint = `/resource/${encodeURIComponent(resource.resourceId)}/readings?${query}`;
    const res = await brightGet(endpoint, tokenState);
    const points = res?.data;

    if (!Array.isArray(points)) {
      console.warn(
        `[${resource.label}] Chunk ${i + 1}/${chunks.length} returned no data array.`
      );
      continue;
    }

    for (const point of points) {
      if (!Array.isArray(point) || point.length < 2) {
        emptyResult.discardedInvalid++;
        continue;
      }

      const rawMs = parseEpochMs(point[0]);
      if (rawMs === null) {
        emptyResult.discardedInvalid++;
        continue;
      }

      const slotMs = snapToHalfHourMs(rawMs);

      // Strict last-time guard: never keep readings after last-time
      if (slotMs > lastTimeMs) {
        emptyResult.discardedAfterLastTime++;
        continue;
      }

      // Guard against pre-first-time padding if first-time is known
      if (firstTimeMs !== null && slotMs < floorToHalfHourMs(firstTimeMs)) {
        emptyResult.discardedInvalid++;
        continue;
      }

      const rawVal = point[1];
      if (
        rawVal === null ||
        rawVal === undefined ||
        (typeof rawVal === 'string' && rawVal.trim() === '') ||
        typeof rawVal === 'boolean'
      ) {
        emptyResult.discardedInvalid++;
        continue;
      }

      const numericVal = Number(rawVal);
      if (!Number.isFinite(numericVal)) {
        emptyResult.discardedInvalid++;
        continue;
      }

      const utcIso = toCanonicalUtcIso(slotMs);
      emptyResult.pointsByUtcIso.set(utcIso, numericVal);
    }
  }

  for (const val of emptyResult.pointsByUtcIso.values()) {
    if (val === 0) emptyResult.zeroCount++;
  }

  console.log(
    `[${resource.label}] Retrieved ${emptyResult.pointsByUtcIso.size} confirmed slots ` +
      `(genuine 0.0: ${emptyResult.zeroCount}, discarded > last-time: ${emptyResult.discardedAfterLastTime}, ` +
      `discarded null/invalid: ${emptyResult.discardedInvalid}).`
  );

  return emptyResult;
}

function mergeFuelSeries(gasMap, elecMap) {
  const allKeys = new Set([...gasMap.keys(), ...elecMap.keys()]);
  const sortedKeys = Array.from(allKeys).sort((a, b) => a.localeCompare(b));

  return sortedKeys.map((utcTimestamp) => ({
    utcTimestamp,
    gasKwh: gasMap.has(utcTimestamp) ? gasMap.get(utcTimestamp) : '',
    elecKwh: elecMap.has(utcTimestamp) ? elecMap.get(utcTimestamp) : '',
  }));
}

async function fetchSmartMeterWindow(webAppUrl) {
  const separator = webAppUrl.includes('?') ? '&' : '?';
  const url = `${webAppUrl}${separator}action=smart_meter_window`;
  const res = await fetchWithRetry(url, {
    method: 'GET',
    redirect: 'follow',
  });

  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Web App smart_meter_window GET failed (${res.status}): ${text}`);
  }

  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`Web App smart_meter_window returned non-JSON response: ${text.slice(0, 300)}`);
  }

  if (data.status !== 'success') {
    throw new Error(`Web App smart_meter_window error: ${data.message || JSON.stringify(data)}`);
  }

  return data;
}

async function postSmartMeterUpsert(webAppUrl, intervals) {
  const totals = {
    batches: 0,
    added: 0,
    updatedRows: 0,
    gasCellsFilled: 0,
    elecCellsFilled: 0,
    duplicatesCollapsed: 0,
  };

  for (let offset = 0; offset < intervals.length; offset += UPSERT_BATCH_SIZE) {
    const batch = intervals.slice(offset, offset + UPSERT_BATCH_SIZE);
    const res = await fetchWithRetry(webAppUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        type: 'smart_meter_upsert',
        intervals: batch,
      }),
      redirect: 'follow',
    });

    const text = await res.text();
    if (!res.ok) {
      throw new Error(`Web App smart_meter_upsert POST failed (${res.status}): ${text}`);
    }

    let data;
    try {
      data = JSON.parse(text);
    } catch {
      throw new Error(`Web App smart_meter_upsert returned non-JSON response: ${text.slice(0, 300)}`);
    }

    if (data.status !== 'success') {
      throw new Error(`Web App smart_meter_upsert failed: ${data.message || JSON.stringify(data)}`);
    }

    totals.batches++;
    totals.added += Number(data.added || 0);
    totals.updatedRows += Number(data.updatedRows || 0);
    totals.gasCellsFilled += Number(data.gasCellsFilled || 0);
    totals.elecCellsFilled += Number(data.elecCellsFilled || 0);
    totals.duplicatesCollapsed += Number(data.duplicatesCollapsed || 0);
  }

  return totals;
}

async function main() {
  const cli = parseCliArgs(process.argv.slice(2));
  const mode = (cli.mode || optionalEnv('SYNC_MODE') || 'readings').toLowerCase();
  if (!['readings', 'catchup', 'both'].includes(mode)) {
    throw new Error(`Invalid mode "${mode}". Expected "readings", "catchup", or "both".`);
  }

  const dryRun = cli.dryRun || parseBooleanFlag(process.env.DRY_RUN);
  const fromInput = cli.fromDate ?? optionalEnv('FROM_DATE');
  const toInput = cli.toDate ?? optionalEnv('TO_DATE');

  const explicitFromMs = parseDateInput(fromInput, false);
  const explicitToMs = parseDateInput(toInput, true);

  if (explicitFromMs !== null && explicitToMs !== null && explicitFromMs > explicitToMs) {
    throw new Error(
      `from_date (${toCanonicalUtcIso(explicitFromMs)}) must be on or before to_date (${toCanonicalUtcIso(explicitToMs)}).`
    );
  }

  console.log(
    `Smart Meter Sync starting (mode=${mode}, dryRun=${dryRun}` +
      `${explicitFromMs !== null ? `, from=${toCanonicalUtcIso(explicitFromMs)}` : ''}` +
      `${explicitToMs !== null ? `, to=${toCanonicalUtcIso(explicitToMs)}` : ''})...`
  );

  const tokenState = { token: await getBrightToken() };
  const resources = await resolveResources(tokenState);

  if (mode === 'catchup' || mode === 'both') {
    await Promise.all([
      triggerCatchup(resources.gas, tokenState, dryRun),
      triggerCatchup(resources.electricity, tokenState, dryRun),
    ]);
    if (mode === 'catchup') {
      console.log('Catchup mode complete.');
      return;
    }
    console.log(
      'Note: mode=both continues immediately to /readings; newly requested DCC catchup data may take ~90 minutes to appear.'
    );
  }

  let gasRequestedFromMs = explicitFromMs;
  let elecRequestedFromMs = explicitFromMs;

  if (explicitFromMs === null) {
    const webAppUrl = requireEnv('WEB_APP_URL');
    console.log('Querying Apps Script smart_meter_window for rolling 14-day gaps...');
    const windowInfo = await fetchSmartMeterWindow(webAppUrl);
    console.log(
      `Window scan (${windowInfo.windowStartUtc} to ${windowInfo.windowEndUtc}): ` +
        `gas.fromUtc=${windowInfo.gas?.fromUtc} (blanks=${windowInfo.gas?.blankCount ?? 0}), ` +
        `electricity.fromUtc=${windowInfo.electricity?.fromUtc} (blanks=${windowInfo.electricity?.blankCount ?? 0})`
    );
    gasRequestedFromMs = parseDateInput(windowInfo.gas?.fromUtc || windowInfo.fallbackFromUtc, false);
    elecRequestedFromMs = parseDateInput(
      windowInfo.electricity?.fromUtc || windowInfo.fallbackFromUtc,
      false
    );
  }

  const requestedToMs = explicitToMs !== null ? explicitToMs : Date.now();
  const refreshLastTime = mode === 'both';

  const [gasResult, elecResult] = await Promise.all([
    fetchFuelReadings(resources.gas, gasRequestedFromMs, requestedToMs, tokenState, refreshLastTime),
    fetchFuelReadings(
      resources.electricity,
      elecRequestedFromMs,
      requestedToMs,
      tokenState,
      refreshLastTime
    ),
  ]);

  const mergedIntervals = mergeFuelSeries(gasResult.pointsByUtcIso, elecResult.pointsByUtcIso);

  console.log('\n--- Smart Meter Sync Summary ---');
  console.log(
    `Gas resource:         ${resources.gas ? resources.gas.resourceId : 'none'} ` +
      `(first-time=${gasResult.firstTimeMs ? toCanonicalUtcIso(gasResult.firstTimeMs) : 'null'}, ` +
      `last-time=${gasResult.lastTimeMs ? toCanonicalUtcIso(gasResult.lastTimeMs) : 'null'})`
  );
  console.log(
    `Electricity resource: ${resources.electricity ? resources.electricity.resourceId : 'none'} ` +
      `(first-time=${elecResult.firstTimeMs ? toCanonicalUtcIso(elecResult.firstTimeMs) : 'null'}, ` +
      `last-time=${elecResult.lastTimeMs ? toCanonicalUtcIso(elecResult.lastTimeMs) : 'null'})`
  );
  console.log(`Combined intervals:   ${mergedIntervals.length}`);

  if (mergedIntervals.length > 0) {
    const firstThree = mergedIntervals.slice(0, 3);
    const lastThree = mergedIntervals.slice(-3);
    console.log('First 3 slots:', JSON.stringify(firstThree, null, 2));
    console.log('Last 3 slots:', JSON.stringify(lastThree, null, 2));
  }

  if (dryRun) {
    console.log('[DRY RUN] Skipping Google Apps Script Web App upsert.');
    return;
  }

  if (mergedIntervals.length === 0) {
    console.log('No confirmed half-hour intervals to upsert.');
    return;
  }

  const webAppUrl = requireEnv('WEB_APP_URL');
  const upsertResult = await postSmartMeterUpsert(webAppUrl, mergedIntervals);
  console.log('Web App smart_meter_upsert result:', JSON.stringify(upsertResult));
}

if (require.main === module) {
  main().catch((err) => {
    console.error('Error:', err.message || err);
    process.exit(1);
  });
}

module.exports = {
  buildSevenDayChunks,
  mergeFuelSeries,
  parseDateInput,
  parseEpochMs,
  snapToHalfHourMs,
  toCanonicalUtcIso,
};
