import { spawn } from "node:child_process";
import { access, readFile, rm, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { resolve } from "node:path";
import { parseCSV } from "./mapped-inventory.mjs";

const AUTOPLAY_BASE = "https://dataapi.autoplay.co.nz/fbookAd.ashx?id=29";
const SEARCH_URL = "https://www.avoncityford.com/vehicles/search";
const SEARCH_FILE = process.env.REFERENCE_SEARCH_FILE || "";
const CONCURRENCY = Number(process.env.REFERENCE_DISCOVERY_CONCURRENCY || "1");
const REQUEST_DELAY_MS = Number(process.env.REFERENCE_DISCOVERY_DELAY_MS || "2500");
const FULL_AUDIT = process.env.REFERENCE_FULL_AUDIT === "1";
const DRY_RUN = process.env.REFERENCE_DISCOVERY_DRY_RUN === "1";
const USER_AGENT = "AvonCityFordReferenceVerifier/1.0 (+https://www.avoncityford.com)";
const PROFILE_DIR = resolve(process.env.ACF_BROWSER_PROFILE || "browser-profile");
const PORT_FILE = resolve(PROFILE_DIR, "DevToolsActivePort");
const VISIBLE = process.env.ACF_BROWSER_VISIBLE === "1";
const PAGE_TIMEOUT_MS = Number(process.env.REFERENCE_PAGE_TIMEOUT_MS || "20000");
const MAX_PAGES = Number(process.env.REFERENCE_MAX_PAGES || "8");
const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe"
].filter(Boolean);

const yards = [
  { id: "1684", name: "Used Cars", map: "public/yard-1684-url-map.json" },
  { id: "1685", name: "New Cars", map: "public/yard-1685-url-map.json" },
  { id: "1686", name: "Demo Cars", map: "public/yard-1686-url-map.json" },
  { id: "13928", name: "Rangiora Used", map: "public/yard-13928-url-map.json", rangiora: true },
  { id: "13929", name: "Rangiora Demo", map: "public/yard-13929-url-map.json", rangiora: true },
  { id: "13930", name: "Rangiora New", map: "public/yard-13930-url-map.json", rangiora: true }
];

function wait(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

async function firstExisting(paths) {
  for (const path of paths) {
    try {
      await access(path, constants.X_OK);
      return path;
    } catch {}
  }
  return "";
}

async function waitForPortFile(timeout = 30000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    try {
      const [port, browserPath] = (await readFile(PORT_FILE, "utf8")).trim().split(/\r?\n/);
      if (port && browserPath) return `ws://127.0.0.1:${port}${browserPath}`;
    } catch {}
    await wait(250);
  }
  throw new Error("Chrome did not start its reference-checking connection in time.");
}

class CdpConnection {
  constructor(url) {
    this.socket = new WebSocket(url);
    this.nextId = 1;
    this.pending = new Map();
  }

  async open() {
    await new Promise((resolveOpen, rejectOpen) => {
      this.socket.addEventListener("open", resolveOpen, { once: true });
      this.socket.addEventListener("error", rejectOpen, { once: true });
    });
    this.socket.addEventListener("message", (event) => {
      const message = JSON.parse(event.data);
      if (!message.id || !this.pending.has(message.id)) return;
      const request = this.pending.get(message.id);
      this.pending.delete(message.id);
      if (message.error) request.rejectRequest(new Error(message.error.message));
      else request.resolveRequest(message.result || {});
    });
  }

  send(method, params = {}, sessionId = undefined) {
    const id = this.nextId++;
    const message = { id, method, params };
    if (sessionId) message.sessionId = sessionId;
    return new Promise((resolveRequest, rejectRequest) => {
      this.pending.set(id, { resolveRequest, rejectRequest });
      this.socket.send(JSON.stringify(message));
    });
  }

  close() { this.socket.close(); }
}

async function evaluate(cdp, sessionId, expression) {
  const result = await cdp.send("Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise: true
  }, sessionId);
  return result.result?.value;
}

async function checkPagesInBrowser(urlsToCheck) {
  const chromePath = await firstExisting(CHROME_CANDIDATES);
  if (!chromePath) throw new Error("Google Chrome was not found.");
  await rm(PORT_FILE, { force: true });
  const args = [
    `--user-data-dir=${PROFILE_DIR}`,
    "--remote-debugging-port=0",
    "--no-first-run",
    "--no-default-browser-check",
    "--window-size=1280,900"
  ];
  if (!VISIBLE) args.push("--start-minimized");
  const chrome = spawn(chromePath, args, { stdio: "ignore" });
  let cdp;
  try {
    cdp = new CdpConnection(await waitForPortFile());
    await cdp.open();
    const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
    await cdp.send("Page.enable", {}, sessionId);
    await cdp.send("Runtime.enable", {}, sessionId);
    const checked = [];
    for (const url of urlsToCheck) {
      console.log(`Verifying ${checked.length + 1}/${urlsToCheck.length}: ${url}`);
      try {
        await cdp.send("Page.navigate", { url }, sessionId);
        const deadline = Date.now() + PAGE_TIMEOUT_MS;
        let reference = "";
        let bodyText = "";
        while (Date.now() < deadline) {
          bodyText = await evaluate(cdp, sessionId, "document.body ? document.body.textContent : ''");
          reference = String(bodyText || "").match(/\bReference\s*:?\s*(\d{4,9})\b/i)?.[1] || "";
          if (reference) break;
          if (/performing security verification|verify you are not a bot/i.test(String(bodyText || ""))) break;
          await evaluate(cdp, sessionId, `(() => {
            const control = [...document.querySelectorAll('button, a, summary')].find((element) =>
              /vehicle specifications|full specifications|specifications|view more details/i.test(element.innerText || element.textContent || '')
            );
            if (control && !control.dataset.referenceCheckerClicked) {
              control.dataset.referenceCheckerClicked = '1';
              control.click();
            }
          })()`);
          await wait(750);
        }
        const preview = String(bodyText || "").replace(/\s+/g, " ").slice(0, 180);
        checked.push({ url, reference, error: reference ? "" : `Reference was not found after browser verification. Page began: ${preview}` });
        if (!reference) {
          const controls = await evaluate(cdp, sessionId, `JSON.stringify([...document.querySelectorAll('button, a, summary')]
            .map((element) => (element.innerText || element.textContent || '').trim())
            .filter((text) => /spec|detail|more/i.test(text)).slice(0, 20))`);
          console.log(`  No Reference found: ${preview}; controls=${controls}`);
          if (/performing security verification|verify you are not a bot/i.test(String(bodyText || ""))) {
            console.log("  Website verification detected; ending this batch without guessing.");
            break;
          }
        } else {
          console.log(`  Reference ${reference}`);
        }
      } catch (error) {
        checked.push({ url, reference: "", error: error.message });
      }
      await wait(REQUEST_DELAY_MS);
    }
    await cdp.send("Browser.close");
    return checked;
  } finally {
    if (cdp) cdp.close();
    await wait(500);
    if (!chrome.killed) chrome.kill();
  }
}

async function fetchText(url, attempt = 1) {
  const response = await fetch(url, {
    redirect: "follow",
    headers: { accept: "text/html,text/csv;q=0.9,*/*;q=0.8", "user-agent": USER_AGENT },
    signal: AbortSignal.timeout(30000)
  });
  if ((response.status === 429 || response.status >= 500) && attempt < 7) {
    const retryAfter = Number(response.headers.get("retry-after"));
    const delay = Number.isFinite(retryAfter) && retryAfter > 0
      ? retryAfter * 1000
      : Math.min(60000, 2000 * (2 ** (attempt - 1)));
    await wait(delay);
    return fetchText(url, attempt + 1);
  }
  if (!response.ok) throw new Error(`Request failed (${response.status}) for ${url}`);
  return response.text();
}

function decodeHtml(value) {
  return String(value || "")
    .replaceAll("&amp;", "&")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">");
}

function vehicleUrls(html) {
  const urls = new Set();
  for (const match of html.matchAll(/href=["']([^"']*\/vehicles\/stock\/[^"'#?]+)[^"']*["']/gi)) {
    const url = new URL(decodeHtml(match[1]), SEARCH_URL);
    if (url.hostname === "www.avoncityford.com" || url.hostname === "avoncityford.com") {
      url.search = "";
      url.hash = "";
      urls.add(url.href);
    }
  }
  return [...urls];
}

function pageReference(html) {
  const decoded = decodeHtml(html).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  return decoded.match(/\bReference\s+(\d{4,9})\b/i)?.[1] || "";
}

async function mapConcurrent(items, worker) {
  const output = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      output[index] = await worker(items[index], index);
      await wait(REQUEST_DELAY_MS);
    }
  }));
  return output;
}

function sortedMap(entries) {
  return Object.fromEntries([...entries].sort(([a], [b]) => a.localeCompare(b, "en", { numeric: true })));
}

function identityTokens(value) {
  const ignored = new Set(["ford", "new", "gen", "on", "sale", "the", "vehicle", "vehicles", "stock"]);
  return new Set(String(value || "").toLowerCase().replace(/\b(19|20)\d{2}\b/g, " ").replace(/[^a-z0-9]+/g, " ").split(/\s+/).filter((token) => token && !ignored.has(token)));
}

function similarity(record, url) {
  const wanted = identityTokens(record.title || record.description || "");
  const available = identityTokens(new URL(url).pathname);
  if (!wanted.size) return 0;
  let shared = 0;
  for (const token of wanted) if (available.has(token)) shared += 1;
  return shared / wanted.size;
}

const yardRecords = new Map();
const activeById = new Map();
for (const yard of yards) {
  const csv = await fetchText(`${AUTOPLAY_BASE}&yardList=${yard.id}&type=6`);
  const records = parseCSV(csv);
  yardRecords.set(yard.id, records);
  for (const record of records) {
    if (activeById.has(record.vehicle_id)) throw new Error(`AutoPlay vehicle ${record.vehicle_id} occurs in more than one yard.`);
    activeById.set(record.vehicle_id, { ...record, yard_id: yard.id, yard_name: yard.name });
  }
}

const existingMap = JSON.parse(await readFile("public/url-map.json", "utf8"));

const searchHtml = SEARCH_FILE ? await readFile(SEARCH_FILE, "utf8") : await fetchText(SEARCH_URL);
const urls = vehicleUrls(searchHtml);
if (urls.length < 40) throw new Error(`Only ${urls.length} website vehicle URLs were found; mappings were preserved.`);

let reportedUnmatched = [];
try {
  const feedReport = JSON.parse(await readFile("public/feed-report.json", "utf8"));
  reportedUnmatched = (feedReport.unmatched || []).map((vehicle) => String(vehicle.vehicle_id));
} catch {}
const targetIds = new Set(reportedUnmatched.filter((id) => activeById.has(id) && !existingMap[id]));
for (const id of activeById.keys()) if (!existingMap[id]) targetIds.add(id);
const existingOwners = new Map();
for (const [id, url] of Object.entries(existingMap)) {
  if (!activeById.has(id)) continue;
  if (!existingOwners.has(url)) existingOwners.set(url, []);
  existingOwners.get(url).push(id);
}
for (const owners of existingOwners.values()) if (owners.length > 1) owners.forEach((id) => targetIds.add(id));

const candidateUrls = new Set();
const targetGroups = new Map();
for (const id of targetIds) {
  const key = [...identityTokens(activeById.get(id)?.title || activeById.get(id)?.description || "")].sort().join("|");
  targetGroups.set(key, (targetGroups.get(key) || 0) + 1);
}
for (const id of targetIds) {
  const record = activeById.get(id);
  const key = [...identityTokens(record?.title || record?.description || "")].sort().join("|");
  const candidateLimit = Math.min(10, (targetGroups.get(key) || 1) + 2);
  const ranked = urls.map((url) => ({ url, score: similarity(record, url) })).filter(({ score }) => score >= 0.45).sort((a, b) => b.score - a.score).slice(0, candidateLimit);
  ranked.forEach(({ url }) => candidateUrls.add(url));
  if (existingMap[id]) candidateUrls.add(existingMap[id]);
}
const allUrlsToCheck = FULL_AUDIT ? urls : [...candidateUrls];
const urlsToCheck = MAX_PAGES > 0 ? allUrlsToCheck.slice(0, MAX_PAGES) : allUrlsToCheck;
console.log(JSON.stringify({
  autoplay_active_vehicles: activeById.size,
  website_vehicle_pages: urls.length,
  target_vehicle_ids: [...targetIds],
  candidate_pages_to_check: urlsToCheck.length,
  full_audit: FULL_AUDIT
}, null, 2));
if (DRY_RUN) process.exit(0);

const checked = await checkPagesInBrowser(urlsToCheck);

const pagesByReference = new Map();
for (const page of checked) {
  if (!page.reference) continue;
  if (!pagesByReference.has(page.reference)) pagesByReference.set(page.reference, []);
  pagesByReference.get(page.reference).push(page.url);
}

const verified = new Map(Object.entries(existingMap).filter(([id]) => activeById.has(id)));
for (const id of targetIds) verified.delete(id);
const ambiguous = [];
for (const [reference, pageUrls] of pagesByReference) {
  const uniqueUrls = [...new Set(pageUrls)];
  if (uniqueUrls.length !== 1) {
    ambiguous.push({ vehicle_id: reference, urls: uniqueUrls });
    continue;
  }
  if (activeById.has(reference)) {
    for (const [id, url] of verified) if (id !== reference && url === uniqueUrls[0]) verified.delete(id);
    verified.set(reference, uniqueUrls[0]);
  }
}

if (ambiguous.some(({ vehicle_id }) => activeById.has(vehicle_id))) {
  throw new Error(`Active AutoPlay references have multiple website pages: ${JSON.stringify(ambiguous)}`);
}

const finalOwners = new Map();
for (const [id, url] of verified) {
  if (!finalOwners.has(url)) finalOwners.set(url, []);
  finalOwners.get(url).push(id);
}
const duplicateUrls = [...finalOwners].filter(([, owners]) => owners.length > 1);
if (duplicateUrls.length) {
  throw new Error(`Verified map still contains shared URLs: ${JSON.stringify(duplicateUrls)}. Existing maps were preserved.`);
}
const pageErrors = checked.filter((page) => page.error);

for (const yard of yards) {
  const ids = new Set(yardRecords.get(yard.id).map((record) => record.vehicle_id));
  await writeFile(yard.map, JSON.stringify(sortedMap([...verified].filter(([id]) => ids.has(id))), null, 2) + "\n");
}

await writeFile("public/url-map.json", JSON.stringify(sortedMap(verified), null, 2) + "\n");
const rangioraIds = new Set(yards.filter((yard) => yard.rangiora).flatMap((yard) => yardRecords.get(yard.id).map((record) => record.vehicle_id)));
await writeFile("public/rangiora-url-map.json", JSON.stringify(sortedMap([...verified].filter(([id]) => rangioraIds.has(id))), null, 2) + "\n");

const unresolved = [...activeById].filter(([id]) => !verified.has(id)).map(([vehicle_id, record]) => ({
  vehicle_id,
  yard_id: record.yard_id,
  yard_name: record.yard_name,
  title: record.title || record.description || ""
}));
const report = {
  generated_at: new Date().toISOString(),
  autoplay_active_vehicles: activeById.size,
  website_vehicle_pages: urls.length,
  target_vehicle_ids: [...targetIds],
  candidate_pages_checked: urlsToCheck.length,
  pages_with_reference: checked.filter((page) => page.reference).length,
  verified_active_vehicles: verified.size,
  unresolved_active_vehicles: unresolved,
  ignored_website_pages_not_in_autoplay: [...pagesByReference.keys()].filter((id) => !activeById.has(id)),
  page_errors: pageErrors
};
await writeFile("public/reference-discovery-report.json", JSON.stringify(report, null, 2) + "\n");
console.log(JSON.stringify(report, null, 2));
