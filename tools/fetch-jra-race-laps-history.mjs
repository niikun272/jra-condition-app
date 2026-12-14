import fs from "node:fs";
import path from "node:path";

const ROOT = "https://www.jra.go.jp";
const ACCESS_PATH = "/JRADB/accessS.html";
const END_DATE = process.env.JRA_END_DATE || todayInJapan();
const START_DATE = process.env.JRA_START_DATE || shiftYears(END_DATE, -5);
const CURRENT_YEAR = Number(END_DATE.slice(0, 4));
const RACE_FETCH_CONCURRENCY = Number(process.env.JRA_RACE_FETCH_CONCURRENCY || 3);
const REQUEST_RETRIES = 5;
const OUTPUT_PATH = path.resolve(
  process.env.JRA_LAP_OUTPUT || "data/jra-race-laps.json",
);
const SUMMARY_PATH = path.resolve(
  process.env.JRA_LAP_SUMMARY || "data/jra-race-laps-summary.json",
);

if (START_DATE > END_DATE) throw new Error("JRA_START_DATE must be on/before JRA_END_DATE");

console.log(`period=${START_DATE}..${END_DATE}`);
const checkDigits = await loadMonthlyCheckDigits();
const months = buildMonthCnames(START_DATE, END_DATE, checkDigits);
console.log(`months=${months.length}`);

const discoveredLinks = await discoverRaceLinks(months);
const raceLinks = discoveredLinks.filter((url) => {
  const dateToken = url.match(/(\d{8})(?:\/|$)/)?.[1];
  if (!dateToken) throw new Error(`Could not read race date from result URL: ${url}`);
  const date = `${dateToken.slice(0, 4)}-${dateToken.slice(4, 6)}-${dateToken.slice(6, 8)}`;
  return date >= START_DATE && date <= END_DATE;
});
console.log(`race_links_discovered=${discoveredLinks.length} in_range=${raceLinks.length}`);
if (raceLinks.length === 0) throw new Error("No race result links were discovered in the requested date range; refusing to create an empty history dataset");

const races = await fetchRaceLaps(raceLinks);
races.sort((a, b) =>
  `${a.date}-${a.course}-${String(a.race).padStart(2, "0")}`.localeCompare(
    `${b.date}-${b.course}-${String(b.race).padStart(2, "0")}`,
    "ja",
  ),
);

const summary = buildSummary(races);
fs.mkdirSync(path.dirname(OUTPUT_PATH), { recursive: true });
fs.mkdirSync(path.dirname(SUMMARY_PATH), { recursive: true });
fs.writeFileSync(OUTPUT_PATH, `${JSON.stringify(races, null, 2)}\n`, "utf8");
fs.writeFileSync(SUMMARY_PATH, `${JSON.stringify(summary, null, 2)}\n`, "utf8");

console.log(JSON.stringify({
  period: [START_DATE, END_DATE],
  discoveredRaceLinks: raceLinks.length,
  flatRacesSaved: races.length,
  baselineEligibleRaces: races.filter((race) => race.eligibleForBaseline).length,
  front3fAvailable: races.filter((race) => race.eligibleForBaseline && race.front3f !== null).length,
  back3fAvailable: races.filter((race) => race.eligibleForBaseline && race.back3f !== null).length,
  output: OUTPUT_PATH,
  summary: SUMMARY_PATH,
}, null, 2));

async function loadMonthlyCheckDigits() {
  const html = await postCname("pw01skl00999999/B3");
  const digits = Object.fromEntries(
    [...html.matchAll(/objParam\["(\d{4})"\]="([0-9A-F]{2})"/g)].map((match) => [
      match[1],
      match[2],
    ]),
  );
  if (Object.keys(digits).length === 0) {
    throw new Error("JRA monthly check digits could not be loaded");
  }
  return digits;
}

function buildMonthCnames(startDate, endDate, digits) {
  const cursor = new Date(`${startDate}T00:00:00Z`);
  const end = new Date(`${endDate}T00:00:00Z`);
  cursor.setUTCDate(1);
  const months = [];

  while (cursor <= end) {
    const year = cursor.getUTCFullYear();
    const month = cursor.getUTCMonth() + 1;
    const yyyymm = `${year}${String(month).padStart(2, "0")}`;
    const yymm = yyyymm.slice(2);
    const digit = digits[yymm];
    if (!digit) throw new Error(`No JRA check digit for ${yyyymm}`);

    const primaryPrefix = year === CURRENT_YEAR ? "00" : "10";
    const fallbackPrefix = primaryPrefix === "00" ? "10" : "00";
    months.push({
      label: yyyymm,
      cnames: [
        `pw01skl${primaryPrefix}${yyyymm}/${digit}`,
        `pw01skl${fallbackPrefix}${yyyymm}/${digit}`,
      ],
    });
    cursor.setUTCMonth(cursor.getUTCMonth() + 1);
  }
  return months;
}

async function discoverRaceLinks(months) {
  const dayPageCnames = new Set();
  const raceLinks = new Set();
  const monthFailures = [];

  for (const month of months) {
    let monthHtml = "";
    for (const cname of month.cnames) {
      const candidate = await postCname(cname);
      if (!isParameterError(candidate)) {
        monthHtml = candidate;
        break;
      }
    }
    if (!monthHtml) {
      monthFailures.push(month.label);
      continue;
    }

    const dayCnames = extractActionCnames(monthHtml, "pw01srl");
    if (dayCnames.length === 0) monthFailures.push(`${month.label}: no day pages`);
    dayCnames.forEach((cname) => dayPageCnames.add(cname));
    console.log(`month=${month.label} day_pages=${dayCnames.length}`);
  }

  if (monthFailures.length) throw new Error(`Month index discovery incomplete: ${monthFailures.join(", ")}`);
  if (dayPageCnames.size === 0) throw new Error("No JRA day pages were discovered");

  const dayFailures = [];
  let done = 0;
  for (const cname of dayPageCnames) {
    try {
      const html = await postCname(cname);
      extractRaceResultLinks(html).forEach((url) => raceLinks.add(url));
    } catch (error) {
      dayFailures.push({ cname, error: error.message });
      console.warn(`day_page_failed=${cname} ${error.message}`);
    }
    done += 1;
    if (done % 50 === 0) console.log(`day_pages=${done}/${dayPageCnames.size}`);
  }
  if (dayFailures.length) throw new Error(`Day-page discovery incomplete: ${dayFailures.length}/${dayPageCnames.size} failed; first=${JSON.stringify(dayFailures.slice(0, 3))}`);
  return [...raceLinks];
}

async function fetchRaceLaps(links) {
  const races = [];
  let cursor = 0;
  let done = 0;
  let parsed = 0;
  let failed = 0;

  async function worker() {
    while (cursor < links.length) {
      const index = cursor++;
      const url = links[index];
      try {
        const html = await fetchShiftJis(url);
        const race = parseRaceLap(url, html);
        if (!race) throw new Error("Race page could not be parsed");
        parsed += 1;
        if (race.surface !== "障害" && race.date >= START_DATE && race.date <= END_DATE) {
          races.push(race);
        }
      } catch (error) {
        failed += 1;
        console.warn(`race_failed=${url} ${error.message}`);
      }
      done += 1;
      if (done % 250 === 0) {
        console.log(`race_pages=${done}/${links.length} saved=${races.length} failed=${failed}`);
      }
    }
  }

  await Promise.all(Array.from({ length: RACE_FETCH_CONCURRENCY }, worker));
  console.log(`race_fetch_done=${done} parsed=${parsed} flat_saved=${races.length} failed=${failed}`);
  if (failed > 0 || parsed !== links.length) {
    throw new Error(`Race collection incomplete: discovered=${links.length}, parsed=${parsed}, flat_saved=${races.length}, failed=${failed}`);
  }
  return races;
}

function parseRaceLap(url, html) {
  const plain = textOf(html);
  const dateMatch = plain.match(/(\d{4})年(\d{1,2})月(\d{1,2})日[\s\S]*?(\d+)回(.+?)(\d+)日/);
  const courseMatch = plain.match(/コース：?\s*([\d,]+)\s*メートル\s*（(芝|ダート|障害)/);
  const raceNumberMatch =
    html.match(/race_number_main\/race_num_(\d+)\.png/) ||
    plain.match(/(\d+)レース/);
  if (!dateMatch || !courseMatch || !raceNumberMatch) return null;

  const raceNameHtml = html.match(/<span class="race_name">([\s\S]*?)<\/span>/)?.[1] || "";
  const raceName = textOf(raceNameHtml);
  const classText = textOf(html.match(/<div class="cell class">([\s\S]*?)<\/div>/)?.[1] || "");
  const grade = decodeHtml(
    html.match(/class="grade_icon[\s\S]*?alt="([^"]+)"/)?.[1] || "",
  ).replace(/\s+/g, "");
  const raceClass = classifyRace(raceName, classText, grade, plain);
  const [, year, month, day, meeting, course, dayNo] = dateMatch;
  const distance = Number(courseMatch[1].replaceAll(",", ""));
  const surface = /障害|ジャンプ/.test(raceName) ? "障害" : courseMatch[2];
  const trackCondition = plain.match(/(?:芝|ダート)\s*(良|稍重|重|不良)/)?.[1] || "不明";
  const lapMatch = plain.match(
    /ハロンタイム\s*[|｜]?\s*((?:\d+(?:\.\d+)?\s*[-－]\s*)+\d+(?:\.\d+)?)/,
  );
  const back3fMatch = plain.match(
    /上り\s*[|｜]?\s*(?:4F\s*[\d.]+\s*[-－]\s*)?3F\s*([\d.]+)/,
  );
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
  const firstInterval = distance % 200 || 200;
  let covered = 0;
  let elapsed = 0;
  for (let index = 0; index < laps.length; index += 1) {
    covered += index === 0 ? firstInterval : 200;
    elapsed += laps[index];
    if (covered === 600) return round1(elapsed);
    if (covered > 600) return null;
  }
  return null;
}

function classifyRace(raceName, classText, grade, plain) {
  if (grade.includes("GⅠ")) return "GⅠ";
  if (grade.includes("GⅡ")) return "GⅡ";
  if (grade.includes("GⅢ")) return "GⅢ";
  if (grade.includes("リステッド")) return "リステッド";

  const nameIndex = raceName ? plain.indexOf(raceName) : -1;
  const nearbyText = nameIndex >= 0 ? plain.slice(nameIndex, nameIndex + 240) : "";
  const text = `${raceName} ${classText} ${nearbyText}`;
  if (/新馬|未勝利/.test(text)) return "新馬・未勝利";
  if (/3勝クラス|1600万円以下/.test(text)) return "3勝クラス";
  if (/2勝クラス|1000万円以下/.test(text)) return "2勝クラス";
  if (/1勝クラス|500万円以下/.test(text)) return "1勝クラス";
  if (/オープン/.test(text)) return "オープン特別";
  return "未分類";
}

function buildSummary(races) {
  const groups = new Map();
  for (const race of races) {
    const key = `${race.course}|${race.surface}|${race.distance}`;
    if (!groups.has(key)) {
      groups.set(key, {
        course: race.course,
        surface: race.surface,
        distance: race.distance,
        races: 0,
        baselineRaces: 0,
        front3fCount: 0,
        back3fCount: 0,
        front3fSum: 0,
        back3fSum: 0,
      });
    }
    const group = groups.get(key);
    group.races += 1;
    if (race.eligibleForBaseline) {
      group.baselineRaces += 1;
      if (race.front3f !== null) {
        group.front3fCount += 1;
        group.front3fSum += race.front3f;
      }
      if (race.back3f !== null) {
        group.back3fCount += 1;
        group.back3fSum += race.back3f;
      }
    }
  }

  return {
    generatedAt: new Date().toISOString(),
    startDate: START_DATE,
    endDate: END_DATE,
    source: "JRA official race result pages; flat races only",
    baselineRules: {
      classes: ["3勝クラス", "オープン特別", "リステッド", "GⅢ", "GⅡ", "GⅠ"],
      turf: "good track only",
      dirt: "all track conditions",
      front3f: "exact 600m split boundary only; no interpolation",
      back3f: "official race-level 上り3F",
    },
    totalFlatRaces: races.length,
    baselineEligibleRaces: races.filter((race) => race.eligibleForBaseline).length,
    courses: [...groups.values()]
      .map((group) => ({
        ...group,
        front3fAverage: group.front3fCount
          ? round1(group.front3fSum / group.front3fCount)
          : null,
        back3fAverage: group.back3fCount
          ? round1(group.back3fSum / group.back3fCount)
          : null,
      }))
      .sort((a, b) =>
        `${a.course}|${a.surface}|${String(a.distance).padStart(4, "0")}`.localeCompare(
          `${b.course}|${b.surface}|${String(b.distance).padStart(4, "0")}`,
          "ja",
        ),
      ),
  };
}

async function postCname(cname) {
  const response = await fetchWithRetry(
    `${ROOT}${ACCESS_PATH}`,
    {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: `cname=${cname}`,
    },
    cname,
  );
  return decodeShiftJis(await response.arrayBuffer());
}

async function fetchShiftJis(url) {
  const response = await fetchWithRetry(url, {}, url);
  return decodeShiftJis(await response.arrayBuffer());
}

async function fetchWithRetry(url, options, label) {
  let lastError;
  for (let attempt = 1; attempt <= REQUEST_RETRIES; attempt += 1) {
    try {
      const response = await fetch(url, {
        ...options,
        headers: {
          "user-agent": "Mozilla/5.0 (compatible; JRA-race-lap-research/1.0)",
          ...options.headers,
        },
        signal: AbortSignal.timeout(20000),
      });
      if (response.ok) return response;
      lastError = new Error(`HTTP ${response.status} ${label}`);
      if (![429, 500, 502, 503, 504].includes(response.status)) throw lastError;
    } catch (error) {
      lastError = error;
    }
    if (attempt < REQUEST_RETRIES) {
      const waitMs = Math.min(1500 * attempt, 8000);
      console.warn(`retry=${attempt}/${REQUEST_RETRIES} wait=${waitMs}ms target=${label}`);
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
  }
  throw lastError;
}

function decodeShiftJis(buffer) {
  return new TextDecoder("shift_jis").decode(buffer);
}

function isParameterError(html) {
  return /<title>パラメータエラー/.test(html);
}

function extractActionCnames(html, token) {
  return [...html.matchAll(/doAction\(\s*['"]\/JRADB\/accessS\.html['"]\s*,\s*['"]([^'"]+)['"]\s*\)/g)]
    .map((match) => match[1])
    .filter((cname) => cname.includes(token));
}

function extractRaceResultLinks(html) {
  return [...html.matchAll(/href="([^"]*accessS\.html\?CNAME=[^"]*pw01sde[^"]+)"/g)].map((match) =>
    normalizeUrl(match[1].replaceAll("&amp;", "&")),
  );
}

function normalizeUrl(url) {
  return (url.startsWith("http") ? url : `${ROOT}${url}`).replace("%2F", "/");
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

function shiftYears(date, years) {
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCFullYear(value.getUTCFullYear() + years);
  return value.toISOString().slice(0, 10);
}

function todayInJapan() {
  return new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Asia/Tokyo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}
