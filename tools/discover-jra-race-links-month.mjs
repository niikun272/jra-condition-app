import fs from "node:fs";
import path from "node:path";

const ROOT = "https://www.jra.go.jp";
const TARGET_MONTH = process.env.JRA_TARGET_MONTH || "2021-12";
if (!/^\\d{4}-(0[1-9]|1[0-2])$/.test(TARGET_MONTH)) {
  throw new Error(`JRA_TARGET_MONTH must be YYYY-MM: ${TARGET_MONTH}`);
}
const OUTPUT_PATH = path.resolve("data/jra-race-links-month.json");
const [year, month] = TARGET_MONTH.split("-");
const yyyymm = `${year}${month}`;
const yymm = yyyymm.slice(2);
const currentYear = Number(
  new Intl.DateTimeFormat("en", { timeZone: "Asia/Tokyo", year: "numeric" }).format(new Date()),
);

const digitsHtml = await postCname("pw01skl00999999/B3");
const digits = Object.fromEntries(
  [...digitsHtml.matchAll(/objParam\\["(\\d{4})"\\]="([0-9A-F]{2})"/g)]
    .map((m) => [m[1], m[2]]),
);
const digit = digits[yymm];
if (!digit) throw new Error(`JRA monthly check digit missing for ${yyyymm}`);

const primary = Number(year) === currentYear ? "00" : "10";
const prefixes = [primary, primary === "00" ? "10" : "00"];
let monthHtml = "";
let monthCname = "";
for (const prefix of prefixes) {
  const cname = `pw01skl${prefix}${yyyymm}/${digit}`;
  const candidate = await postCname(cname);
  if (!/<title>パラメータエラー/.test(candidate)) {
    monthHtml = candidate;
    monthCname = cname;
    break;
  }
}
if (!monthHtml) throw new Error(`Could not open JRA month index ${yyyymm}`);

const dayCnames = [...new Set(extractActionCnames(monthHtml, "pw01srl"))];
console.log(`month=${yyyymm} cname=${monthCname} day_pages=${dayCnames.length}`);
const pageResults = await mapLimit(dayCnames, 3, async (cname) => {
  try {
    const html = await postCname(cname);
    return { cname, links: extractRaceResultLinks(html), error: null };
  } catch (error) {
    return { cname, links: [], error: error.message };
  }
});

const raceUrls = [...new Set(pageResults.flatMap((item) => item.links))];
const failures = pageResults.filter((item) => item.error);
const result = {
  targetMonth: TARGET_MONTH,
  monthIndex: monthCname,
  dayPagesFound: dayCnames.length,
  dayPagesFailed: failures.length,
  raceLinksFound: raceUrls.length,
  raceUrls,
  failures,
};
fs.mkdirSync(path.dirname(OUTPUT_PATH), { recursive: true });
fs.writeFileSync(OUTPUT_PATH, JSON.stringify(result, null, 2) + String.fromCharCode(10), "utf8");
console.log(JSON.stringify({
  targetMonth: result.targetMonth,
  dayPagesFound: result.dayPagesFound,
  dayPagesFailed: result.dayPagesFailed,
  raceLinksFound: result.raceLinksFound,
  sampleLinks: raceUrls.slice(0, 5),
  failures,
}, null, 2));
if (failures.length || raceUrls.length === 0) process.exitCode = 1;

async function mapLimit(items, limit, fn) {
  const output = new Array(items.length);
  let cursor = 0;
  async function worker() {
    while (true) {
      const index = cursor++;
      if (index >= items.length) return;
      output[index] = await fn(items[index]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return output;
}
async function postCname(cname) {
  const response = await fetchRetry(`${ROOT}/JRADB/accessS.html`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      "user-agent": "Mozilla/5.0 (compatible; JRA-race-lap-research/1.0)",
    },
    body: `cname=${cname}`,
  }, cname);
  return new TextDecoder("shift_jis").decode(await response.arrayBuffer());
}
async function fetchRetry(url, options, label) {
  let lastError;
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      const response = await fetch(url, options);
      if (response.ok) return response;
      lastError = new Error(`HTTP ${response.status} ${label}`);
      if (![429, 500, 502, 503, 504].includes(response.status)) throw lastError;
    } catch (error) {
      lastError = error;
    }
    if (attempt < 5) await new Promise((resolve) => setTimeout(resolve, 1000 * attempt));
  }
  throw lastError;
}
function extractActionCnames(html, token) {
  return [...html.matchAll(/doAction\\('\\/JRADB\\/accessS\\.html', '([^']+)'\\)/g)]
    .map((match) => match[1]).filter((cname) => cname.includes(token));
}
function extractRaceResultLinks(html) {
  return [...html.matchAll(/href="([^"]*accessS\\.html\\?CNAME=[^"]*pw01sde[^"]+)"/g)]
    .map((match) => (match[1].replaceAll("&amp;", "&").startsWith("http")
      ? match[1].replaceAll("&amp;", "&")
      : `${ROOT}${match[1].replaceAll("&amp;", "&")}`).replace("%2F", "/"));
}
