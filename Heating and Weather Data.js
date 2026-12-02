const SMART_METER_SHEET_NAME = "Smart Meter";
const SMART_METER_HEADERS = ["Interval Start", "Gas (kWh)", "Electricity (kWh)"];
const MAIN_SHEET_EXTRA_HEADERS = [
  "Heating Mode",
  "Boost Mins Left",
  "Optimum Start Active",
  "Wind Speed (mph)",
  "Clouds (%)",
  "Outdoor Humidity (%)",
  "Wind Gusts (mph)",
  "Wind Direction (°)"
];

function normalizeIntervalKey(value) {
  if (value instanceof Date) {
    return isNaN(value.getTime()) ? null : value.toISOString();
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = new Date(value);
    return isNaN(parsed.getTime()) ? value.trim() : parsed.toISOString();
  }
  if (typeof value === "number" && !isNaN(value)) {
    const ms = value > 1e12 ? value : value * 1000;
    return new Date(ms).toISOString();
  }
  return null;
}

function getMainSheet(ss) {
  const sheets = ss.getSheets();
  return sheets.find((s) => s.getName() !== SMART_METER_SHEET_NAME) || sheets[0];
}

function ensureMainSheetExtraHeaders(sheet) {
  const headerRange = sheet.getRange(1, 7, 1, MAIN_SHEET_EXTRA_HEADERS.length);
  const currentHeaders = headerRange.getValues()[0];
  const needsUpdate = MAIN_SHEET_EXTRA_HEADERS.some(
    (header, index) => currentHeaders[index] !== header
  );
  if (needsUpdate) {
    headerRange.setValues([MAIN_SHEET_EXTRA_HEADERS]);
  }
}

function getOrCreateSmartMeterSheet(ss) {
  let sheet = ss.getSheetByName(SMART_METER_SHEET_NAME);
  if (!sheet) {
    sheet = ss.insertSheet(SMART_METER_SHEET_NAME, ss.getNumSheets());
    sheet.appendRow(SMART_METER_HEADERS);
    return sheet;
  }
  if (sheet.getLastRow() === 0) {
    sheet.appendRow(SMART_METER_HEADERS);
  }
  return sheet;
}

function mergeMeterValue(existingVal, incomingVal) {
  const hasExisting =
    existingVal !== "" && existingVal !== null && existingVal !== undefined;
  const hasIncoming =
    incomingVal !== "" && incomingVal !== null && incomingVal !== undefined;

  if (!hasIncoming) {
    return existingVal;
  }
  if (hasExisting && Number(existingVal) > 0 && Number(incomingVal) === 0) {
    return existingVal;
  }
  return incomingVal;
}

function upsertSmartMeterIntervals(ss, intervals) {
  const sheet = getOrCreateSmartMeterSheet(ss);

  if (!Array.isArray(intervals) || intervals.length === 0) {
    if (sheet.getLastRow() > 1) {
      sheet
        .getRange(2, 1, sheet.getLastRow() - 1, 1)
        .setNumberFormat("dd/mm/yyyy hh:mm");
    }
    return { added: 0, updated: 0 };
  }

  const lastRow = sheet.getLastRow();
  const existingByKey = new Map();

  if (lastRow > 1) {
    const existingValues = sheet.getRange(2, 1, lastRow - 1, 3).getValues();
    for (let i = 0; i < existingValues.length; i++) {
      const key = normalizeIntervalKey(existingValues[i][0]);
      if (key) {
        existingByKey.set(key, {
          rowNum: i + 2,
          gas: existingValues[i][1],
          elec: existingValues[i][2]
        });
      }
    }
  }

  const pendingNewByKey = new Map();
  let updated = 0;

  for (let i = 0; i < intervals.length; i++) {
    const item = intervals[i];
    if (!item || !item.timestamp) continue;

    const key = normalizeIntervalKey(item.timestamp);
    if (!key) continue;

    const incomingGas =
      item.gasKwh !== undefined && item.gasKwh !== null ? item.gasKwh : "";
    const incomingElec =
      item.elecKwh !== undefined && item.elecKwh !== null ? item.elecKwh : "";

    if (existingByKey.has(key)) {
      const existing = existingByKey.get(key);
      const nextGas = mergeMeterValue(existing.gas, incomingGas);
      const nextElec = mergeMeterValue(existing.elec, incomingElec);

      if (nextGas !== existing.gas || nextElec !== existing.elec) {
        sheet.getRange(existing.rowNum, 2, 1, 2).setValues([[nextGas, nextElec]]);
        existing.gas = nextGas;
        existing.elec = nextElec;
        updated++;
      }
    } else if (pendingNewByKey.has(key)) {
      const pending = pendingNewByKey.get(key);
      pending[1] = mergeMeterValue(pending[1], incomingGas);
      pending[2] = mergeMeterValue(pending[2], incomingElec);
    } else {
      const dateObj = new Date(key);
      pendingNewByKey.set(key, [
        isNaN(dateObj.getTime()) ? item.timestamp : dateObj,
        incomingGas,
        incomingElec
      ]);
    }
  }

  const rowsToAppend = Array.from(pendingNewByKey.values());
  if (rowsToAppend.length > 0) {
    sheet
      .getRange(sheet.getLastRow() + 1, 1, rowsToAppend.length, 3)
      .setValues(rowsToAppend);
  }

  if (sheet.getLastRow() > 1) {
    sheet
      .getRange(2, 1, sheet.getLastRow() - 1, 1)
      .setNumberFormat("dd/mm/yyyy hh:mm");
  }

  return { added: rowsToAppend.length, updated: updated };
}

function doPost(e) {
  try {
    if (!e || !e.postData || !e.postData.contents) {
      throw new Error("Missing POST body");
    }

    const data = JSON.parse(e.postData.contents);
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const mainSheet = getMainSheet(ss);

    ensureMainSheetExtraHeaders(mainSheet);

    mainSheet.appendRow([
      new Date(),
      data.targetTemp,
      data.currentTemp,
      data.heatingState,
      data.outdoorTemp,
      data.weatherCondition,
      data.heatingMode,
      data.boostMinsLeft,
      data.optimumStartActive,
      data.windSpeedMph,
      data.cloudsPct,
      data.outdoorHumidityPct,
      data.windGustsMph,
      data.windDirectionDeg
    ]);

    let meterResult = { added: 0, updated: 0 };
    let smartMeterSkipped = true;
    if (Array.isArray(data.meterIntervals) && data.meterIntervals.length > 0) {
      meterResult = upsertSmartMeterIntervals(ss, data.meterIntervals);
      smartMeterSkipped = false;
    }

    return ContentService
      .createTextOutput(
        JSON.stringify({
          status: "success",
          smartMeterSkipped: smartMeterSkipped,
          meterIntervalsAdded: meterResult.added,
          meterIntervalsUpdated: meterResult.updated
        })
      )
      .setMimeType(ContentService.MimeType.JSON);
  } catch (error) {
    return ContentService
      .createTextOutput(JSON.stringify({ status: "error", message: error.message }))
      .setMimeType(ContentService.MimeType.JSON);
  }
}

function triggerGitHubLogger() {
  const token = PropertiesService.getScriptProperties().getProperty("GITHUB_PAT");
  if (!token || !token.trim()) {
    throw new Error("Missing GITHUB_PAT in Script Properties.");
  }

  const url =
    "https://api.github.com/repos/awilsontheatre/home-heating-logger/actions/workflows/logger.yml/dispatches";
  const response = UrlFetchApp.fetch(url, {
    method: "post",
    contentType: "application/json",
    headers: {
      Authorization: "Bearer " + token.trim(),
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28"
    },
    payload: JSON.stringify({ ref: "main" }),
    muteHttpExceptions: true
  });

  const statusCode = response.getResponseCode();
  if (statusCode === 204) {
    Logger.log("Successfully triggered GitHub Actions workflow logger.yml (HTTP 204).");
    return;
  }

  throw new Error(
    "Failed to trigger GitHub Actions workflow (HTTP " +
      statusCode +
      "): " +
      response.getContentText()
  );
}

const BACKFILL_OPEN_METEO_URL =
  "https://api.open-meteo.com/v1/forecast" +
  "?latitude=53.833&longitude=-1.777" +
  "&hourly=wind_speed_10m,wind_gusts_10m,wind_direction_10m" +
  "&wind_speed_unit=mph&timezone=Europe/London&past_days=14&forecast_days=1";

function parseLondonWallClockMs(value) {
  if (
    value instanceof Date ||
    Object.prototype.toString.call(value) === "[object Date]"
  ) {
    if (isNaN(value.getTime())) {
      return null;
    }
    const formatted = Utilities.formatDate(
      value,
      "Europe/London",
      "yyyy-MM-dd HH:mm:ss"
    );
    return parseLondonWallClockMs(formatted);
  }

  if (typeof value !== "string") {
    return null;
  }

  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }

  const ukMatch = trimmed.match(
    /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/
  );
  if (ukMatch) {
    const day = Number(ukMatch[1]);
    const month = Number(ukMatch[2]);
    const year = Number(ukMatch[3]);
    const hour = ukMatch[4] !== undefined ? Number(ukMatch[4]) : 0;
    const minute = ukMatch[5] !== undefined ? Number(ukMatch[5]) : 0;
    const second = ukMatch[6] !== undefined ? Number(ukMatch[6]) : 0;
    return Date.UTC(year, month - 1, day, hour, minute, second);
  }

  const isoLocalMatch = trimmed.match(
    /^(\d{4})-(\d{2})-(\d{2})[T ](\d{1,2}):(\d{2})(?::(\d{2}))?$/
  );
  if (isoLocalMatch) {
    const year = Number(isoLocalMatch[1]);
    const month = Number(isoLocalMatch[2]);
    const day = Number(isoLocalMatch[3]);
    const hour = Number(isoLocalMatch[4]);
    const minute = Number(isoLocalMatch[5]);
    const second = isoLocalMatch[6] !== undefined ? Number(isoLocalMatch[6]) : 0;
    return Date.UTC(year, month - 1, day, hour, minute, second);
  }

  const parsed = new Date(trimmed);
  if (!isNaN(parsed.getTime())) {
    const formatted = Utilities.formatDate(
      parsed,
      "Europe/London",
      "yyyy-MM-dd HH:mm:ss"
    );
    return parseLondonWallClockMs(formatted);
  }

  return null;
}

function findNearestHourlyEntry(hourlyEntries, targetMs, maxDiffMs) {
  if (!hourlyEntries.length) {
    return null;
  }

  let lo = 0;
  let hi = hourlyEntries.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (hourlyEntries[mid].wallMs < targetMs) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }

  let best = hourlyEntries[lo];
  let bestDiff = Math.abs(best.wallMs - targetMs);

  if (lo > 0) {
    const prev = hourlyEntries[lo - 1];
    const prevDiff = Math.abs(prev.wallMs - targetMs);
    if (prevDiff < bestDiff) {
      best = prev;
      bestDiff = prevDiff;
    }
  }

  return bestDiff <= maxDiffMs ? best : null;
}

function backfillHistoricalWind() {
  const response = UrlFetchApp.fetch(BACKFILL_OPEN_METEO_URL, {
    muteHttpExceptions: true
  });
  const statusCode = response.getResponseCode();
  if (statusCode < 200 || statusCode >= 300) {
    throw new Error(
      "Open-Meteo historical wind request failed (HTTP " +
        statusCode +
        "): " +
        response.getContentText()
    );
  }

  const payload = JSON.parse(response.getContentText());
  const hourly = payload && payload.hourly;
  if (!hourly || !Array.isArray(hourly.time) || hourly.time.length === 0) {
    throw new Error("Open-Meteo response missing hourly wind data.");
  }

  const hourlyEntries = [];
  for (let i = 0; i < hourly.time.length; i++) {
    const wallMs = parseLondonWallClockMs(hourly.time[i]);
    if (wallMs === null) continue;
    const rawSpeed = hourly.wind_speed_10m ? hourly.wind_speed_10m[i] : null;
    const rawGust = hourly.wind_gusts_10m ? hourly.wind_gusts_10m[i] : null;
    const rawDir = hourly.wind_direction_10m ? hourly.wind_direction_10m[i] : null;

    hourlyEntries.push({
      wallMs: wallMs,
      windSpeedMph:
        typeof rawSpeed === "number" ? Math.round(rawSpeed * 10) / 10 : null,
      windGustsMph:
        typeof rawGust === "number" ? Math.round(rawGust * 10) / 10 : null,
      windDirectionDeg: typeof rawDir === "number" ? rawDir : null
    });
  }

  hourlyEntries.sort((a, b) => a.wallMs - b.wallMs);

  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = ss.getSheetByName("Sheet1") || getMainSheet(ss);
  ensureMainSheetExtraHeaders(sheet);

  const lastRow = sheet.getLastRow();
  if (lastRow < 2) {
    Logger.log("backfillHistoricalWind: No data rows found in " + sheet.getName() + ".");
    return { updated: 0, skipped: 0 };
  }

  const numRows = lastRow - 1;
  const timestampCol = sheet.getRange(2, 1, numRows, 1).getValues(); // Column A
  const windSpeedCol = sheet.getRange(2, 10, numRows, 1).getValues(); // Column J
  const windExtrasCols = sheet.getRange(2, 13, numRows, 2).getValues(); // Columns M:N

  const maxDiffMs = 60 * 60 * 1000;
  let updated = 0;
  let skippedPopulated = 0;
  let skippedUnparseable = 0;
  let skippedOutOfRange = 0;

  for (let i = 0; i < numRows; i++) {
    const existingGust = windExtrasCols[i][0];
    const isBlankGust =
      existingGust === "" || existingGust === null || existingGust === undefined;
    if (!isBlankGust) {
      skippedPopulated++;
      continue;
    }

    const rowWallMs = parseLondonWallClockMs(timestampCol[i][0]);
    if (rowWallMs === null) {
      skippedUnparseable++;
      continue;
    }

    const matched = findNearestHourlyEntry(hourlyEntries, rowWallMs, maxDiffMs);
    if (
      !matched ||
      (matched.windSpeedMph === null &&
        matched.windGustsMph === null &&
        matched.windDirectionDeg === null)
    ) {
      skippedOutOfRange++;
      continue;
    }

    if (matched.windSpeedMph !== null) {
      windSpeedCol[i][0] = matched.windSpeedMph;
    }
    windExtrasCols[i][0] = matched.windGustsMph !== null ? matched.windGustsMph : "";
    windExtrasCols[i][1] =
      matched.windDirectionDeg !== null ? matched.windDirectionDeg : "";
    updated++;
  }

  if (updated > 0) {
    sheet.getRange(2, 10, numRows, 1).setValues(windSpeedCol);
    sheet.getRange(2, 13, numRows, 2).setValues(windExtrasCols);
  }

  const skippedTotal = skippedPopulated + skippedUnparseable + skippedOutOfRange;
  Logger.log(
    "backfillHistoricalWind (" +
      sheet.getName() +
      "): updated " +
      updated +
      " row(s), skipped " +
      skippedTotal +
      " row(s) [already populated: " +
      skippedPopulated +
      ", unparseable timestamp: " +
      skippedUnparseable +
      ", outside 14-day window / missing data: " +
      skippedOutOfRange +
      "]."
  );

  return {
    updated: updated,
    skipped: skippedTotal,
    skippedPopulated: skippedPopulated,
    skippedUnparseable: skippedUnparseable,
    skippedOutOfRange: skippedOutOfRange
  };
}
