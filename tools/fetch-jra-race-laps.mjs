import fs from "node:fs";
import path from "node:path";

const DEFAULT_TEST_URLS = [
  "https://www.jra.go.jp/JRADB/accessS.html?CNAME=pw01sde1006202605020120261206/F9",
  "https://www.jra.go.jp/JRADB/accessS.html?CNAME=pw01sde1006202605020920261206/A1",
  "https://www.jra.go.jp/JRADB/accessS.html?CNAME=pw01sde1006202605021020261206/96",
  "https://www.jra.go.jp/JRADB/accessS.html?CNAME=pw01sde1006202605021120261206/4B",
];
const TEST_URLS = (process.env.JRA_RACE_URLS || process.env.JRA_RACE_URL || "")
  .split(",")
  .map((url) => url.trim())
  .filter(Boolean);
const raceUrls = TEST_URLS.length > 0 ? TEST_URLS : DEFAULT_TEST_URLS;
const OUTPUT_PATH = path.resolve(
  process.env.JRA_LAP_TEST_OUTPUT || "data/jra-race-laps-test.json",
);

const races = [];
const failures = [];
const FETCH_CONCURRENCY = Number(process.env.JRA_RACE_FETCH_CONCURRENCY || 3);
let cursor = 0;
let done = 0;

async function worker() {
  while (cursor < raceUrls.length) {
    const index = cursor++;
    const url = raceUrls[index];
    try {
      const html = await fetchShiftJis(url);
      const race = parseRaceLap(url, html);
      races.push(race);
      console.log(
        `race_test=${index + 1}/${raceUrls.length} date=${race.date} course=${race.course} race=${race.race} surface=${race.surface} distance=${race.distance} class=${race.raceClass} front3f=${race.front3f ?? "null"} back3f=${race.back3f ?? "null"} eligible=${race.eligibleForBaseline}`,
      );
    } catch (error) {
      failures.push({ source: url, error: error.message });
      console.error(`race_test_failed=${url} error=${error.message}`);
    }
    done += 1;
    if (done % 25 === 0) console.log(`race_pages_done=${done}/${raceUrls.length}`);
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
}

await Promise.all(Array.from({ length: Math.min(FETCH_CONCURRENCY, raceUrls.length) }, worker));
races.sort((a, b) => `${a.date}-${a.course}-${String(a.race).padStart(2, "0")}`.localeCompare(`${b.date}-${b.course}-${String(b.race).padStart(2, "0")}`, "ja"));
const result = {
  generatedAt: new Date().toISOString(),
  requestedRaces: raceUrls.length,
  fetchedRaces: races.length,
  failedRaces: failures.length,
  baselineEligibleRaces: races.filter((race) => race.eligibleForBaseline).length,
  races,
  failures,
};

fs.mkdirSync(path.dirname(OUTPUT_PATH), { recursive: true });
fs.writeFileSync(OUTPUT_PATH, `${JSON.stringify(result, null, 2)}${String.fromCharCode(10)}`, "utf8");

console.log(JSON.stringify({
  requestedRaces: result.requestedRaces,
  fetchedRaces: result.fetchedRaces,
  failedRaces: result.failedRaces,
  baselineEligibleRaces: result.baselineEligibleRaces,
  output: OUTPUT_PATH,
}, null, 2));

if (failures.length > 0 || races.length !== raceUrls.length) {
  process.exitCode = 1;
}

async function fetchShiftJis(url) {
  let lastError;

  for (let attempt = 1; attempt <= 5; attempt += 1) {
    try {
      const response = await fetch(url, {
        headers: { "user-agent": "Mozilla/5.0 (compatible; JRA-race-lap-research/1.0)" },
        signal: AbortSignal.timeout(20000),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return new TextDecoder("shift_jis").decode(await response.arrayBuffer());
    } catch (error) {
      lastError = error;
      if (attempt < 5) {
        const waitMs = Math.min(1500 * attempt, 6000);
        console.warn(`retry=${attempt}/5 wait=${waitMs}ms: ${error.message}`);
        await new Promise((resolve) => setTimeout(resolve, waitMs));
      }
    }
  }

  throw lastError;
}

function parseRaceLap(url, html) {
  const plain = textOf(html);
  const dateMatch = plain.match(/(\d{4})年(\d{1,2})月(\d{1,2})日[\s\S]*?(\d+)回(.+?)(\d+)日/);
  const courseMatch = plain.match(/コース\s*[:：]?\s*([\d,]+)\s*メートル\s*[（(]\s*(芝|ダート|障害)/);
  const raceNumberMatch =
    html.match(/race_number_main\/race_num_(\d+)\.png/) ||
    plain.match(/(\d+)レース/);
  const raceNameHtml = html.match(/<span class="race_name">([\s\S]*?)<\/span>/)?.[1] || "";
  const raceName = textOf(raceNameHtml);
  const classText = textOf(
    html.match(/<div class="cell class">([\s\S]*?)<\/div>/)?.[1] || "",
  );
  const grade = decodeHtml(
    html.match(/class="grade_icon[\s\S]*?alt="([^"]+)"/)?.[1] || "",
  ).replace(/\s+/g, "");
  const raceClass = classifyRace(raceName, classText, grade);
  const lapMatch = plain.match(
    /ハロンタイム\s*[|｜]?\s*((?:\d+(?:\.\d+)?\s*[-－]\s*)+\d+(?:\.\d+)?)/,
  );
  const back3fMatch = plain.match(
    /上り\s*[|｜]?\s*(?:4F\s*[\d.]+\s*[-－]\s*)?3F\s*([\d.]+)/,
  );

  if (!dateMatch || !courseMatch || !raceNumberMatch) {
    const debugTerms = ["メートル", "芝", "ダート", "コース"];
    const debugText = debugTerms.map((term) => {
      const index = plain.indexOf(term);
      return index < 0 ? `${term}=NOT_FOUND` : `${term}=${plain.slice(Math.max(0, index - 100), index + 160)}`;
    }).join(" || ");
    throw new Error(`レース日・コース・レース番号をページから特定できませんでした date=${Boolean(dateMatch)} course=${Boolean(courseMatch)} race=${Boolean(raceNumberMatch)} debug=${debugText}`);
  }

  const [, year, month, day, meeting, course, dayNo] = dateMatch;
  const distance = Number(courseMatch[1].replaceAll(",", ""));
  const surface = /障害|ジャンプ/.test(raceName) ? "障害" : courseMatch[2];
  const trackCondition =
    plain.match(/(?:芝|ダート)\s*(良|稍重|重|不良)/)?.[1] || "不明";
  const laps = lapMatch
    ? [...lapMatch[1].matchAll(/[\d]+(?:\.[\d]+)?/g)].map((match) => Number(match[0]))
    : [];
  const front3f = calculateExactFront3f(distance, laps);
  const back3f = back3fMatch ? Number(back3fMatch[1]) : null;
  const eligibleClass = [
    "3勝クラス",
    "オープン特別",
    "リステッド",
    "GⅢ",
    "GⅡ",
    "GⅠ",
  ].includes(raceClass);

  return {
    date: `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`,
    course,
    surface,
    distance,
    race: Number(raceNumberMatch[1]),
    raceName,
    raceClass,
    grade,
    trackCondition,
    laps,
    lapCount: laps.length,
    front3f,
    back3f,
    eligibleForBaseline:
      surface !== "障害" &&
      eligibleClass &&
      (surface === "ダート" || trackCondition === "良"),
    source: url,
    parseWarnings: [
      ...(laps.length === 0 ? ["ハロンタイムを取得できませんでした"] : []),
      ...(back3f === null ? ["公式上り3Fを取得できませんでした"] : []),
      ...(front3f === null ? ["前半600mはラップ区間から正確に確定できないため空欄"] : []),
    ],
    meeting: Number(meeting),
    day: Number(dayNo),
  };
}

function calculateExactFront3f(distance, laps) {
  if (!Number.isFinite(distance) || laps.length === 0) return null;

  // JRA lap intervals start with the distance remainder (e.g. 100m for 1,700m),
  // then continue in 200m intervals. Only return a value at an exact 600m boundary.
  const firstInterval = distance % 200 || 200;
  let covered = 0;
  let elapsed = 0;

  for (let index = 0; index < laps.length; index += 1) {
    const interval = index === 0 ? firstInterval : 200;
    covered += interval;
    elapsed += laps[index];

    if (covered === 600) return round1(elapsed);
    if (covered > 600) return null;
  }

  return null;
}

function classifyRace(raceName, classText, grade) {
  if (grade.includes("GⅠ")) return "GⅠ";
  if (grade.includes("GⅡ")) return "GⅡ";
  if (grade.includes("GⅢ")) return "GⅢ";
  if (grade.includes("リステッド")) return "リステッド";

  const text = `${raceName} ${classText}`;
  if (/新馬|未勝利/.test(text)) return "新馬・未勝利";
  if (/3勝クラス|1600万円以下/.test(text)) return "3勝クラス";
  if (/2勝クラス|1000万円以下/.test(text)) return "2勝クラス";
  if (/1勝クラス|500万円以下/.test(text)) return "1勝クラス";
  if (/オープン/.test(text)) return "オープン特別";
  return "未分類";
}

function textOf(html = "") {
  return decodeHtml(html)
    .replace(/<script[\s\S]*?<\/script>/g, " ")
    .replace(/<style[\s\S]*?<\/style>/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function decodeHtml(text = "") {
  return text
    .replace(/&#8544;/g, "Ⅰ")
    .replace(/&#8545;/g, "Ⅱ")
    .replace(/&#8546;/g, "Ⅲ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"');
}

function round1(value) {
  return Math.round((value + Number.EPSILON) * 10) / 10;
}
