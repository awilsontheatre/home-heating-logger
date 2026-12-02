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
