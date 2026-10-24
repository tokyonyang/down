import "dotenv/config";
import express from "express";
import { Telegraf } from "telegraf";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import https from "node:https";
import os from "node:os";
import path from "node:path";

/* ------------------------------------------------------------------ */
/* 설정                                                                */
/* ------------------------------------------------------------------ */

const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const PORT = Number(process.env.PORT || 3000);

// 텔레그램 Bot API 업로드 한도는 50MB. 여유 두고 49로 잡는다.
const TELEGRAM_LIMIT_MB = Number(process.env.MAX_FILE_SIZE_MB || 49);
// 다운로드 자체의 상한. 이보다 크면 애초에 받지 않는다.
const DOWNLOAD_LIMIT_MB = Number(process.env.DOWNLOAD_LIMIT_MB || 400);
const MAX_DURATION_SEC = Number(process.env.MAX_DURATION_SEC || 1800);
const DOWNLOAD_TIMEOUT_MS = Number(process.env.DOWNLOAD_TIMEOUT_MS || 300000);
const MAX_CONCURRENT = Number(process.env.MAX_CONCURRENT || 1);
const MAX_URLS_PER_MESSAGE = Number(process.env.MAX_URLS_PER_MESSAGE || 3);
const ALLOW_TRANSCODE = process.env.ALLOW_TRANSCODE !== "0";
const UPDATE_ON_BOOT = process.env.YT_DLP_UPDATE_ON_BOOT === "1";

const MOBILE_UA =
  process.env.YT_DLP_USER_AGENT ||
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) " +
    "AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1";

const ALLOWED_USER_IDS = parseIdList(process.env.ALLOWED_TELEGRAM_USER_IDS);
const DEBUG_USER_IDS = parseIdList(process.env.DEBUG_TELEGRAM_USER_IDS);

if (!BOT_TOKEN) {
  console.error("환경변수 TELEGRAM_BOT_TOKEN이 필요합니다.");
  process.exit(1);
}

const TMP_ROOT = path.join(os.tmpdir(), "clipgrab");
fs.mkdirSync(TMP_ROOT, { recursive: true });

const ALLOWED_HOSTS = [
  "twitter.com",
  "x.com",
  "instagram.com",
  "threads.net",
  "threads.com",
  "youtube.com",
  "youtu.be",
  "youtube-nocookie.com",
];

// 리다이렉트를 먼저 풀어야 하는 호스트
const REDIRECT_HOSTS = ["t.co", "threads.net", "threads.com"];

/* ------------------------------------------------------------------ */
/* 쿠키 준비 (환경변수 base64 → 파일)                                   */
/* ------------------------------------------------------------------ */

const COOKIE_FILES = {};

function writeCookieFile(name, b64) {
  if (!b64) return;
  try {
    const decoded = Buffer.from(b64, "base64").toString("utf8");
    if (!decoded.includes("\t") && !decoded.includes("# Netscape")) {
      console.warn(`[cookies] ${name}: Netscape 형식이 아닌 것 같습니다. 무시하지 않고 그대로 사용합니다.`);
    }
    const file = path.join(TMP_ROOT, `cookies-${name}.txt`);
    fs.writeFileSync(file, decoded, { mode: 0o600 });
    COOKIE_FILES[name] = file;
    console.log(`[cookies] ${name} 쿠키 로드 완료`);
  } catch (error) {
    console.error(`[cookies] ${name} 쿠키 디코딩 실패:`, error.message);
  }
}

// base64 환경변수 (systemd 인자 길이 제한에 걸릴 수 있어 긴 쿠키는 파일 경로 방식을 권장)
writeCookieFile("default", process.env.YT_DLP_COOKIES_B64);
writeCookieFile("youtube", process.env.COOKIES_YOUTUBE_B64);
writeCookieFile("instagram", process.env.COOKIES_INSTAGRAM_B64);
writeCookieFile("x", process.env.COOKIES_X_B64);

// 플랫폼별 파일 경로. 반드시 해당 플랫폼에만 적용되며, 다른 플랫폼으로 새어나가지 않는다.
function registerCookieFilePath(name, filePath) {
  if (!filePath) return;
  if (!fs.existsSync(filePath)) {
    console.warn(`[cookies] ${name}: 파일을 찾을 수 없습니다: ${filePath}`);
    return;
  }
  COOKIE_FILES[name] = filePath;
  console.log(`[cookies] ${name} 쿠키 파일 등록: ${filePath}`);
}

registerCookieFilePath("youtube", process.env.YOUTUBE_COOKIES_FILE);
registerCookieFilePath("instagram", process.env.INSTAGRAM_COOKIES_FILE);
registerCookieFilePath("x", process.env.X_COOKIES_FILE);
registerCookieFilePath("threads", process.env.THREADS_COOKIES_FILE);

// 주의: YT_DLP_COOKIES_FILE은 "특정 플랫폼용이 없을 때 쓰는 진짜 공용 기본값"이다.
// 특정 플랫폼(예: 유튜브)만을 위한 쿠키라면 위의 YOUTUBE_COOKIES_FILE처럼
// 플랫폼 전용 변수를 쓸 것. 여기에 넣으면 지정 없는 모든 플랫폼에 적용된다.
if (process.env.YT_DLP_COOKIES_FILE && fs.existsSync(process.env.YT_DLP_COOKIES_FILE)) {
  COOKIE_FILES.default = process.env.YT_DLP_COOKIES_FILE;
}

/* ------------------------------------------------------------------ */
/* URL 유틸                                                            */
/* ------------------------------------------------------------------ */

function parseIdList(value = "") {
  return value.split(",").map((v) => v.trim()).filter(Boolean);
}

function hostMatches(hostname, list) {
  return list.some((h) => hostname === h || hostname.endsWith(`.${h}`));
}

function normalizeUrl(raw) {
  try {
    const url = new URL(String(raw).trim());
    if (!["http:", "https:"].includes(url.protocol)) return null;
    if (!hostMatches(url.hostname, [...ALLOWED_HOSTS, "t.co"])) return null;
    // 추적 파라미터 제거 (yt-dlp 추출 실패의 잦은 원인)
    for (const key of ["igsh", "igshid", "si", "feature", "s", "t", "utm_source", "utm_medium", "utm_campaign"]) {
      url.searchParams.delete(key);
    }
    return url.toString();
  } catch {
    return null;
  }
}

function extractUrls(text = "", limit = MAX_URLS_PER_MESSAGE) {
  const matches = text.match(/https?:\/\/[^\s]+/gi) || [];
  const seen = new Set();
  const result = [];
  for (const m of matches) {
    const url = normalizeUrl(m.replace(/[)>\]}.,!?"']+$/g, ""));
    if (url && !seen.has(url)) {
      seen.add(url);
      result.push(url);
    }
    if (result.length >= limit) break;
  }
  return result;
}

function platformOf(url) {
  try {
    const h = new URL(url).hostname;
    if (hostMatches(h, ["youtube.com", "youtu.be", "youtube-nocookie.com"])) return "youtube";
    if (hostMatches(h, ["instagram.com"])) return "instagram";
    if (hostMatches(h, ["threads.net", "threads.com"])) return "threads";
    if (hostMatches(h, ["x.com", "twitter.com"])) return "x";
    return "generic";
  } catch {
    return "generic";
  }
}

function needsRedirectResolve(url) {
  try {
    const parsed = new URL(url);
    if (hostMatches(parsed.hostname, ["t.co"])) return true;
    if (
      hostMatches(parsed.hostname, ["threads.net", "threads.com"]) &&
      parsed.pathname.startsWith("/share/")
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function extractCanonicalUrl(html) {
  const patterns = [
    /<link[^>]+rel=["']canonical["'][^>]+href=["']([^"']+)["']/i,
    /<link[^>]+href=["']([^"']+)["'][^>]+rel=["']canonical["']/i,
    /<meta[^>]+property=["']og:url["'][^>]+content=["']([^"']+)["']/i,
    /<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:url["']/i,
  ];
  for (const pattern of patterns) {
    const match = html.match(pattern);
    if (match?.[1]) return match[1].replaceAll("&amp;", "&");
  }
  return null;
}

async function fetchPage(url) {
  const response = await fetch(url, {
    redirect: "follow",
    headers: {
      "User-Agent": MOBILE_UA,
      "Accept": "text/html,application/xhtml+xml,*/*;q=0.8",
      "Accept-Language": "ko-KR,ko;q=0.9,en-US;q=0.8,en;q=0.7",
    },
    signal: AbortSignal.timeout(20000),
  });
  return { response, html: await response.text() };
}

async function resolveRedirect(url) {
  if (!needsRedirectResolve(url)) return url;
  try {
    const { response, html } = await fetchPage(url);
    const finalUrl = normalizeUrl(response.url);
    if (finalUrl && !needsRedirectResolve(finalUrl)) return finalUrl;
    const canonical = normalizeUrl(extractCanonicalUrl(html) || "");
    if (canonical && !needsRedirectResolve(canonical)) return canonical;
    return finalUrl || url;
  } catch (error) {
    console.error("리다이렉트 해석 실패:", error.message);
    return url;
  }
}

/* ------------------------------------------------------------------ */
/* 프로세스 실행 유틸                                                   */
/* ------------------------------------------------------------------ */

function run(cmd, args, { timeoutMs = DOWNLOAD_TIMEOUT_MS, cwd } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    let settled = false;
    const MAX_BUF = 2 * 1024 * 1024;

    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(new Error(`TIMEOUT: ${cmd} 실행이 제한 시간을 넘겼습니다.`));
    }, timeoutMs);

    function finish(error, value) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(value);
    }

    child.stdout.on("data", (c) => {
      if (out.length < MAX_BUF) out += c.toString();
    });
    child.stderr.on("data", (c) => {
      if (err.length < MAX_BUF) err += c.toString();
    });

    child.on("error", (error) => {
      if (error.code === "ENOENT") finish(new Error(`NOT_INSTALLED: ${cmd}`));
      else finish(error);
    });

    child.on("close", (code) => {
      if (code === 0) finish(null, { stdout: out, stderr: err });
      else finish(new Error(err.trim() || out.trim() || `${cmd} 종료 코드 ${code}`));
    });
  });
}

const ytDlp = (args, opts) => run("yt-dlp", args, opts);

/* ------------------------------------------------------------------ */
/* yt-dlp 인자 구성                                                     */
/* ------------------------------------------------------------------ */

function cookiesFor(platform) {
  return COOKIE_FILES[platform] || COOKIE_FILES.default || null;
}

function extractorArgsFor(platform) {
  const custom = process.env[`EXTRACTOR_ARGS_${platform.toUpperCase()}`];
  if (custom) return custom;
  if (platform === "youtube") {
    // 데이터센터 IP에서 "Sign in to confirm you're not a bot"이 뜰 때
    // 클라이언트를 바꾸면 우회되는 경우가 있다. 상황에 따라 env로 덮어쓸 수 있다.
    // 예전엔 player_client=default,tv 를 강제했지만, 클라이언트 요구사항이 자주 바뀌어
    // 오히려 실패를 유발한다. 기본은 yt-dlp 최신 기본값에 맡기고, 실패 시 아래 폴백을 쓴다.
    return process.env.EXTRACTOR_ARGS_YOUTUBE_DEFAULT || null;
  }
  return null;
}

// 플랫폼별 프록시. 오라클 등 데이터센터 IP는 YouTube/Instagram이 봇·비로그인으로 차단하므로
// Cloudflare WARP(wireproxy) 같은 프록시로 우회한다. 예) PROXY_YOUTUBE=socks5://127.0.0.1:40000
function proxyFor(platform) {
  return process.env[`PROXY_${platform.toUpperCase()}`] || process.env.YT_DLP_PROXY || null;
}

// YouTube 봇 확인에 걸렸을 때 차례로 시도할 player_client 조합 (env로 덮어쓰기 가능, ; 로 구분)
const YOUTUBE_FALLBACK_CLIENTS = (process.env.YOUTUBE_FALLBACK_CLIENTS || "tv_simply,web_safari;mweb;tv")
  .split(";")
  .map((v) => v.trim())
  .filter(Boolean);

function isBotCheckError(error) {
  const l = String(error?.message || error).toLowerCase();
  return l.includes("not a bot") || l.includes("sign in to confirm") || l.includes("po token");
}

function baseArgs(platform, { extractorOverride } = {}) {
  const args = [
    "--ignore-config",
    "--no-playlist",
    "--no-progress",
    "--no-warnings",
    // yt-dlp는 기본으로 Deno만 자동 인식한다. Node가 설치돼 있어도 명시하지 않으면
    // "JS runtimes: none" 상태가 되어 n-challenge 해석에 실패하고 포맷이 누락된다.
    // 이 봇을 실행 중인 Node 인터프리터 경로를 그대로 넘겨 별도 설치 없이 해결한다.
    "--js-runtimes", `node:${process.execPath}`,
    "--socket-timeout", "20",
    "--retries", "5",
    "--fragment-retries", "10",
    "--concurrent-fragments", "4",
  ];

  // 중요: YouTube에는 커스텀 User-Agent를 강제하지 않는다.
  // 모바일 UA + 웹 플레이어 클라이언트 조합이 403 / 포맷 불일치를 유발한다.
  if (platform !== "youtube") {
    args.push("--user-agent", MOBILE_UA);
  }

  const cookies = cookiesFor(platform);
  if (cookies) args.push("--cookies", cookies);

  const proxy = proxyFor(platform);
  if (proxy) args.push("--proxy", proxy);

  const extractor = extractorOverride || extractorArgsFor(platform);
  if (extractor) args.push("--extractor-args", extractor);

  return args;
}

/* ------------------------------------------------------------------ */
/* 다운로드                                                             */
/* ------------------------------------------------------------------ */

const VIDEO_EXTS = new Set([".mp4", ".mkv", ".webm", ".mov", ".m4v", ".avi", ".flv", ".ts"]);

async function findVideoFile(dir) {
  const names = await fsp.readdir(dir);
  const candidates = [];
  for (const name of names) {
    const ext = path.extname(name).toLowerCase();
    if (!VIDEO_EXTS.has(ext)) continue;
    if (/\.part$|\.ytdl$/i.test(name)) continue;
    // f137, f399 등 병합 전 조각 파일은 뒤로 미룬다
    const isFragment = /\.f\d+\./i.test(name);
    const stat = await fsp.stat(path.join(dir, name));
    candidates.push({ name, isFragment, size: stat.size, isMp4: ext === ".mp4" });
  }
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => {
    if (a.isFragment !== b.isFragment) return a.isFragment ? 1 : -1;
    if (a.isMp4 !== b.isMp4) return a.isMp4 ? -1 : 1;
    return b.size - a.size;
  });
  return path.join(dir, candidates[0].name);
}

async function readInfoJson(dir) {
  try {
    const names = await fsp.readdir(dir);
    const infoName = names.find((n) => n.endsWith(".info.json"));
    if (!infoName) return {};
    const raw = await fsp.readFile(path.join(dir, infoName), "utf8");
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

async function downloadWithYtDlp(url, platform, jobDir, opts = {}) {
  const args = [
    ...baseArgs(platform, opts),
    "--match-filter", `duration<?${MAX_DURATION_SEC}`,
    "--max-filesize", `${DOWNLOAD_LIMIT_MB}m`,
    "-f", "bv*+ba/b",
    "-S", `res:1080,vcodec:h264,acodec:aac,ext:mp4:m4a,size,br`,
    "--merge-output-format", "mp4",
    "--remux-video", "mp4",
    "--write-info-json",
    "--no-mtime",
    "-o", path.join(jobDir, "clip.%(ext)s"),
    url,
  ];

  const { stdout, stderr } = await ytDlp(args);
  const combined = `${stdout}\n${stderr}`;

  if (/does not pass filter|skipping\b/i.test(combined) && /duration/i.test(combined)) {
    throw new Error(`TOO_LONG: 영상 길이가 ${Math.round(MAX_DURATION_SEC / 60)}분 제한을 넘습니다.`);
  }
  if (/larger than max-filesize/i.test(combined)) {
    throw new Error(`TOO_BIG_SOURCE: 원본 파일이 ${DOWNLOAD_LIMIT_MB}MB 제한을 넘습니다.`);
  }

  const file = await findVideoFile(jobDir);
  if (!file) throw new Error("NO_OUTPUT: 다운로드된 영상 파일을 찾지 못했습니다.");
  return file;
}

/* ------------------------------------------------------------------ */
/* YouTube 폴백 (봇 확인 시 다른 player_client로 재시도)                 */
/* ------------------------------------------------------------------ */

async function clearDir(dir) {
  for (const name of await fsp.readdir(dir)) {
    await fsp.rm(path.join(dir, name), { recursive: true, force: true });
  }
}

async function youtubeClientFallback(url, jobDir, firstError, setStatus) {
  let lastError = firstError;
  for (const clients of YOUTUBE_FALLBACK_CLIENTS) {
    console.warn(`YouTube 봇 확인 → player_client=${clients} 로 재시도`);
    await setStatus("다른 방식으로 다시 시도 중입니다.");
    await clearDir(jobDir);
    try {
      return await downloadWithYtDlp(url, "youtube", jobDir, {
        extractorOverride: `youtube:player_client=${clients}`,
      });
    } catch (error) {
      lastError = error;
      if (!isBotCheckError(error)) break;
    }
  }
  throw lastError;
}

/* ------------------------------------------------------------------ */
/* Threads 폴백 (yt-dlp 추출기가 실패할 때 HTML에서 직접 찾기)           */
/* ------------------------------------------------------------------ */

function findMp4UrlsInHtml(html) {
  const unescaped = html.replaceAll("\\u0025", "%").replaceAll("\\/", "/").replaceAll("&amp;", "&");
  const found = new Set();

  const og = unescaped.match(/<meta[^>]+property=["']og:video(?::secure_url)?["'][^>]+content=["']([^"']+)["']/i);
  if (og?.[1]) found.add(og[1]);

  const patterns = [
    /"(?:playable_url_quality_hd|playable_url|browser_native_hd_url|browser_native_sd_url|hd_src|sd_src|video_url)"\s*:\s*"([^"]+)"/gi,
    /"url"\s*:\s*"(https:\/\/[^"]+\.mp4[^"]*)"/gi,
    /(https:\/\/[a-z0-9._-]*(?:cdninstagram|fbcdn)\.[a-z.]+\/[^"'\s\\]+\.mp4[^"'\s\\]*)/gi,
  ];

  for (const p of patterns) {
    let m;
    while ((m = p.exec(unescaped)) !== null) {
      if (m[1]?.startsWith("http")) found.add(m[1]);
    }
  }
  return [...found];
}

async function downloadDirect(mp4Url, jobDir) {
  const response = await fetch(mp4Url, {
    headers: { "User-Agent": MOBILE_UA, Referer: "https://www.threads.com/" },
    signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`직접 다운로드 실패: HTTP ${response.status}`);

  const target = path.join(jobDir, "clip.mp4");
  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.length < 10000) throw new Error("직접 다운로드 결과가 비어 있습니다.");
  await fsp.writeFile(target, buffer);
  return target;
}

async function threadsFallback(url, jobDir) {
  const { html } = await fetchPage(url);
  const urls = findMp4UrlsInHtml(html);
  if (urls.length === 0) throw new Error("HTML에서 영상 주소를 찾지 못했습니다.");

  let lastError;
  for (const candidate of urls.slice(0, 4)) {
    try {
      return await downloadDirect(candidate, jobDir);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError || new Error("Threads 폴백 실패");
}

/* ------------------------------------------------------------------ */
/* ffmpeg 후처리 (텔레그램 친화 포맷 / 용량 축소)                        */
/* ------------------------------------------------------------------ */

async function probe(filePath) {
  try {
    const { stdout } = await run(
      "ffprobe",
      [
        "-v", "error",
        "-show_entries", "format=duration,size:stream=codec_name,codec_type,width,height",
        "-of", "json",
        filePath,
      ],
      { timeoutMs: 30000 }
    );
    const data = JSON.parse(stdout);
    const video = (data.streams || []).find((s) => s.codec_type === "video") || {};
    const audio = (data.streams || []).find((s) => s.codec_type === "audio") || {};
    return {
      duration: Number(data.format?.duration) || null,
      size: Number(data.format?.size) || null,
      vcodec: video.codec_name || "",
      acodec: audio.codec_name || "",
      width: Number(video.width) || null,
      height: Number(video.height) || null,
    };
  } catch {
    return { duration: null, size: null, vcodec: "", acodec: "", width: null, height: null };
  }
}

async function transcode(input, jobDir, { targetMb, scaleDown }) {
  const output = path.join(jobDir, "out.mp4");
  const meta = await probe(input);
  const args = ["-y", "-i", input];

  if (targetMb && meta.duration && meta.duration > 1) {
    const totalKbit = (targetMb * 8 * 1024 * 0.9) / meta.duration;
    const audioKbps = 96;
    const videoKbps = Math.floor(totalKbit - audioKbps);
    if (videoKbps < 150) {
      throw new Error("TOO_BIG: 길이가 너무 길어 제한 용량으로 줄일 수 없습니다.");
    }
    args.push(
      "-c:v", "libx264", "-preset", "veryfast",
      "-b:v", `${videoKbps}k`,
      "-maxrate", `${Math.floor(videoKbps * 1.4)}k`,
      "-bufsize", `${videoKbps * 2}k`,
      "-c:a", "aac", "-b:a", `${audioKbps}k`
    );
  } else {
    args.push("-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-c:a", "aac", "-b:a", "128k");
  }

  const maxHeight = scaleDown ? 720 : 1080;
  args.push(
    "-vf", `scale='if(gt(ih,${maxHeight}),-2,iw)':'if(gt(ih,${maxHeight}),${maxHeight},ih)'`,
    "-pix_fmt", "yuv420p",
    "-movflags", "+faststart",
    output
  );

  await run("ffmpeg", args, { timeoutMs: DOWNLOAD_TIMEOUT_MS });
  return output;
}

async function prepareForTelegram(filePath, jobDir, onStatus) {
  let current = filePath;
  let meta = await probe(current);
  const limitBytes = TELEGRAM_LIMIT_MB * 1024 * 1024;
  const stat = await fsp.stat(current);

  const badCodec = meta.vcodec && !["h264", "avc1"].includes(meta.vcodec);
  const needShrink = stat.size > limitBytes;

  if (!badCodec && !needShrink) return { path: current, meta };

  if (!ALLOW_TRANSCODE) {
    if (needShrink) throw new Error("TOO_BIG");
    return { path: current, meta };
  }

  if (needShrink) await onStatus?.(`용량이 커서 압축 중입니다. (${(stat.size / 1048576).toFixed(1)}MB)`);
  else await onStatus?.("호환 포맷으로 변환 중입니다.");

  current = await transcode(current, jobDir, {
    targetMb: needShrink ? TELEGRAM_LIMIT_MB - 2 : null,
    scaleDown: needShrink,
  });

  let after = await fsp.stat(current);
  if (after.size > limitBytes) {
    current = await transcode(current, jobDir, { targetMb: TELEGRAM_LIMIT_MB - 6, scaleDown: true });
    after = await fsp.stat(current);
    if (after.size > limitBytes) throw new Error("TOO_BIG");
  }

  meta = await probe(current);
  return { path: current, meta };
}

/* ------------------------------------------------------------------ */
/* 오류 메시지 정리                                                     */
/* ------------------------------------------------------------------ */

function classifyError(error) {
  const msg = String(error?.message || error);
  const l = msg.toLowerCase();

  if (l.includes("not_installed: yt-dlp")) return "서버에 yt-dlp가 설치되어 있지 않습니다. 배포 로그를 확인해 주세요.";
  if (l.includes("not_installed: ffmpeg") || l.includes("not_installed: ffprobe"))
    return "서버에 ffmpeg가 설치되어 있지 않습니다. 배포 로그를 확인해 주세요.";
  if (l.includes("too_long")) return msg.replace(/^TOO_LONG:\s*/i, "");
  if (l.includes("too_big_source")) return msg.replace(/^TOO_BIG_SOURCE:\s*/i, "");
  if (l.includes("too_big")) return `압축해도 ${TELEGRAM_LIMIT_MB}MB 아래로 줄이지 못했습니다. 더 짧은 영상으로 시도해 주세요.`;
  if (l.includes("timeout")) return "제한 시간을 넘어 중단했습니다. 잠시 후 다시 시도해 주세요.";

  if (l.includes("sign in to confirm") || l.includes("confirm you") || l.includes("not a bot"))
    return proxyFor("youtube")
      ? "YouTube가 프록시 IP도 봇으로 판단했습니다. YouTube 쿠키(YOUTUBE_COOKIES_FILE)를 추가하거나 WARP를 재연결해 주세요."
      : "YouTube가 서버 IP를 봇으로 판단했습니다. setup-warp.sh로 프록시를 켜거나 YouTube 쿠키를 설정해 주세요.";
  if (l.includes("empty media response"))
    return "Instagram이 서버 IP의 비로그인 접근을 막았습니다. setup-warp.sh로 프록시를 켜거나 Instagram 쿠키를 설정해 주세요.";
  if (l.includes("login required") || l.includes("requires login") || l.includes("sign in") || l.includes("empty media response") || l.includes("rate-limit reached"))
    return "해당 플랫폼이 로그인을 요구합니다. 쿠키 설정 또는 쿠키 갱신이 필요합니다.";
  if (l.includes("429") || l.includes("too many requests") || l.includes("rate limit"))
    return "플랫폼 요청 제한에 걸렸습니다. 몇 분 뒤 다시 시도해 주세요.";
  if (l.includes("403") || l.includes("forbidden"))
    return "플랫폼에서 서버 접근을 차단했습니다. 쿠키 또는 다른 네트워크가 필요합니다.";
  if (l.includes("404") || l.includes("not found") || l.includes("unavailable"))
    return "게시물을 찾을 수 없습니다. 삭제되었거나 주소가 잘못되었을 수 있습니다.";
  if (l.includes("private") || l.includes("restricted"))
    return "비공개 게시물이거나 접근 권한이 없습니다.";
  if (l.includes("unsupported url") || l.includes("no suitable extractor"))
    return "지원되지 않는 링크 형식입니다. 공유 링크 대신 원본 게시물 주소를 보내주세요.";
  if (l.includes("no video formats") || l.includes("no formats found") || l.includes("no video could be found"))
    return "영상이 포함되지 않은 게시물이거나, yt-dlp 업데이트가 필요합니다.";
  if (l.includes("no_output"))
    return "다운로드는 됐지만 파일 생성에 실패했습니다. 다시 시도해 주세요.";

  return "다운로드에 실패했습니다. /diag 로 서버 상태를 확인해 보세요.";
}

/* ------------------------------------------------------------------ */
/* 동시 실행 제한                                                       */
/* ------------------------------------------------------------------ */

let running = 0;
const waiting = [];

function acquire() {
  if (running < MAX_CONCURRENT) {
    running += 1;
    return Promise.resolve();
  }
  return new Promise((resolve) => waiting.push(resolve));
}

function release() {
  const next = waiting.shift();
  if (next) next();
  else running = Math.max(0, running - 1);
}

/* ------------------------------------------------------------------ */
/* 봇                                                                  */
/* ------------------------------------------------------------------ */

// node-fetch(텔레그래프가 내부적으로 사용)가 --dns-result-order=ipv4first CLI 플래그를
// 항상 따르지는 않아, 일부 서버에서 IPv6 라우팅이 막혀 있으면 ETIMEDOUT이 반복될 수 있다.
// 텔레그램 API로 나가는 연결 자체를 IPv4로 고정해서 이 문제를 근본적으로 피한다.
const telegramAgent = new https.Agent({ family: 4, keepAlive: true });

const bot = new Telegraf(BOT_TOKEN, {
  handlerTimeout: 900000,
  telegram: { agent: telegramAgent },
});

function isAllowedUser(ctx) {
  if (ALLOWED_USER_IDS.length === 0) return true;
  return ALLOWED_USER_IDS.includes(String(ctx.from?.id));
}

function isDebugUser(ctx) {
  return DEBUG_USER_IDS.includes(String(ctx.from?.id));
}

function readableSize(bytes) {
  if (!Number.isFinite(bytes)) return "알 수 없음";
  return `${(bytes / 1048576).toFixed(1)}MB`;
}

bot.start((ctx) =>
  ctx.reply(
    [
      "링크를 보내면 mp4 파일로 돌려드립니다.",
      "",
      "지원: YouTube / Shorts, Instagram / Reels, Threads, X",
      "사용법: 영상 링크를 그대로 붙여넣기",
      "",
      "/id 내 텔레그램 ID",
      "/diag 서버 상태 점검",
    ].join("\n")
  )
);

bot.command("help", (ctx) =>
  ctx.reply(
    [
      "링크 붙여넣기 → mp4 수신.",
      "",
      `업로드 한도: ${TELEGRAM_LIMIT_MB}MB (초과 시 자동 압축 시도)`,
      `길이 한도: ${Math.round(MAX_DURATION_SEC / 60)}분`,
      `한 메시지당 최대 ${MAX_URLS_PER_MESSAGE}개 링크`,
      "",
      "실패가 반복되면 /diag 를 보내주세요.",
    ].join("\n")
  )
);

bot.command("id", (ctx) => ctx.reply(`내 Telegram user ID: ${ctx.from?.id}`));

bot.command("diag", async (ctx) => {
  if (!isAllowedUser(ctx)) return;
  const lines = ["서버 상태", ""];

  try {
    const { stdout } = await ytDlp(["--version"], { timeoutMs: 20000 });
    lines.push(`yt-dlp: ${stdout.trim()}`);
  } catch (error) {
    lines.push(`yt-dlp: 실패 (${String(error.message).slice(0, 80)})`);
  }

  try {
    const { stdout } = await run("ffmpeg", ["-version"], { timeoutMs: 20000 });
    lines.push(`ffmpeg: ${stdout.split("\n")[0].slice(0, 60)}`);
  } catch {
    lines.push("ffmpeg: 없음");
  }

  const cookieList = Object.keys(COOKIE_FILES);
  lines.push(`쿠키: ${cookieList.length ? cookieList.join(", ") : "없음"}`);
  const proxyLines = ["youtube", "instagram", "x", "threads"]
    .map((p) => `${p}=${proxyFor(p) ? "on" : "off"}`)
    .join(", ");
  lines.push(`프록시: ${proxyLines}`);
  lines.push(`node: ${process.version}`);
  lines.push(`동시 처리: ${running}/${MAX_CONCURRENT} (대기 ${waiting.length})`);
  lines.push(`한도: ${TELEGRAM_LIMIT_MB}MB / ${Math.round(MAX_DURATION_SEC / 60)}분`);

  await ctx.reply(lines.join("\n"));
});

async function handleOne(ctx, rawUrl) {
  const status = await ctx.reply("링크 확인 중입니다.");
  const setStatus = async (text) => {
    await ctx.telegram
      .editMessageText(ctx.chat.id, status.message_id, undefined, text)
      .catch(() => {});
  };

  const jobDir = path.join(TMP_ROOT, randomUUID());
  await fsp.mkdir(jobDir, { recursive: true });

  try {
    const url = await resolveRedirect(rawUrl);
    const platform = platformOf(url);
    if (url !== rawUrl) console.log(`URL 변환: ${rawUrl} -> ${url}`);

    await setStatus("다운로드 중입니다.");

    let filePath;
    try {
      filePath = await downloadWithYtDlp(url, platform, jobDir);
    } catch (error) {
      if (platform === "youtube" && isBotCheckError(error)) {
        filePath = await youtubeClientFallback(url, jobDir, error, setStatus);
      } else if (platform === "threads") {
        console.warn("Threads yt-dlp 실패, HTML 폴백 시도:", String(error.message).slice(0, 200));
        await setStatus("다른 방식으로 다시 시도 중입니다.");
        filePath = await threadsFallback(url, jobDir);
      } else {
        throw error;
      }
    }

    const info = await readInfoJson(jobDir);
    const prepared = await prepareForTelegram(filePath, jobDir, setStatus);
    const stat = await fsp.stat(prepared.path);

    await ctx.telegram.sendChatAction(ctx.chat.id, "upload_video").catch(() => {});

    const title = (info.title || "").trim();
    const uploader = (info.uploader || info.channel || info.uploader_id || "").trim();
    const caption = [
      title && title !== "video" ? title : "다운로드 완료",
      uploader ? `출처: ${uploader}` : "",
      `크기: ${readableSize(stat.size)}`,
    ]
      .filter(Boolean)
      .join("\n")
      .slice(0, 1000);

    const videoOptions = {
      caption,
      supports_streaming: true,
      reply_parameters: { message_id: ctx.message.message_id },
    };
    if (prepared.meta.width) videoOptions.width = prepared.meta.width;
    if (prepared.meta.height) videoOptions.height = prepared.meta.height;
    if (prepared.meta.duration) videoOptions.duration = Math.round(prepared.meta.duration);

    try {
      await ctx.replyWithVideo({ source: prepared.path }, videoOptions);
    } catch (videoError) {
      console.error("영상 전송 실패, 문서로 재시도:", videoError.message);
      await ctx.replyWithDocument(
        { source: prepared.path, filename: `clip-${Date.now()}.mp4` },
        { caption, reply_parameters: { message_id: ctx.message.message_id } }
      );
    }

    await ctx.telegram.deleteMessage(ctx.chat.id, status.message_id).catch(() => {});
  } catch (error) {
    console.error("처리 오류:", error);
    await setStatus(classifyError(error));
    if (isDebugUser(ctx)) {
      const raw = String(error?.stack || error?.message || error)
        .replaceAll(BOT_TOKEN, "[REDACTED]")
        .slice(-3500);
      await ctx.reply(`상세 로그\n\n${raw}`).catch(() => {});
    }
  } finally {
    await fsp.rm(jobDir, { recursive: true, force: true }).catch(() => {});
  }
}

bot.on("text", async (ctx) => {
  if (ctx.message.text.startsWith("/")) return;

  if (!isAllowedUser(ctx)) {
    await ctx.reply("허용된 사용자만 이용할 수 있습니다.");
    return;
  }

  const urls = extractUrls(ctx.message.text);
  if (urls.length === 0) {
    await ctx.reply("YouTube, Instagram, Threads, X 영상 링크를 보내주세요.");
    return;
  }

  if (running >= MAX_CONCURRENT) {
    await ctx.reply("앞선 작업이 처리 중입니다. 순서대로 진행합니다.");
  }

  for (const url of urls) {
    await acquire();
    try {
      await handleOne(ctx, url);
    } finally {
      release();
    }
  }
});

bot.catch((error, ctx) => {
  console.error("Bot error:", error);
  ctx?.reply?.("처리 중 오류가 발생했습니다.").catch(() => {});
});

/* ------------------------------------------------------------------ */
/* 부팅                                                                */
/* ------------------------------------------------------------------ */

async function logYtDlpVersion() {
  try {
    const { stdout } = await ytDlp(["--version"], { timeoutMs: 20000 });
    console.log(`yt-dlp 버전: ${stdout.trim()}`);
  } catch (error) {
    console.error("yt-dlp 확인 실패:", error.message);
  }
}

async function updateYtDlp() {
  if (!UPDATE_ON_BOOT) return;
  console.log("yt-dlp 업데이트 시도...");
  try {
    await run("python3", ["-m", "pip", "install", "--no-cache-dir", "-U", "--pre", "yt-dlp[default]"], {
      timeoutMs: 240000,
    });
    console.log("yt-dlp 업데이트 완료");
  } catch (error) {
    console.error("yt-dlp 업데이트 실패(무시하고 계속):", String(error.message).slice(0, 200));
  }
}

const app = express();
app.get("/", (_, res) => res.send("clipgrab telegram bot is running"));
app.get("/health", (_, res) => res.json({ ok: true, running, waiting: waiting.length }));
const server = app.listen(PORT, () => console.log(`Health server listening on ${PORT}`));

async function launchWithRetry(maxAttempts = 4, delayMs = 4000) {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await bot.launch({ dropPendingUpdates: true });
      return;
    } catch (error) {
      const msg = String(error?.message || error);

      if (msg.includes("409")) {
        console.error(
          "409 Conflict: 같은 토큰으로 다른 인스턴스가 이미 폴링 중입니다. 이전 배포 또는 로컬 실행을 종료해 주세요."
        );
        process.exit(1);
      }

      console.error(`봇 시작 실패 (시도 ${attempt}/${maxAttempts}):`, msg);
      // fetch 구현체마다 실제 원인이 다른 자리에 담긴다 (.cause, .code, .errno, .type 등).
      // 어디에 있든 놓치지 않도록 에러 객체 전체와 주요 필드를 모두 찍는다.
      console.error("상세 원인 (code):", error?.code ?? error?.cause?.code ?? "없음");
      console.error("상세 원인 (errno):", error?.errno ?? error?.cause?.errno ?? "없음");
      console.error("상세 원인 (type):", error?.type ?? "없음");
      console.error("전체 에러 객체:", error);

      if (attempt === maxAttempts) {
        console.error("최대 재시도 횟수를 넘겨 종료합니다. systemd가 프로세스를 재시작합니다.");
        process.exit(1);
      }

      console.log(`${delayMs / 1000}초 후 재시도합니다...`);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

(async () => {
  await updateYtDlp();
  await logYtDlpVersion();
  await launchWithRetry();
})();

console.log("Telegram bot starting");

function shutdown(signal) {
  console.log(`${signal} 수신, 종료합니다.`);
  bot.stop(signal);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000);
}

process.once("SIGINT", () => shutdown("SIGINT"));
process.once("SIGTERM", () => shutdown("SIGTERM"));
process.on("unhandledRejection", (reason) => console.error("unhandledRejection:", reason));
