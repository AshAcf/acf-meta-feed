import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

const AUTOPLAY_FEED_URL = process.env.AUTOPLAY_FEED_URL ||
  "http://dataapi.autoplay.co.nz/fbookAd.ashx?id=29&yardList=1684&type=6";
const ACF_SEARCH_URL = process.env.ACF_SEARCH_URL ||
  "https://www.avoncityford.com/vehicles/search";
const AUTOPLAY_FEED_FILE = process.env.AUTOPLAY_FEED_FILE || "";
const ACF_SEARCH_FILE = process.env.ACF_SEARCH_FILE || "";
const INCLUDE_VEHICLE_IDS_FILE = process.env.INCLUDE_VEHICLE_IDS_FILE || "";
const EXCLUDE_VEHICLE_IDS_FILE = process.env.EXCLUDE_VEHICLE_IDS_FILE || "";
const OUTPUT_FILE = resolve(process.env.OUTPUT_FILE || "public/acf-meta-feed.csv");
const MAP_FILE = resolve(process.env.MAP_FILE || "public/url-map.json");
const REPORT_FILE = resolve(process.env.REPORT_FILE || "public/feed-report.json");
const URL_BRANCH_ID = process.env.URL_BRANCH_ID || "";
const CUSTOM_LABEL_1 = process.env.CUSTOM_LABEL_1 || "";
const STREET_ADDRESS = process.env.STREET_ADDRESS || "";
const CITY = process.env.CITY || "";
const LOCATION_YARD_PATTERN = process.env.LOCATION_YARD_PATTERN || "";
const LOCATION_CUSTOM_LABEL_1 = process.env.LOCATION_CUSTOM_LABEL_1 || "";
const LOCATION_STREET_ADDRESS = process.env.LOCATION_STREET_ADDRESS || "";
const LOCATION_CITY = process.env.LOCATION_CITY || "";
const INCLUDE_TITLE_PATTERN = process.env.INCLUDE_TITLE_PATTERN || "";
const MATCH_TITLE_ONLY = process.env.MATCH_TITLE_ONLY === "1";
const REQUIRE_SALE_PRICE = process.env.REQUIRE_SALE_PRICE === "1";
const INCLUDE_YARD_PATTERN = process.env.INCLUDE_YARD_PATTERN || "";
const EXCLUDE_YARD_PATTERN = process.env.EXCLUDE_YARD_PATTERN || "";
const ALLOW_EMPTY_SOURCE = process.env.ALLOW_EMPTY_SOURCE === "1";
const ALLOW_EMPTY_RESULT = process.env.ALLOW_EMPTY_RESULT === "1";
const MIN_INVENTORY_CARDS = Number(process.env.MIN_INVENTORY_CARDS || "40");
const MIN_FEED_MATCH_RATE = Number(process.env.MIN_FEED_MATCH_RATE || "0.9");
const USER_AGENT = "AvonCityFordFeedUpdater/1.0 (+https://www.avoncityford.com)";

function decodeHtml(value) {
  return String(value || "")
    .replaceAll("&amp;", "&")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">");
}

function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = "";
  let quoted = false;

  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    const next = text[index + 1];

    if (character === '"' && quoted && next === '"') {
      field += '"';
      index += 1;
    } else if (character === '"') {
      quoted = !quoted;
    } else if (character === "," && !quoted) {
      row.push(field);
      field = "";
    } else if ((character === "\r" || character === "\n") && !quoted) {
      if (field || row.length) {
        row.push(field);
        rows.push(row);
        row = [];
        field = "";
      }
      if (character === "\r" && next === "\n") index += 1;
    } else {
      field += character;
    }
  }

  if (field || row.length) {
    row.push(field);
    rows.push(row);
  }

  if (!rows.length) throw new Error("Autoplay returned an empty feed.");

  const headers = rows.shift().map((header) => header.trim());
  return {
    headers,
    records: rows
      .filter((values) => values.some((value) => value !== ""))
      .map((values) => Object.fromEntries(headers.map((header, i) => [header, values[i] || ""])))
  };
}

function csvCell(value) {
  return `"${String(value ?? "").replaceAll('"', '""')}"`;
}

function writeCsv(headers, records) {
  return [
    headers.map(csvCell).join(","),
    ...records.map((record) => headers.map((header) => csvCell(record[header])).join(","))
  ].join("\r\n") + "\r\n";
}

function wait(milliseconds) {
  return new Promise((resolveWait) => setTimeout(resolveWait, milliseconds));
}

async function fetchText(url, attempt = 1) {
  const response = await fetch(url, {
    redirect: "follow",
    headers: {
      "accept": "text/html,text/csv;q=0.9,*/*;q=0.8",
      "user-agent": USER_AGENT
    }
  });

  if ((response.status === 429 || response.status >= 500) && attempt < 6) {
    const retryAfter = Number(response.headers.get("retry-after"));
    const delay = Number.isFinite(retryAfter) && retryAfter > 0
      ? retryAfter * 1000
      : Math.min(30000, 1500 * (2 ** (attempt - 1)));
    await wait(delay);
    return fetchText(url, attempt + 1);
  }

  if (!response.ok) throw new Error(`Request failed (${response.status}) for ${url}`);
  return response.text();
}

function stripTags(value) {
  return decodeHtml(String(value || "").replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
}

function normaliseTitle(value) {
  return stripTags(value)
    .toLowerCase()
    .replace(/\bon sale\b|\bsale\b/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function mileageValue(value) {
  return String(value || "").replace(/[^\d]/g, "");
}

function priceValue(value) {
  const number = String(value || "").replace(/[^\d.]/g, "");
  return number ? Number(number) : 0;
}

function displayPrice(price, salePrice) {
  const current = salePrice > 0 && (!price || salePrice < price) ? salePrice : price;
  return current > 0 ? "$" + current.toLocaleString("en-NZ", { maximumFractionDigits: 2 }) : "";
}

function vehicleHeadlines(record) {
  const base = [record.year, record.make, record.model].map(value => stripTags(value)).filter(Boolean).join(" ");
  const title = stripTags(record.variant || record.title || record.description || "");
  // Recognise trim names explicitly; unknown specification text is never copied.
  const trims = [
    [/\bST[ -]?Line[ -]?X\b/i, "ST-Line X"],
    [/\bST[ -]?Line\b/i, "ST-Line"],
    [/\bWildtrak[ -]?X\b/i, "Wildtrak X"],
    [/\bWildtrak\b/i, "Wildtrak"],
    [/\bStormtrak\b/i, "Stormtrak"],
    [/\bWolftrak\b/i, "Wolftrak"],
    [/\bMonte Carlo\b/i, "Monte Carlo"],
    [/\bAX7L\b/i, "AX7L"],
    [/\bUrban EX\b/i, "Urban EX"],
    [/\b25S Proactive\b/i, "25S Proactive"],
    [/\bSR5 Cruiser\b/i, "SR5 Cruiser"],
    [/\bST-X\b/i, "ST-X"],
    [/\bST-L\b/i, "ST-L"],
    [/\bA180\b/i, "A180"],
    [/\b(Raptor|Platinum|Titanium|Tremor|Active|Sport|Trend|XLT|XL|Ultra|LS|RX|GT|SR5)\b/i, null]
  ];
  let trim = "";
  for (const [pattern, label] of trims) {
    const match = title.match(pattern);
    if (match) { trim = label || match[1]; break; }
  }
  const powertrain = /\bPHEV\b/i.test(title) ? "PHEV" : "";
  return { short: base, trimmed: [base, trim, powertrain].filter(Boolean).join(" ") };
}

function withBranchId(url, branchId) {
  if (!branchId) return url;
  return String(url).replace(/(\/vehicles\/stock\/\d+\/)\d+(\b|\/)/, `$1${branchId}$2`);
}

function inventoryCards(html) {
  const cards = [];
  const matches = html.matchAll(/<article class=["'][^"']*gw-product-card[^"']*["']>([\s\S]*?)<\/article>/gi);

  for (const match of matches) {
    const body = match[1];
    const heading = body.match(/<h3[^>]*class=["'][^"']*gw-card__title[^"']*["'][^>]*>[\s\S]*?<a[^>]+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/i);
    const specs = body.match(/<div[^>]*class=["'][^"']*gw-product-card__specs[^"']*["'][^>]*>([\s\S]*?)<\/div>/i)?.[1] || "";
    if (!heading) continue;

    const specsText = stripTags(specs);
    const year = specsText.match(/\b(19\d{2}|20\d{2})\b/)?.[1] || "";
    const mileage = specsText.match(/([\d,]+)\s*KM\b/i)?.[1] || "";
    const title = `${year} ${stripTags(heading[2])}`.trim();

    cards.push({
      vehicleId: decodeHtml(body.match(/data-vehicle-id=["']([^"']+)["']/i)?.[1] || ""),
      key: `${normaliseTitle(title)}|${mileageValue(mileage)}`,
      title,
      mileage: mileageValue(mileage),
      url: new URL(decodeHtml(heading[1]), ACF_SEARCH_URL).href
    });
  }

  return cards;
}

async function readSource(file, url) {
  return file ? readFile(resolve(file), "utf8") : fetchText(url);
}

async function readIdSet(file) {
  if (!file) return new Set();
  const text = await readFile(resolve(file), "utf8");
  return new Set(
    text
      .split(/\r?\n/)
      .map((line) => line.replace(/#.*/, "").trim())
      .filter(Boolean)
  );
}

async function main() {
  const [feedText, searchHtml, includeVehicleIds, excludeVehicleIds] = await Promise.all([
    readSource(AUTOPLAY_FEED_FILE, AUTOPLAY_FEED_URL),
    readSource(ACF_SEARCH_FILE, ACF_SEARCH_URL),
    readIdSet(INCLUDE_VEHICLE_IDS_FILE),
    readIdSet(EXCLUDE_VEHICLE_IDS_FILE)
  ]);

  const { headers, records } = parseCsv(feedText);
  if (!headers.includes("vehicle_id") || !headers.includes("URL")) {
    throw new Error("Feed must contain vehicle_id and URL columns.");
  }
  if (!headers.includes("custom_label_0")) headers.push("custom_label_0");
  if (!headers.includes("custom_label_1")) headers.push("custom_label_1");
  if (!headers.includes("custom_label_2")) headers.push("custom_label_2");
  if (!headers.includes("custom_label_3")) headers.push("custom_label_3");
  if (!headers.includes("custom_label_4")) headers.push("custom_label_4");
  if (!headers.includes("street_address")) headers.push("street_address");
  if (!headers.includes("city")) headers.push("city");

  const inventory = inventoryCards(searchHtml);
  if (inventory.length < MIN_INVENTORY_CARDS) {
    throw new Error(`Only ${inventory.length} ACF inventory cards were found; minimum is ${MIN_INVENTORY_CARDS}. Last good feed was preserved.`);
  }

  const byKey = new Map();
  const byTitle = new Map();
  const byVehicleId = new Map();
  for (const vehicle of inventory) {
    if (vehicle.vehicleId) byVehicleId.set(vehicle.vehicleId, vehicle);
    if (!byKey.has(vehicle.key)) byKey.set(vehicle.key, []);
    byKey.get(vehicle.key).push(vehicle);
    const titleKey = normaliseTitle(vehicle.title);
    if (!byTitle.has(titleKey)) byTitle.set(titleKey, []);
    byTitle.get(titleKey).push(vehicle);
  }

  const unmatched = [];
  const urlMap = {};
  let matchedByVehicleId = 0;

  const includeTitleRegex = INCLUDE_TITLE_PATTERN ? new RegExp(INCLUDE_TITLE_PATTERN, "i") : null;
  const includeYardRegex = INCLUDE_YARD_PATTERN ? new RegExp(INCLUDE_YARD_PATTERN, "i") : null;
  const excludeYardRegex = EXCLUDE_YARD_PATTERN ? new RegExp(EXCLUDE_YARD_PATTERN, "i") : null;
  const locationYardRegex = LOCATION_YARD_PATTERN ? new RegExp(LOCATION_YARD_PATTERN, "i") : null;
  const sourceRecords = records.filter((record) => {
    const reference = String(record.vehicle_id || "").trim();
    if (includeVehicleIds.size && !includeVehicleIds.has(reference)) return false;
    if (excludeVehicleIds.has(reference)) return false;
    if (includeTitleRegex && !includeTitleRegex.test(record.title || record.description || "")) return false;
    if (includeYardRegex && !includeYardRegex.test(record.yardname || "")) return false;
    if (excludeYardRegex && excludeYardRegex.test(record.yardname || "")) return false;
    if (REQUIRE_SALE_PRICE && !priceValue(record.sale_price)) return false;
    return true;
  });

  const corrected = sourceRecords.flatMap((record) => {
    const reference = String(record.vehicle_id || "").trim();
    const title = record.title || record.description || "";
    const key = `${normaliseTitle(title)}|${mileageValue(record["mileage.value"])}`;
    const titleKey = normaliseTitle(title);
    const candidates = MATCH_TITLE_ONLY ? (byTitle.get(titleKey) || []) : (byKey.get(key) || []);
    const idMatchedVehicle = byVehicleId.get(reference) || null;
    const matchedVehicle = idMatchedVehicle || (MATCH_TITLE_ONLY ? candidates.shift() : (candidates.length === 1 ? candidates[0] : null));
    if (idMatchedVehicle) matchedByVehicleId += 1;
    const url = matchedVehicle?.url || "";

    if (!url) {
      unmatched.push({
        vehicle_id: reference,
        title,
        mileage: record["mileage.value"] || "",
        original_url: record.URL || "",
        candidate_count: candidates.length
      });
      return [];
    }

    const outputUrl = withBranchId(url, URL_BRANCH_ID);

    urlMap[reference] = outputUrl;
    const price = priceValue(record.price);
    const salePrice = priceValue(record.sale_price);
    const saleLabel = salePrice > 0 && (!price || salePrice < price) ? "SALE" : "";
    const headlines = vehicleHeadlines(record);
    const usesLocationOverride = locationYardRegex?.test(record.yardname || "") || false;
    const streetAddress = usesLocationOverride ? LOCATION_STREET_ADDRESS : STREET_ADDRESS;
    const city = usesLocationOverride ? LOCATION_CITY : CITY;
    const customLabel1 = usesLocationOverride ? LOCATION_CUSTOM_LABEL_1 : CUSTOM_LABEL_1;
    return [{
      ...record,
      URL: outputUrl,
      "address.addr1": streetAddress,
      "address.city": city,
      street_address: streetAddress,
      city,
      custom_label_0: saleLabel,
      custom_label_1: customLabel1,
      custom_label_2: displayPrice(price, salePrice),
      custom_label_3: headlines.short,
      custom_label_4: headlines.trimmed
    }];
  });

  if (!corrected.length && !ALLOW_EMPTY_RESULT && !(ALLOW_EMPTY_SOURCE && sourceRecords.length === 0)) throw new Error("No Autoplay vehicles matched the live ACF inventory. Last good feed was preserved.");
  const matchRate = sourceRecords.length ? corrected.length / sourceRecords.length : 0;
  if (sourceRecords.length && corrected.length && matchRate < MIN_FEED_MATCH_RATE) {
    throw new Error(`Matched ${(matchRate * 100).toFixed(1)}% of the Autoplay feed; minimum is ${(MIN_FEED_MATCH_RATE * 100).toFixed(1)}%. Last good feed was preserved.`);
  }

  const generatedAt = new Date().toISOString();
  const report = {
    generated_at: generatedAt,
    upstream_feed: AUTOPLAY_FEED_URL,
    acf_inventory_url: ACF_SEARCH_URL,
    url_branch_id: URL_BRANCH_ID || null,
    custom_label_1: CUSTOM_LABEL_1 || null,
    street_address: STREET_ADDRESS || null,
    city: CITY || null,
    location_yard_pattern: LOCATION_YARD_PATTERN || null,
    location_custom_label_1: LOCATION_CUSTOM_LABEL_1 || null,
    location_street_address: LOCATION_STREET_ADDRESS || null,
    location_city: LOCATION_CITY || null,
    include_title_pattern: INCLUDE_TITLE_PATTERN || null,
    include_yard_pattern: INCLUDE_YARD_PATTERN || null,
    exclude_yard_pattern: EXCLUDE_YARD_PATTERN || null,
    match_title_only: MATCH_TITLE_ONLY,
    require_sale_price: REQUIRE_SALE_PRICE,
    allow_empty_source: ALLOW_EMPTY_SOURCE,
    allow_empty_result: ALLOW_EMPTY_RESULT,
    upstream_vehicles: sourceRecords.length,
    source_vehicles_before_filter: records.length,
    include_vehicle_ids_file: INCLUDE_VEHICLE_IDS_FILE || null,
    exclude_vehicle_ids_file: EXCLUDE_VEHICLE_IDS_FILE || null,
    published_vehicles: corrected.length,
    match_rate: matchRate,
    matched_by_title_and_mileage: MATCH_TITLE_ONLY ? null : corrected.length,
    matched_by_title_only: MATCH_TITLE_ONLY ? corrected.length : null,
    matched_by_vehicle_id: matchedByVehicleId,
    unmatched,
    inventory_cards_found: inventory.length
  };

  await Promise.all([
    mkdir(dirname(OUTPUT_FILE), { recursive: true }),
    mkdir(dirname(MAP_FILE), { recursive: true }),
    mkdir(dirname(REPORT_FILE), { recursive: true })
  ]);

  await Promise.all([
    writeFile(OUTPUT_FILE, writeCsv(headers, corrected), "utf8"),
    writeFile(MAP_FILE, JSON.stringify(urlMap, null, 2) + "\n", "utf8"),
    writeFile(REPORT_FILE, JSON.stringify(report, null, 2) + "\n", "utf8")
  ]);

  console.log(JSON.stringify(report, null, 2));
}

main().catch((error) => {
  console.error(error.stack || error.message || error);
  process.exitCode = 1;
});
