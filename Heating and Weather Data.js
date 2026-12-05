const SMART_METER_SHEET_NAME = "Smart Meter";
const SMART_METER_HEADERS = [
  "Interval Start",
  "Gas (kWh)",
  "Electricity (kWh)",
  "UTC Timestamp"
];
const SMART_METER_HALF_HOUR_MS = 30 * 60 * 1000;
const SMART_METER_WINDOW_DAYS = 14;
const SMART_METER_FALLBACK_HOURS = 48;
const SMART_METER_DATE_FORMAT = "dd/MM/yyyy HH:mm";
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

function isBlankMeterCell(value) {
  return value === "" || value === null || value === undefined;
}

function parseIncomingKwh(value) {
  if (isBlankMeterCell(value) || typeof value === "boolean") {
    return "";
  }
  const num = Number(value);
  return Number.isFinite(num) ? num : "";
}

function toCanonicalUtcIso(ms) {
  return new Date(ms).toISOString().replace(".000Z", "Z");
}

function normalizeUtcHalfHour(value) {
  let rawMs = null;

  if (
    value instanceof Date ||
    Object.prototype.toString.call(value) === "[object Date]"
  ) {
    if (!isNaN(value.getTime())) {
      rawMs = value.getTime();
    }
  } else if (typeof value === "number" && isFinite(value) && value > 0) {
    rawMs = value > 1e12 ? value : value * 1000;
  } else if (typeof value === "string" && value.trim()) {
    const trimmed = value.trim();
    const ukMatch = trimmed.match(
      /^(\d{1,2})\/(\d{1,2})\/(\d{4})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?$/
    );
    if (ukMatch) {
      const day = Number(ukMatch[1]);
      const month = Number(ukMatch[2]);
      const year = Number(ukMatch[3]);
      const hour = Number(ukMatch[4]);
      const minute = Number(ukMatch[5]);
      const second = ukMatch[6] !== undefined ? Number(ukMatch[6]) : 0;
      const localStr =
        year +
        "-" +
        String(month).padStart(2, "0") +
        "-" +
        String(day).padStart(2, "0") +
        " " +
        String(hour).padStart(2, "0") +
        ":" +
        String(minute).padStart(2, "0") +
        ":" +
        String(second).padStart(2, "0");
      const parsedLondon = Utilities.parseDate(
        localStr,
        "Europe/London",
        "yyyy-MM-dd HH:mm:ss"
      );
      if (!isNaN(parsedLondon.getTime())) {
        rawMs = parsedLondon.getTime();
      }
    } else {
      const parsed = new Date(trimmed);
      if (!isNaN(parsed.getTime())) {
        rawMs = parsed.getTime();
      }
    }
  }

  if (rawMs === null || !isFinite(rawMs)) {
    return null;
  }

  const snappedMs =
    Math.round(rawMs / SMART_METER_HALF_HOUR_MS) * SMART_METER_HALF_HOUR_MS;
  return {
    utcMs: snappedMs,
    utcIso: toCanonicalUtcIso(snappedMs)
  };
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

function ensureSmartMeterHeaders(sheet) {
  if (sheet.getLastRow() === 0) {
    sheet.getRange(1, 1, 1, SMART_METER_HEADERS.length).setValues([SMART_METER_HEADERS]);
    return;
  }
  const headerRange = sheet.getRange(1, 1, 1, SMART_METER_HEADERS.length);
  const currentHeaders = headerRange.getValues()[0];
  const needsUpdate = SMART_METER_HEADERS.some(
    (header, index) => currentHeaders[index] !== header
  );
  if (needsUpdate) {
    headerRange.setValues([SMART_METER_HEADERS]);
  }
}

function getOrCreateSmartMeterSheet(ss) {
  let sheet = ss.getSheetByName(SMART_METER_SHEET_NAME);
  if (!sheet) {
    sheet = ss.insertSheet(SMART_METER_SHEET_NAME, ss.getNumSheets());
  }
  ensureSmartMeterHeaders(sheet);
  return sheet;
}

function mergeDuplicateMeterCell(existingVal, duplicateVal) {
  const existingBlank = isBlankMeterCell(existingVal);
  const duplicateBlank = isBlankMeterCell(duplicateVal);
  if (existingBlank) {
    return duplicateBlank ? "" : duplicateVal;
  }
  if (duplicateBlank) {
    return existingVal;
  }
  if (Number(existingVal) === 0 && Number(duplicateVal) > 0) {
    return duplicateVal;
  }
  return existingVal;
}

function getSmartMeterWindow(ss) {
  const nowMs = Date.now();
  const windowEndMs =
    Math.floor(nowMs / SMART_METER_HALF_HOUR_MS) * SMART_METER_HALF_HOUR_MS -
    SMART_METER_HALF_HOUR_MS;
  const totalSlots = SMART_METER_WINDOW_DAYS * 48;
  const windowStartMs =
    windowEndMs - (totalSlots - 1) * SMART_METER_HALF_HOUR_MS;
  const fallbackFromMs =
    Math.floor(
      (nowMs - SMART_METER_FALLBACK_HOURS * 60 * 60 * 1000) /
        SMART_METER_HALF_HOUR_MS
    ) * SMART_METER_HALF_HOUR_MS;

  const existingByKey = new Map();
  const sheet = ss.getSheetByName(SMART_METER_SHEET_NAME);

  if (sheet && sheet.getLastRow() > 1) {
    const lastRow = sheet.getLastRow();
    const numCols = Math.min(Math.max(sheet.getLastColumn(), 3), 4);
    const values = sheet.getRange(2, 1, lastRow - 1, numCols).getValues();
    for (let i = 0; i < values.length; i++) {
      const row = values[i];
      const utcCell = numCols >= 4 ? row[3] : null;
      const normalized =
        (!isBlankMeterCell(utcCell) ? normalizeUtcHalfHour(utcCell) : null) ||
        normalizeUtcHalfHour(row[0]);
      if (!normalized) continue;
      if (normalized.utcMs < windowStartMs || normalized.utcMs > windowEndMs) {
        continue;
      }

      const prev = existingByKey.get(normalized.utcIso);
      if (prev) {
        prev.gas = mergeDuplicateMeterCell(prev.gas, row[1]);
        prev.elec = mergeDuplicateMeterCell(prev.elec, row[2]);
      } else {
        existingByKey.set(normalized.utcIso, {
          gas: row[1],
          elec: row[2]
        });
      }
    }
  }

  let earliestBlankGasMs = null;
  let earliestBlankElecMs = null;
  let gasBlankCount = 0;
  let elecBlankCount = 0;

  for (
    let slotMs = windowStartMs;
    slotMs <= windowEndMs;
    slotMs += SMART_METER_HALF_HOUR_MS
  ) {
    const key = toCanonicalUtcIso(slotMs);
    const entry = existingByKey.get(key);

    if (!entry || isBlankMeterCell(entry.gas)) {
      gasBlankCount++;
      if (earliestBlankGasMs === null) {
        earliestBlankGasMs = slotMs;
      }
    }
    if (!entry || isBlankMeterCell(entry.elec)) {
      elecBlankCount++;
      if (earliestBlankElecMs === null) {
        earliestBlankElecMs = slotMs;
      }
    }
  }

  const fallbackFromUtc = toCanonicalUtcIso(fallbackFromMs);
  const gasEarliestUtc =
    earliestBlankGasMs !== null ? toCanonicalUtcIso(earliestBlankGasMs) : null;
  const elecEarliestUtc =
    earliestBlankElecMs !== null ? toCanonicalUtcIso(earliestBlankElecMs) : null;

  return {
    status: "success",
    action: "smart_meter_window",
    windowDays: SMART_METER_WINDOW_DAYS,
    fallbackHours: SMART_METER_FALLBACK_HOURS,
    windowStartUtc: toCanonicalUtcIso(windowStartMs),
    windowEndUtc: toCanonicalUtcIso(windowEndMs),
    fallbackFromUtc: fallbackFromUtc,
    gas: {
      earliestBlankUtc: gasEarliestUtc,
      fromUtc: gasEarliestUtc || fallbackFromUtc,
      blankCount: gasBlankCount
    },
    electricity: {
      earliestBlankUtc: elecEarliestUtc,
      fromUtc: elecEarliestUtc || fallbackFromUtc,
      blankCount: elecBlankCount
    }
  };
}

function upsertSmartMeterIntervals(ss, intervals) {
  const sheet = getOrCreateSmartMeterSheet(ss);

  if (!Array.isArray(intervals) || intervals.length === 0) {
    return {
      status: "success",
      type: "smart_meter_upsert",
      added: 0,
      updatedRows: 0,
      gasCellsFilled: 0,
      elecCellsFilled: 0,
      duplicatesCollapsed: 0,
      sorted: false
    };
  }

  const lastRow = sheet.getLastRow();
  const existingRowCount = Math.max(0, lastRow - 1);
  const existingByKey = new Map();
  const existingRowsOrdered = [];
  let duplicatesCollapsed = 0;
  let needsFullRewrite = false;
  let needsUtcBackfill = false;
  let prevUtcMs = -Infinity;
  let maxExistingUtcMs = -Infinity;

  if (existingRowCount > 0) {
    const existingValues = sheet
      .getRange(2, 1, existingRowCount, SMART_METER_HEADERS.length)
      .getValues();

    for (let i = 0; i < existingValues.length; i++) {
      const rawRow = existingValues[i];
      const utcCell = rawRow[3];
      const normalized =
        (!isBlankMeterCell(utcCell) ? normalizeUtcHalfHour(utcCell) : null) ||
        normalizeUtcHalfHour(rawRow[0]);

      if (!normalized) {
        // Ignore completely empty trailing rows; preserve nothing bogus
        if (
          isBlankMeterCell(rawRow[0]) &&
          isBlankMeterCell(rawRow[1]) &&
          isBlankMeterCell(rawRow[2]) &&
          isBlankMeterCell(rawRow[3])
        ) {
          needsFullRewrite = true;
        }
        continue;
      }

      if (String(utcCell) !== normalized.utcIso) {
        needsUtcBackfill = true;
      }

      if (normalized.utcMs < prevUtcMs) {
        needsFullRewrite = true;
      }
      prevUtcMs = normalized.utcMs;
      if (normalized.utcMs > maxExistingUtcMs) {
        maxExistingUtcMs = normalized.utcMs;
      }

      const existingGas = isBlankMeterCell(rawRow[1]) ? "" : rawRow[1];
      const existingElec = isBlankMeterCell(rawRow[2]) ? "" : rawRow[2];

      if (existingByKey.has(normalized.utcIso)) {
        const existingRecord = existingByKey.get(normalized.utcIso);
        existingRecord.gas = mergeDuplicateMeterCell(
          existingRecord.gas,
          existingGas
        );
        existingRecord.elec = mergeDuplicateMeterCell(
          existingRecord.elec,
          existingElec
        );
        duplicatesCollapsed++;
        needsFullRewrite = true;
      } else {
        const record = {
          index: existingRowsOrdered.length,
          utcMs: normalized.utcMs,
          utcIso: normalized.utcIso,
          dateObj: new Date(normalized.utcMs),
          gas: existingGas,
          elec: existingElec,
          dirty: false
        };
        existingByKey.set(normalized.utcIso, record);
        existingRowsOrdered.push(record);
      }
    }
  }

  const newRowsByKey = new Map();
  let gasCellsFilled = 0;
  let elecCellsFilled = 0;

  for (let i = 0; i < intervals.length; i++) {
    const item = intervals[i];
    if (!item) continue;

    const rawTs =
      item.utcTimestamp !== undefined ? item.utcTimestamp : item.timestamp;
    const normalized = normalizeUtcHalfHour(rawTs);
    if (!normalized) continue;

    const incomingGas = parseIncomingKwh(item.gasKwh);
    const incomingElec = parseIncomingKwh(item.elecKwh);
    if (incomingGas === "" && incomingElec === "") {
      continue;
    }

    if (existingByKey.has(normalized.utcIso)) {
      const existing = existingByKey.get(normalized.utcIso);
      if (isBlankMeterCell(existing.gas) && incomingGas !== "") {
        existing.gas = incomingGas;
        existing.dirty = true;
        gasCellsFilled++;
      }
      if (isBlankMeterCell(existing.elec) && incomingElec !== "") {
        existing.elec = incomingElec;
        existing.dirty = true;
        elecCellsFilled++;
      }
    } else if (newRowsByKey.has(normalized.utcIso)) {
      const pending = newRowsByKey.get(normalized.utcIso);
      if (isBlankMeterCell(pending.gas) && incomingGas !== "") {
        pending.gas = incomingGas;
      }
      if (isBlankMeterCell(pending.elec) && incomingElec !== "") {
        pending.elec = incomingElec;
      }
    } else {
      if (normalized.utcMs <= maxExistingUtcMs) {
        needsFullRewrite = true;
      }
      newRowsByKey.set(normalized.utcIso, {
        utcMs: normalized.utcMs,
        utcIso: normalized.utcIso,
        dateObj: new Date(normalized.utcMs),
        gas: incomingGas,
        elec: incomingElec
      });
    }
  }

  const newRows = Array.from(newRowsByKey.values()).sort(
    (a, b) => a.utcMs - b.utcMs
  );
  const updatedRows = existingRowsOrdered.reduce(
    (count, row) => count + (row.dirty ? 1 : 0),
    0
  );

  if (needsFullRewrite) {
    const allRows = existingRowsOrdered
      .concat(newRows)
      .sort((a, b) => a.utcMs - b.utcMs);

    if (allRows.length > 0) {
      const output = allRows.map((row) => [
        row.dateObj,
        row.gas,
        row.elec,
        row.utcIso
      ]);
      sheet.getRange(2, 4, allRows.length, 1).setNumberFormat("@");
      sheet
        .getRange(2, 1, allRows.length, SMART_METER_HEADERS.length)
        .setValues(output);
      sheet
        .getRange(2, 1, allRows.length, 1)
        .setNumberFormat(SMART_METER_DATE_FORMAT);
    }

    if (existingRowCount > allRows.length) {
      sheet
        .getRange(
          allRows.length + 2,
          1,
          existingRowCount - allRows.length,
          SMART_METER_HEADERS.length
        )
        .clearContent();
    }
  } else {
    if (updatedRows > 0) {
      let minDirty = existingRowsOrdered.length;
      let maxDirty = -1;
      for (let i = 0; i < existingRowsOrdered.length; i++) {
        if (existingRowsOrdered[i].dirty) {
          if (i < minDirty) minDirty = i;
          if (i > maxDirty) maxDirty = i;
        }
      }
      const spanLen = maxDirty - minDirty + 1;
      const bcValues = [];
      for (let i = minDirty; i <= maxDirty; i++) {
        bcValues.push([
          existingRowsOrdered[i].gas,
          existingRowsOrdered[i].elec
        ]);
      }
      sheet.getRange(minDirty + 2, 2, spanLen, 2).setValues(bcValues);
    }

    if (needsUtcBackfill && existingRowsOrdered.length > 0) {
      const utcValues = existingRowsOrdered.map((row) => [row.utcIso]);
      sheet
        .getRange(2, 4, existingRowsOrdered.length, 1)
        .setNumberFormat("@")
        .setValues(utcValues);
      sheet
        .getRange(2, 1, existingRowsOrdered.length, 1)
        .setNumberFormat(SMART_METER_DATE_FORMAT);
    }

    if (newRows.length > 0) {
      const appendStartRow = existingRowsOrdered.length + 2;
      const appendValues = newRows.map((row) => [
        row.dateObj,
        row.gas,
        row.elec,
        row.utcIso
      ]);
      sheet.getRange(appendStartRow, 4, newRows.length, 1).setNumberFormat("@");
      sheet
        .getRange(appendStartRow, 1, newRows.length, SMART_METER_HEADERS.length)
        .setValues(appendValues);
      sheet
        .getRange(appendStartRow, 1, newRows.length, 1)
        .setNumberFormat(SMART_METER_DATE_FORMAT);
    }
  }

  return {
    status: "success",
    type: "smart_meter_upsert",
    added: newRows.length,
    updatedRows: updatedRows,
    gasCellsFilled: gasCellsFilled,
    elecCellsFilled: elecCellsFilled,
    duplicatesCollapsed: duplicatesCollapsed,
    sorted: needsFullRewrite
  };
}

function handleSmartMeterUpsert(ss, intervals) {
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    return upsertSmartMeterIntervals(ss, intervals);
  } finally {
    lock.releaseLock();
  }
}

function doGet(e) {
  try {
    const action = e && e.parameter && e.parameter.action
      ? String(e.parameter.action).trim()
      : "";

    if (action === "smart_meter_window") {
      const ss = SpreadsheetApp.getActiveSpreadsheet();
      const result = getSmartMeterWindow(ss);
      return ContentService
        .createTextOutput(JSON.stringify(result))
        .setMimeType(ContentService.MimeType.JSON);
    }

    if (!action) {
      return ContentService
        .createTextOutput(
          JSON.stringify({ status: "ok", message: "Home Heating Logger Web App" })
        )
        .setMimeType(ContentService.MimeType.JSON);
    }

    return ContentService
      .createTextOutput(
        JSON.stringify({ status: "error", message: "Unknown action: " + action })
      )
      .setMimeType(ContentService.MimeType.JSON);
  } catch (error) {
    return ContentService
      .createTextOutput(JSON.stringify({ status: "error", message: error.message }))
      .setMimeType(ContentService.MimeType.JSON);
  }
}

function doPost(e) {
  try {
    if (!e || !e.postData || !e.postData.contents) {
      throw new Error("Missing POST body");
    }

    const data = JSON.parse(e.postData.contents);
    const ss = SpreadsheetApp.getActiveSpreadsheet();

    if (data && data.type === "smart_meter_upsert") {
      const upsertResult = handleSmartMeterUpsert(ss, data.intervals);
      return ContentService
        .createTextOutput(JSON.stringify(upsertResult))
        .setMimeType(ContentService.MimeType.JSON);
    }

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

    return ContentService
      .createTextOutput(
        JSON.stringify({
          status: "success",
          smartMeterSkipped: true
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
