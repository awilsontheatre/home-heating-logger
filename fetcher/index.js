const dns = require('dns');
dns.setDefaultResultOrder('ipv4first');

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

const IS_GITHUB_ACTIONS = process.env.GITHUB_ACTIONS === 'true';

const DEFAULT_RETRY_ATTEMPTS = 3;
const DEFAULT_FETCH_TIMEOUT_MS = 20000;
const RETRY_DELAYS_MS = [2000, 3000];

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatErrorWithCause(err) {
  if (!err) return 'unknown error';
  const base = err.message || String(err);
  const cause = err.cause;
  if (!cause) return base;

  const causeParts = [];
  if (cause.code) causeParts.push(`code=${cause.code}`);
  if (cause.message && cause.message !== base) {
    causeParts.push(cause.message);
  } else if (typeof cause === 'string' && cause !== base) {
    causeParts.push(cause);
  }

  if (Array.isArray(cause.errors) && cause.errors.length > 0) {
    const inner = cause.errors
      .map((e) => [e?.code, e?.message].filter(Boolean).join(': '))
      .filter(Boolean);
    if (inner.length > 0) {
      causeParts.push(`errors=[${inner.join('; ')}]`);
    }
  }

  if (causeParts.length === 0) {
    return base;
  }
  return `${base} (cause: ${causeParts.join(', ')})`;
}

async function fetchWithRetry(url, options = {}, stepLabel = 'HTTP request', retryConfig = {}) {
  const maxAttempts = retryConfig.maxAttempts ?? DEFAULT_RETRY_ATTEMPTS;
  const timeoutMs = retryConfig.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;

  let lastError = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const res = await fetch(url, {
        ...options,
        signal: AbortSignal.timeout(timeoutMs),
      });

      // Retry only transient 5xx responses; never retry 4xx (including auth errors)
      if (res.status >= 500 && res.status <= 599 && attempt < maxAttempts) {
        const delayMs = RETRY_DELAYS_MS[attempt - 1] ?? 3000;
        console.warn(
          `[${stepLabel}] Transient HTTP ${res.status} (attempt ${attempt}/${maxAttempts}); retrying in ${delayMs}ms...`
        );
        await res.text().catch(() => '');
        await sleep(delayMs);
        continue;
      }

      return res;
    } catch (err) {
      lastError = err;
      const errDetail = formatErrorWithCause(err);
      if (attempt < maxAttempts) {
        const delayMs = RETRY_DELAYS_MS[attempt - 1] ?? 3000;
        console.warn(
          `[${stepLabel}] Transient network/timeout error (attempt ${attempt}/${maxAttempts}: ${errDetail}); retrying in ${delayMs}ms...`
        );
        await sleep(delayMs);
        continue;
      }
      throw new Error(
        `${stepLabel} failed after ${maxAttempts} attempts: ${errDetail}`
      );
    }
  }

  throw new Error(
    `${stepLabel} failed after ${maxAttempts} attempts: ${formatErrorWithCause(lastError)}`
  );
}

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
  const nodesRes = await fetchWithRetry(HIVE_NODES_ALL_URL, { headers }, 'Hive API (nodes/all)');

  if (nodesRes.ok) {
    const nodesData = await nodesRes.json();
    products = Array.isArray(nodesData) ? nodesData : nodesData.products;
  } else {
    const productsRes = await fetchWithRetry(HIVE_PRODUCTS_URL, { headers }, 'Hive API (products)');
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

  const res = await fetchWithRetry(url, {}, 'Open-Meteo weather fetch');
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

async function postToWebApp(webAppUrl, payload) {
  const res = await fetchWithRetry(
    webAppUrl,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
      redirect: 'follow',
    },
    'Google Sheets Web App POST'
  );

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

async function runStep(stepName, fn) {
  try {
    return await fn();
  } catch (err) {
    throw new Error(`[${stepName}] ${formatErrorWithCause(err)}`);
  }
}

async function main() {
  const weatherLat = requireEnv('WEATHER_LAT');
  const weatherLon = requireEnv('WEATHER_LON');
  const webAppUrl = requireEnv('WEB_APP_URL');

  if (!IS_GITHUB_ACTIONS) {
    console.log('Fetching Hive thermostat data...');
  }
  const hive = await runStep('Hive API fetch', () => fetchHiveThermostat());
  if (IS_GITHUB_ACTIONS) {
    console.log('Hive fetched.');
  } else {
    console.log('Hive data:', hive);
  }

  if (!IS_GITHUB_ACTIONS) {
    console.log(`Fetching Open-Meteo weather data for lat=${weatherLat}, lon=${weatherLon}...`);
  }
  const weather = await runStep('Open-Meteo weather fetch', () =>
    fetchWeather(weatherLat, weatherLon)
  );
  if (IS_GITHUB_ACTIONS) {
    console.log('Weather fetched.');
  } else {
    console.log('Weather data:', weather);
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

  if (!IS_GITHUB_ACTIONS) {
    console.log(
      'Posting payload to Google Apps Script Web App:',
      JSON.stringify(payload)
    );
  }
  const webAppResponse = await runStep('Google Sheets Web App POST', () =>
    postToWebApp(webAppUrl, payload)
  );
  if (IS_GITHUB_ACTIONS) {
    if (webAppResponse && webAppResponse.status === 'error') {
      throw new Error(
        `[Google Sheets Web App POST] Web App sync failed: ${webAppResponse.message || 'unknown error'}`
      );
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
