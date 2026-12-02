const fs = require('fs');
const path = require('path');
const readline = require('readline');

const ENV_FILE_PATH = path.join(__dirname, '.env');
if (fs.existsSync(ENV_FILE_PATH)) {
  require('dotenv').config({ path: ENV_FILE_PATH });
}

const {
  CognitoUserPool,
  CognitoUser,
  CognitoRefreshToken,
  AuthenticationDetails,
} = require('amazon-cognito-identity-js');

const DEFAULT_USER_POOL_ID = 'eu-west-1_SamNfoWtf';
const DEFAULT_CLIENT_ID = '3rl4i0ajrmtdm8sbre54p9dvd9';
const HIVE_SSO_URL = 'https://sso.hivehome.com/';
const HIVE_NODES_ALL_URL =
  'https://beekeeper-uk.hivehome.com/1.0/nodes/all?products=true&devices=true&actions=true';
const HIVE_PRODUCTS_URL = 'https://beekeeper-uk.hivehome.com/1.0/products';
const TOKENS_FILE_PATH = path.join(__dirname, 'hive-tokens.json');

const BRIGHT_API_BASE = 'https://api.glowmarkt.com/api/v0-1';
const BRIGHT_APP_ID = 'b0f1b774-a586-4f72-9edd-27ead8aa7a8d';
const BRIGHT_TOKENS_FILE_PATH = path.join(__dirname, 'bright-tokens.json');

const IS_GITHUB_ACTIONS = process.env.GITHUB_ACTIONS === 'true';

class MemoryStorage {
  constructor(initialData = {}) {
    this.data = { ...initialData };
  }

  setItem(key, value) {
    this.data[key] = String(value);
    return this.data[key];
  }

  getItem(key) {
    return Object.prototype.hasOwnProperty.call(this.data, key)
      ? this.data[key]
      : null;
  }

  removeItem(key) {
    delete this.data[key];
  }

  clear() {
    this.data = {};
  }

  toJSON() {
    return { ...this.data };
  }
}

function requireEnv(name) {
  const value = process.env[name];
  if (!value || !value.trim()) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value.trim();
}

function promptLine(message) {
  if (process.env.CI || !process.stdin.isTTY) {
    return Promise.reject(
      new Error(
        `Interactive prompt required in non-interactive environment: ${message} ` +
          '(If Hive requires 2FA in GitHub Actions, add a HIVE_TOKENS_JSON secret containing your local fetcher/hive-tokens.json.)'
      )
    );
  }
  return new Promise((resolve) => {
    console.log(message);
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
    });
    rl.question('> ', (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

function loadCachedTokens() {
  if (process.env.HIVE_TOKENS_JSON && process.env.HIVE_TOKENS_JSON.trim()) {
    try {
      return JSON.parse(process.env.HIVE_TOKENS_JSON);
    } catch (err) {
      console.warn(
        `Warning: Could not parse HIVE_TOKENS_JSON env var (${err.message}); ignoring.`
      );
    }
  }
  if (!fs.existsSync(TOKENS_FILE_PATH)) {
    return null;
  }
  try {
    const raw = fs.readFileSync(TOKENS_FILE_PATH, 'utf8');
    return JSON.parse(raw);
  } catch (err) {
    console.warn(`Warning: Could not parse ${TOKENS_FILE_PATH} (${err.message}); ignoring cache.`);
    return null;
  }
}

function saveCachedTokens(tokenRecord) {
  try {
    fs.writeFileSync(
      TOKENS_FILE_PATH,
      JSON.stringify(tokenRecord, null, 2) + '\n',
      'utf8'
    );
    if (!IS_GITHUB_ACTIONS) {
      console.log(`Cached Hive Cognito tokens and device info to ${TOKENS_FILE_PATH}`);
    }
  } catch (err) {
    console.warn(`Warning: Could not write ${TOKENS_FILE_PATH} (${err.message}); continuing.`);
  }
}

function createStorageFromCache(cached, clientId) {
  const storage = new MemoryStorage(cached?.cognitoStorage || {});
  if (cached) {
    const cognitoUserKey = cached.cognitoUsername || cached.username;
    const keyPrefix = `CognitoIdentityServiceProvider.${clientId}`;
    if (cognitoUserKey) {
      storage.setItem(`${keyPrefix}.LastAuthUser`, cognitoUserKey);
      const userPrefix = `${keyPrefix}.${cognitoUserKey}`;
      if (cached.refreshToken) {
        storage.setItem(`${userPrefix}.refreshToken`, cached.refreshToken);
      }
      if (cached.deviceKey) {
        storage.setItem(`${userPrefix}.deviceKey`, cached.deviceKey);
      }
      if (cached.deviceGroupKey) {
        storage.setItem(`${userPrefix}.deviceGroupKey`, cached.deviceGroupKey);
      }
      if (cached.randomPassword) {
        storage.setItem(`${userPrefix}.randomPasswordKey`, cached.randomPassword);
      }
    }
  }
  return storage;
}

async function getHiveCognitoConfig(cached) {
  if (cached?.userPoolId && cached?.clientId) {
    return {
      UserPoolId: cached.userPoolId,
      ClientId: cached.clientId,
    };
  }
  try {
    const res = await fetch(HIVE_SSO_URL);
    if (res.ok) {
      const html = await res.text();
      const poolMatch = html.match(/eu-west-1_[A-Za-z0-9]+/);
      const clientMatch = html.match(/HiveSSOPublicCognitoClientId['":\s]+['"]([a-z0-9]+)['"]/i);
      return {
        UserPoolId: poolMatch ? poolMatch[0] : DEFAULT_USER_POOL_ID,
        ClientId: clientMatch ? clientMatch[1] : DEFAULT_CLIENT_ID,
      };
    }
  } catch {
    // Fall back to known Hive UK Cognito pool/client IDs
  }
  return {
    UserPoolId: DEFAULT_USER_POOL_ID,
    ClientId: DEFAULT_CLIENT_ID,
  };
}

function rememberDeviceIfAvailable(cognitoUser) {
  if (!cognitoUser.deviceKey) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    cognitoUser.setDeviceStatusRemembered({
      onSuccess() {
        if (!IS_GITHUB_ACTIONS) {
          console.log(`Marked Cognito device as remembered (${cognitoUser.deviceKey}).`);
        }
        resolve();
      },
      onFailure(err) {
        console.warn(`Warning: Could not mark device as remembered (${err.message || err}).`);
        resolve();
      },
    });
  });
}

function buildTokenRecord(username, poolConfig, cognitoUser, session, storage, previousCache) {
  const cognitoUsername = cognitoUser.getUsername();
  const userPrefix = `CognitoIdentityServiceProvider.${poolConfig.ClientId}.${cognitoUsername}`;
  const refreshToken =
    session.getRefreshToken()?.getToken() || previousCache?.refreshToken || null;
  const deviceKey =
    cognitoUser.deviceKey ||
    storage.getItem(`${userPrefix}.deviceKey`) ||
    previousCache?.deviceKey ||
    null;
  const deviceGroupKey =
    cognitoUser.deviceGroupKey ||
    storage.getItem(`${userPrefix}.deviceGroupKey`) ||
    previousCache?.deviceGroupKey ||
    null;
  const randomPassword =
    cognitoUser.randomPassword ||
    storage.getItem(`${userPrefix}.randomPasswordKey`) ||
    previousCache?.randomPassword ||
    null;

  return {
    username,
    cognitoUsername,
    userPoolId: poolConfig.UserPoolId,
    clientId: poolConfig.ClientId,
    refreshToken,
    deviceKey,
    deviceGroupKey,
    randomPassword,
    updatedAt: new Date().toISOString(),
    cognitoStorage: storage.toJSON(),
  };
}

function refreshWithCachedToken(cached, poolConfig, storage) {
  return new Promise((resolve, reject) => {
    const userPool = new CognitoUserPool({
      ...poolConfig,
      Storage: storage,
    });
    const cognitoUser = new CognitoUser({
      Username: cached.cognitoUsername || cached.username,
      Pool: userPool,
      Storage: storage,
    });
    if (cached.deviceKey) {
      cognitoUser.deviceKey = cached.deviceKey;
    }

    const refreshToken = new CognitoRefreshToken({
      RefreshToken: cached.refreshToken,
    });

    cognitoUser.refreshSession(refreshToken, (err, session) => {
      if (err) {
        return reject(err);
      }
      const record = buildTokenRecord(
        cached.username,
        poolConfig,
        cognitoUser,
        session,
        storage,
        cached
      );
      saveCachedTokens(record);
      return resolve({
        idToken: session.getIdToken().getJwtToken(),
        accessToken: session.getAccessToken().getJwtToken(),
        refreshToken: session.getRefreshToken().getToken() || cached.refreshToken,
      });
    });
  });
}

function authenticateWithCognito(username, password, poolConfig, storage, previousCache) {
  return new Promise((resolve, reject) => {
    const userPool = new CognitoUserPool({
      ...poolConfig,
      Storage: storage,
    });
    const cognitoUser = new CognitoUser({
      Username: username,
      Pool: userPool,
      Storage: storage,
    });
    const authDetails = new AuthenticationDetails({
      Username: username,
      Password: password,
    });

    const authCallbacks = {
      async onSuccess(session) {
        await rememberDeviceIfAvailable(cognitoUser);
        const record = buildTokenRecord(
          username,
          poolConfig,
          cognitoUser,
          session,
          storage,
          previousCache
        );
        saveCachedTokens(record);
        resolve({
          idToken: session.getIdToken().getJwtToken(),
          accessToken: session.getAccessToken().getJwtToken(),
          refreshToken: session.getRefreshToken().getToken(),
        });
      },
      onFailure(err) {
        reject(new Error(`Hive Cognito authentication failed: ${err.message || err}`));
      },
      async mfaRequired(challengeName, challengeParameters) {
        try {
          const dest = challengeParameters?.CODE_DELIVERY_DESTINATION;
          const medium = challengeParameters?.CODE_DELIVERY_DELIVERY_MEDIUM;
          const details = [medium, dest].filter(Boolean).join(' to ');
          const code = await promptLine(
            `Hive 2FA required (${challengeName}${details ? ` - sent via ${details}` : ''}). Enter verification code:`
          );
          cognitoUser.sendMFACode(code, authCallbacks, challengeName);
        } catch (err) {
          reject(err);
        }
      },
      async totpRequired(challengeName) {
        try {
          const code = await promptLine(
            `Hive 2FA required (${challengeName}). Enter authenticator app code:`
          );
          cognitoUser.sendMFACode(code, authCallbacks, challengeName);
        } catch (err) {
          reject(err);
        }
      },
      async selectMFAType(challengeName, challengeParameters) {
        try {
          const choices = challengeParameters?.MFAS_CAN_CHOOSE || 'SMS_MFA';
          const answer = await promptLine(
            `Hive requires MFA type selection (${choices}). Enter MFA type (e.g. SMS_MFA or SOFTWARE_TOKEN_MFA):`
          );
          cognitoUser.sendMFASelectionAnswer(answer || 'SMS_MFA', authCallbacks);
        } catch (err) {
          reject(err);
        }
      },
      async customChallenge(challengeParameters) {
        try {
          const dest =
            challengeParameters?.CODE_DELIVERY_DESTINATION ||
            challengeParameters?.destination ||
            challengeParameters?.email ||
            '';
          const code = await promptLine(
            `Hive 2FA verification required${dest ? ` (sent to ${dest})` : ''}. Enter verification code:`
          );
          cognitoUser.sendCustomChallengeAnswer(code, authCallbacks);
        } catch (err) {
          reject(err);
        }
      },
      newPasswordRequired() {
        reject(new Error('Hive account requires a password change before logging in.'));
      },
    };

    cognitoUser.authenticateUser(authDetails, authCallbacks);
  });
}

async function getHiveTokens() {
  const cached = loadCachedTokens();
  const poolConfig = await getHiveCognitoConfig(cached);
  const storage = createStorageFromCache(cached, poolConfig.ClientId);

  if (cached?.refreshToken) {
    console.log('Refreshing Hive session using cached Cognito refresh token...');
    try {
      return await refreshWithCachedToken(cached, poolConfig, storage);
    } catch (err) {
      console.warn(
        `Warning: Cached session refresh failed (${err.message || err}). Falling back to interactive login...`
      );
    }
  }

  const hiveUsername = requireEnv('HIVE_USERNAME');
  const hivePassword = requireEnv('HIVE_PASSWORD');
  console.log('Authenticating with Hive via AWS Cognito...');
  return authenticateWithCognito(hiveUsername, hivePassword, poolConfig, storage, cached);
}

async function fetchHiveThermostat() {
  const tokens = await getHiveTokens();

  const headers = {
    authorization: tokens.idToken,
    Accept: '*/*',
    'Content-Type': 'application/json',
  };

  let products = null;
  const nodesRes = await fetch(HIVE_NODES_ALL_URL, { headers });

  if (nodesRes.ok) {
    const nodesData = await nodesRes.json();
    products = Array.isArray(nodesData) ? nodesData : nodesData.products;
  } else {
    const productsRes = await fetch(HIVE_PRODUCTS_URL, { headers });
    if (!productsRes.ok) {
      const nodesBody = await nodesRes.text().catch(() => '');
      const prodBody = await productsRes.text().catch(() => '');
      throw new Error(
        `Hive API request failed (nodes/all: ${nodesRes.status} ${nodesBody}; products: ${productsRes.status} ${prodBody})`
      );
    }
    products = await productsRes.json();
  }

  if (!Array.isArray(products)) {
    throw new Error('Unexpected Hive API response: products list missing');
  }

  const heatingProducts = products.filter((p) => p && p.type === 'heating');
  const thermostat =
    heatingProducts.find(
      (p) => p.props && typeof p.props.temperature === 'number'
    ) || heatingProducts[0];

  if (!thermostat) {
    const types = products.map((p) => p && p.type).filter(Boolean);
    throw new Error(`No heating thermostat found in Hive products (found types: ${types.join(', ') || 'none'})`);
  }

  const targetTemp = thermostat.state?.target ?? null;
  const currentTemp = thermostat.props?.temperature ?? null;
  const heatingState =
    typeof thermostat.props?.working === 'boolean'
      ? thermostat.props.working
        ? 'ON'
        : 'OFF'
      : thermostat.state?.status ?? thermostat.state?.mode ?? 'UNKNOWN';
  const heatingMode =
    typeof thermostat.state?.boost === 'number' && thermostat.state.boost > 0
      ? 'BOOST'
      : thermostat.state?.mode ?? null;
  const boostMinsLeft = thermostat.state?.boost ?? 0;
  const optimumStartActive = Boolean(thermostat.props?.readyBy);

  return {
    targetTemp,
    currentTemp,
    heatingState,
    heatingMode,
    boostMinsLeft,
    optimumStartActive,
  };
}

const OPEN_METEO_CURRENT_FIELDS = [
  'temperature_2m',
  'relative_humidity_2m',
  'weather_code',
  'cloud_cover',
  'wind_speed_10m',
  'wind_gusts_10m',
  'wind_direction_10m',
].join(',');

const WMO_WEATHER_CODES = {
  0: 'Clear sky',
  1: 'Mainly clear',
  2: 'Partly cloudy',
  3: 'Overcast',
  45: 'Fog',
  48: 'Freezing fog',
  51: 'Light drizzle',
  53: 'Moderate drizzle',
  55: 'Dense drizzle',
  56: 'Light freezing drizzle',
  57: 'Dense freezing drizzle',
  61: 'Light rain',
  63: 'Moderate rain',
  65: 'Heavy rain',
  66: 'Light freezing rain',
  67: 'Heavy freezing rain',
  71: 'Light snow',
  73: 'Moderate snow',
  75: 'Heavy snow',
  77: 'Snow grains',
  80: 'Light rain showers',
  81: 'Moderate rain showers',
  82: 'Heavy rain showers',
  85: 'Light snow showers',
  86: 'Heavy snow showers',
  95: 'Thunderstorm',
  96: 'Thunderstorm with light hail',
  99: 'Thunderstorm with heavy hail',
};

function describeWmoWeatherCode(code) {
  if (typeof code !== 'number' || !Number.isFinite(code)) {
    return 'unknown';
  }
  return WMO_WEATHER_CODES[code] ?? `Weather code ${code}`;
}

async function fetchWeather(weatherLat, weatherLon) {
  const params = new URLSearchParams({
    latitude: String(weatherLat),
    longitude: String(weatherLon),
    current: OPEN_METEO_CURRENT_FIELDS,
    wind_speed_unit: 'mph',
    timezone: 'Europe/London',
  });
  const url = `https://api.open-meteo.com/v1/forecast?${params.toString()}`;

  const res = await fetch(url);
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Open-Meteo request failed (${res.status}): ${body}`);
  }

  const data = await res.json();
  const current = data.current || {};
  const outdoorTemp =
    typeof current.temperature_2m === 'number' ? current.temperature_2m : null;
  const weatherCode =
    typeof current.weather_code === 'number' ? current.weather_code : null;
  const weatherCondition = describeWmoWeatherCode(weatherCode);
  const windSpeedMph =
    typeof current.wind_speed_10m === 'number'
      ? Math.round(current.wind_speed_10m * 10) / 10
      : null;
  const windGustsMph =
    typeof current.wind_gusts_10m === 'number'
      ? Math.round(current.wind_gusts_10m * 10) / 10
      : null;
  const windDirectionDeg =
    typeof current.wind_direction_10m === 'number'
      ? current.wind_direction_10m
      : null;
  const cloudsPct =
    typeof current.cloud_cover === 'number' ? current.cloud_cover : null;
  const outdoorHumidityPct =
    typeof current.relative_humidity_2m === 'number'
      ? current.relative_humidity_2m
      : null;

  return {
    outdoorTemp,
    weatherCondition,
    weatherCode,
    windSpeedMph,
    windGustsMph,
    windDirectionDeg,
    cloudsPct,
    outdoorHumidityPct,
    observedAt: current.time ?? null,
  };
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

  const res = await fetch(`${BRIGHT_API_BASE}/auth`, {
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
    fetch(`${BRIGHT_API_BASE}${endpoint}`, {
      headers: {
        'Content-Type': 'application/json',
        applicationId: BRIGHT_APP_ID,
        token,
      },
    });

  let res = await send(tokenState.token);
  if (res.status === 401 || res.status === 403) {
    console.warn(`Bright returned ${res.status}; re-authenticating...`);
    tokenState.token = await authenticateBright();
    res = await send(tokenState.token);
  }

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Bright GET ${endpoint} failed (${res.status}): ${body}`);
  }

  return res.json();
}

function formatGlowmarktUtc(date) {
  return date.toISOString().slice(0, 19);
}

async function fetchBrightMeterIntervals() {
  const tokenState = { token: await getBrightToken() };
  const entities = await brightGet('/virtualentity', tokenState);

  if (!Array.isArray(entities) || entities.length === 0) {
    throw new Error('No virtual entities found in Bright account');
  }

  const allResources = [];
  for (const entity of entities) {
    if (Array.isArray(entity.resources) && entity.resources.length > 0) {
      allResources.push(...entity.resources);
    } else if (entity.veId) {
      const entityResources = await brightGet(
        `/virtualentity/${encodeURIComponent(entity.veId)}/resources`,
        tokenState
      );
      if (Array.isArray(entityResources)) {
        allResources.push(...entityResources);
      }
    }
  }

  const findResource = (list, classifier, fallbackName) =>
    list.find((r) => r && r.classifier === classifier) ||
    list.find((r) => r && typeof r.name === 'string' && r.name.toLowerCase() === fallbackName);

  let gasResource = findResource(allResources, 'gas.consumption', 'gas consumption');
  let elecResource = findResource(
    allResources,
    'electricity.consumption',
    'electricity consumption'
  );

  if (!gasResource || !elecResource) {
    const detailedResources = await brightGet('/resource', tokenState);
    if (Array.isArray(detailedResources)) {
      if (!gasResource) {
        gasResource = findResource(detailedResources, 'gas.consumption', 'gas consumption');
      }
      if (!elecResource) {
        elecResource = findResource(
          detailedResources,
          'electricity.consumption',
          'electricity consumption'
        );
      }
    }
  }

  if (!gasResource && !elecResource) {
    const labels = allResources
      .map((r) => r && (r.classifier || r.name))
      .filter(Boolean);
    throw new Error(
      `No gas.consumption or electricity.consumption resources found (found: ${labels.join(', ') || 'none'})`
    );
  }

  const triggerCatchup = async (resource, label) => {
    if (!resource) return;
    try {
      await brightGet(`/resource/${encodeURIComponent(resource.resourceId)}/catchup`, tokenState);
    } catch (err) {
      console.warn(`Warning: Bright catchup for ${label} failed (${err.message || err}).`);
    }
  };

  const fetchLastTimeMs = async (resource, label) => {
    if (!resource) return null;
    try {
      const res = await brightGet(
        `/resource/${encodeURIComponent(resource.resourceId)}/last-time`,
        tokenState
      );
      const rawTs = Number(res?.data?.lastTs);
      if (!Number.isFinite(rawTs)) return null;
      return rawTs > 1e12 ? rawTs : rawTs * 1000;
    } catch (err) {
      console.warn(`Warning: Bright last-time for ${label} failed (${err.message || err}).`);
      return null;
    }
  };

  await Promise.all([
    triggerCatchup(gasResource, 'gas.consumption'),
    triggerCatchup(elecResource, 'electricity.consumption'),
  ]);

  const now = new Date();
  const fromDate = new Date(now.getTime() - 48 * 60 * 60 * 1000);
  const query =
    `from=${formatGlowmarktUtc(fromDate)}` +
    `&to=${formatGlowmarktUtc(now)}` +
    `&period=PT30M&offset=0&function=sum`;

  const [gasLastMs, elecLastMs, gasData, elecData] = await Promise.all([
    fetchLastTimeMs(gasResource, 'gas.consumption'),
    fetchLastTimeMs(elecResource, 'electricity.consumption'),
    gasResource
      ? brightGet(`/resource/${encodeURIComponent(gasResource.resourceId)}/readings?${query}`, tokenState)
      : Promise.resolve(null),
    elecResource
      ? brightGet(`/resource/${encodeURIComponent(elecResource.resourceId)}/readings?${query}`, tokenState)
      : Promise.resolve(null),
  ]);

  const byTimestamp = new Map();

  const addSeries = (seriesData, field, lastValidMs) => {
    const points = seriesData?.data;
    if (!Array.isArray(points)) return;
    for (const point of points) {
      if (!Array.isArray(point) || point.length < 2) continue;
      const rawTs = Number(point[0]);
      if (!Number.isFinite(rawTs)) continue;
      const ms = rawTs > 1e12 ? rawTs : rawTs * 1000;
      const val = point[1] !== null && point[1] !== undefined ? Number(point[1]) : null;
      let numericVal = val !== null && Number.isFinite(val) ? val : null;

      // Glowmarkt fills delayed/unreported intervals after lastTs with 0; treat as null so we never emit fake 0s
      if (lastValidMs !== null && ms > lastValidMs && numericVal === 0) {
        numericVal = null;
      }

      if (numericVal === null) continue;

      const iso = new Date(ms).toISOString();
      if (!byTimestamp.has(iso)) {
        byTimestamp.set(iso, { timestamp: iso, gasKwh: null, elecKwh: null });
      }
      const existing = byTimestamp.get(iso)[field];
      if (existing !== null && existing > 0 && numericVal === 0) {
        continue;
      }
      byTimestamp.get(iso)[field] = numericVal;
    }
  };

  addSeries(gasData, 'gasKwh', gasLastMs);
  addSeries(elecData, 'elecKwh', elecLastMs);

  return Array.from(byTimestamp.values())
    .filter((entry) => entry.gasKwh !== null || entry.elecKwh !== null)
    .sort((a, b) => a.timestamp.localeCompare(b.timestamp));
}

async function postToWebApp(webAppUrl, payload) {
  const res = await fetch(webAppUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
    redirect: 'follow',
  });

  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Web App POST failed (${res.status}): ${text}`);
  }

  try {
    return JSON.parse(text);
  } catch {
    return { rawResponse: text };
  }
}

async function main() {
  const weatherLat = requireEnv('WEATHER_LAT');
  const weatherLon = requireEnv('WEATHER_LON');
  const webAppUrl = requireEnv('WEB_APP_URL');

  if (!IS_GITHUB_ACTIONS) {
    console.log('Fetching Hive thermostat data...');
  }
  const hive = await fetchHiveThermostat();
  if (IS_GITHUB_ACTIONS) {
    console.log('Hive fetched.');
  } else {
    console.log('Hive data:', hive);
  }

  if (!IS_GITHUB_ACTIONS) {
    console.log(`Fetching Open-Meteo weather data for lat=${weatherLat}, lon=${weatherLon}...`);
  }
  const weather = await fetchWeather(weatherLat, weatherLon);
  if (IS_GITHUB_ACTIONS) {
    console.log('Weather fetched.');
  } else {
    console.log('Weather data:', weather);
  }

  const forceBright = process.argv.includes('--force-bright');
  const utcMinutes = new Date().getUTCMinutes();
  const shouldFetchBright = forceBright || utcMinutes < 15;

  let meterIntervals = null;
  if (shouldFetchBright) {
    try {
      if (!IS_GITHUB_ACTIONS) {
        console.log(
          `Fetching Bright (Glowmarkt) smart meter data (${
            forceBright ? '--force-bright flag set' : `UTC minute ${utcMinutes} < 15`
          })...`
        );
      }
      meterIntervals = await fetchBrightMeterIntervals();
      if (IS_GITHUB_ACTIONS) {
        console.log('Bright fetched.');
      } else {
        console.log(`Bright data: ${meterIntervals.length} half-hourly intervals retrieved.`);
      }
    } catch (err) {
      console.warn(
        `Warning: Bright smart meter fetch failed (${err.message || err}). Continuing without meter data.`
      );
    }
  } else if (IS_GITHUB_ACTIONS) {
    console.log('Bright skipped.');
  } else {
    console.log(
      `Skipping Bright (Glowmarkt) smart meter fetch (UTC minute ${utcMinutes} >= 15; pass --force-bright to override).`
    );
  }

  const payload = {
    targetTemp: hive.targetTemp,
    currentTemp: hive.currentTemp,
    heatingState: hive.heatingState,
    outdoorTemp: weather.outdoorTemp,
    weatherCondition: weather.weatherCondition,
    heatingMode: hive.heatingMode,
    boostMinsLeft: hive.boostMinsLeft,
    optimumStartActive: hive.optimumStartActive,
    windSpeedMph: weather.windSpeedMph,
    cloudsPct: weather.cloudsPct,
    outdoorHumidityPct: weather.outdoorHumidityPct,
    windGustsMph: weather.windGustsMph,
    windDirectionDeg: weather.windDirectionDeg,
  };

  if (shouldFetchBright && Array.isArray(meterIntervals) && meterIntervals.length > 0) {
    payload.meterIntervals = meterIntervals;
  }

  if (!IS_GITHUB_ACTIONS) {
    console.log(
      'Posting payload to Google Apps Script Web App:',
      JSON.stringify({
        targetTemp: payload.targetTemp,
        currentTemp: payload.currentTemp,
        heatingState: payload.heatingState,
        outdoorTemp: payload.outdoorTemp,
        weatherCondition: payload.weatherCondition,
        heatingMode: payload.heatingMode,
        boostMinsLeft: payload.boostMinsLeft,
        optimumStartActive: payload.optimumStartActive,
        windSpeedMph: payload.windSpeedMph,
        cloudsPct: payload.cloudsPct,
        outdoorHumidityPct: payload.outdoorHumidityPct,
        windGustsMph: payload.windGustsMph,
        windDirectionDeg: payload.windDirectionDeg,
        meterIntervalsCount: Array.isArray(payload.meterIntervals)
          ? payload.meterIntervals.length
          : 'omitted',
      })
    );
  }
  const webAppResponse = await postToWebApp(webAppUrl, payload);
  if (IS_GITHUB_ACTIONS) {
    if (webAppResponse && webAppResponse.status === 'error') {
      throw new Error(`Web App sync failed: ${webAppResponse.message || 'unknown error'}`);
    }
    console.log('Web App sync succeeded.');
  } else {
    console.log('Web App response:', JSON.stringify(webAppResponse));
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error('Error:', err.message || err);
    process.exit(1);
  });
}

module.exports = {
  fetchWeather,
  describeWmoWeatherCode,
};
