import "dotenv/config";
import express from "express";
import { Telegraf } from "telegraf";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const PORT = Number(process.env.PORT || 3000);
const MAX_FILE_SIZE_MB = Number(process.env.MAX_FILE_SIZE_MB || 48);
const DOWNLOAD_TIMEOUT_MS = Number(process.env.DOWNLOAD_TIMEOUT_MS || 180000);
const YT_DLP_COOKIES_FILE = process.env.YT_DLP_COOKIES_FILE || "";
const YT_DLP_USER_AGENT = process.env.YT_DLP_USER_AGENT ||
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) " +
  "AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1";

const ALLOWED_USER_IDS = parseIdList(process.env.ALLOWED_TELEGRAM_USER_IDS);
const DEBUG_USER_IDS = parseIdList(process.env.DEBUG_TELEGRAM_USER_IDS);

if (!BOT_TOKEN) {
  console.error("환경변수 TELEGRAM_BOT_TOKEN이 필요합니다.");
  process.exit(1);
}

const ALLOWED_HOSTS = [
  "twitter.com",
  "x.com",
  "mobile.twitter.com",
  "instagram.com",
  "www.instagram.com",
  "threads.net",
  "www.threads.net",
  "threads.com",
  "www.threads.com",
  "youtube.com",
  "www.youtube.com",
  "m.youtube.com",
  "youtu.be"
];

function parseIdList(value = "") {
  return value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function isAllowedUser(ctx) {
  if (ALLOWED_USER_IDS.length === 0) return true;
  return ALLOWED_USER_IDS.includes(String(ctx.from?.id));
}

function isDebugUser(ctx) {
  return DEBUG_USER_IDS.includes(String(ctx.from?.id));
}

function normalizeUrl(raw) {
  try {
    const url = new URL(raw.trim());
    if (!["http:", "https:"].includes(url.protocol)) return null;

    const allowed = ALLOWED_HOSTS.some(
      (host) => url.hostname === host || url.hostname.endsWith(`.${host}`)
    );

    return allowed ? url.toString() : null;
  } catch {
    return null;
  }
}

function extractFirstUrl(text = "") {
  const match = text.match(/https?:\/\/[^\s]+/i);
  if (!match) return null;
  return normalizeUrl(match[0].replace(/[)>\]}.,!?]+$/g, ""));
}

function isThreadsShareUrl(url) {
  try {
    const parsed = new URL(url);
    return (
      ["threads.com", "www.threads.com", "threads.net", "www.threads.net"].includes(parsed.hostname) &&
      parsed.pathname.startsWith("/share/")
    );
  } catch {
    return false;
  }
}

function extractCanonicalUrl(html) {
  const patterns = [
    /<link[^>]+rel=["']canonical["'][^>]+href=["']([^"']+)["']/i,
    /<link[^>]+href=["']([^"']+)["'][^>]+rel=["']canonical["']/i,
    /<meta[^>]+property=["']og:url["'][^>]+content=["']([^"']+)["']/i,
    /<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:url["']/i
  ];

  for (const pattern of patterns) {
    const match = html.match(pattern);
    if (match?.[1]) return match[1].replaceAll("&amp;", "&");
  }

  return null;
}

async function resolveThreadsShareUrl(url) {
  if (!isThreadsShareUrl(url)) return url;

  try {
    const response = await fetch(url, {
      method: "GET",
      redirect: "follow",
      headers: {
        "User-Agent": YT_DLP_USER_AGENT,
        "Accept-Language": "ko-KR,ko;q=0.9,en-US;q=0.8,en;q=0.7"
      },
      signal: AbortSignal.timeout(15000)
    });

    if (!response.ok) {
      throw new Error(`Threads 공유 링크 확인 실패: HTTP ${response.status}`);
    }

    const redirected = normalizeUrl(response.url);
    if (redirected && !isThreadsShareUrl(redirected)) return redirected;

    const html = await response.text();
    const canonical = normalizeUrl(extractCanonicalUrl(html) || "");
    if (canonical && !isThreadsShareUrl(canonical)) return canonical;

    return redirected || url;
  } catch (error) {
    console.error("Threads 공유 링크 변환 실패:", error);
    return url;
  }
}

function buildCommonYtDlpArgs() {
  const args = [
    "--no-playlist",
    "--socket-timeout", "30",
    "--retries", "3",
    "--fragment-retries", "3",
    "--user-agent", YT_DLP_USER_AGENT
  ];

  if (YT_DLP_COOKIES_FILE && fs.existsSync(YT_DLP_COOKIES_FILE)) {
    args.push("--cookies", YT_DLP_COOKIES_FILE);
  }

  return args;
}

function runYtDlp(args, { timeoutMs = DOWNLOAD_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn("yt-dlp", args, { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    let settled = false;

    const finishReject = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    };

    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finishReject(new Error("다운로드 시간이 너무 오래 걸려 중단했어요."));
    }, timeoutMs);

    child.stdout.on("data", (chunk) => {
      out += chunk.toString();
    });

    child.stderr.on("data", (chunk) => {
      err += chunk.toString();
    });

    child.on("error", (error) => {
      if (error.code === "ENOENT") {
        finishReject(new Error("서버에 yt-dlp가 설치되어 있지 않아요."));
      } else {
        finishReject(error);
      }
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);

      if (code === 0) resolve(out);
      else reject(new Error(err.trim() || `yt-dlp 종료 코드: ${code}`));
    });
  });
}

async function getVideoInfo(url) {
  try {
    const out = await runYtDlp([
      ...buildCommonYtDlpArgs(),
      "-J",
      url
    ], { timeoutMs: 45000 });

    const info = JSON.parse(out);
    return {
      title: info.title || "video",
      duration: info.duration,
      uploader: info.uploader || info.channel || ""
    };
  } catch (error) {
    console.error("영상 정보 조회 실패:", error);
    return { title: "video", duration: null, uploader: "" };
  }
}

function readableSize(bytes) {
  if (!Number.isFinite(bytes)) return "알 수 없음";
  const mb = bytes / 1024 / 1024;
  return `${mb.toFixed(1)}MB`;
}

async function downloadVideo(url) {
  const id = randomUUID();
  const outTemplate = path.join(os.tmpdir(), `${id}.%(ext)s`);

  await runYtDlp([
    ...buildCommonYtDlpArgs(),
    "-f", "bv*[ext=mp4]+ba[ext=m4a]/b[ext=mp4]/b",
    "--merge-output-format", "mp4",
    "--max-filesize", `${MAX_FILE_SIZE_MB}m`,
    "-o", outTemplate,
    url
  ]);

  const file = fs.readdirSync(os.tmpdir()).find((name) => name.startsWith(id));
  if (!file) throw new Error("다운로드 파일을 찾지 못했어요.");

  const filePath = path.join(os.tmpdir(), file);
  const stat = fs.statSync(filePath);

  if (stat.size > MAX_FILE_SIZE_MB * 1024 * 1024) {
    fs.unlinkSync(filePath);
    throw new Error(`파일이 너무 커요. 현재 제한은 ${MAX_FILE_SIZE_MB}MB입니다.`);
  }

  return filePath;
}

function cleanup(filePath) {
  if (!filePath) return;
  fs.unlink(filePath, () => {});
}

function classifyDownloadError(error) {
  const msg = String(error?.message || error);
  const lower = msg.toLowerCase();

  if (lower.includes("서버에 yt-dlp가 설치되어 있지")) {
    return "서버에 yt-dlp가 설치되어 있지 않아요.";
  }

  if (lower.includes("unsupported url") || lower.includes("no suitable extractor")) {
    return "현재 지원되지 않는 링크 형식이에요. 공유 링크 대신 원본 게시물 링크를 보내주세요.";
  }

  if (
    lower.includes("login required") ||
    lower.includes("cookies") ||
    lower.includes("sign in") ||
    lower.includes("login to view")
  ) {
    return "해당 플랫폼의 로그인 인증이 필요하거나 로그인 쿠키가 만료되었어요.";
  }

  if (
    lower.includes("429") ||
    lower.includes("too many requests") ||
    lower.includes("rate-limit") ||
    lower.includes("rate limit")
  ) {
    return "플랫폼의 요청 제한에 걸렸어요. 잠시 후 다시 시도해 주세요.";
  }

  if (lower.includes("403") || lower.includes("forbidden")) {
    return "플랫폼에서 서버의 접근을 차단했어요. 쿠키 또는 다른 네트워크가 필요할 수 있어요.";
  }

  if (
    lower.includes("empty media response") ||
    lower.includes("no video formats") ||
    lower.includes("no formats found")
  ) {
    return "플랫폼에서 영상 정보를 반환하지 않았어요. yt-dlp 업데이트나 로그인 인증이 필요할 수 있어요.";
  }

  if (
    lower.includes("too large") ||
    lower.includes("파일이 너무") ||
    lower.includes("file is larger than max-filesize")
  ) {
    return `파일이 너무 커요. 현재 제한은 ${MAX_FILE_SIZE_MB}MB입니다.`;
  }

  if (lower.includes("시간이 너무 오래") || lower.includes("timeout") || lower.includes("timed out")) {
    return "다운로드 시간이 초과됐어요. 잠시 후 다시 시도해 주세요.";
  }

  if (lower.includes("private") || lower.includes("비공개")) {
    return "비공개 게시물이거나 접근 권한이 없는 영상이에요.";
  }

  return "다운로드에 실패했어요. 플랫폼에서 접근을 제한했거나 링크 형식이 지원되지 않을 수 있어요.";
}

async function sendDebugError(ctx, error) {
  if (!isDebugUser(ctx)) return;

  const raw = String(error?.stack || error?.message || error);
  const safeText = raw
    .replaceAll(BOT_TOKEN, "[REDACTED_BOT_TOKEN]")
    .slice(-3000);

  await ctx.reply(`상세 오류 로그\n\n${safeText}`).catch(() => {});
}

const bot = new Telegraf(BOT_TOKEN);

bot.start((ctx) => {
  ctx.reply([
    "안녕하세요. 링크를 보내면 영상 파일로 변환해서 돌려드릴게요.",
    "",
    "지원 링크: YouTube Shorts, Instagram Reels, Threads, X/Twitter",
    "사용법: 영상 링크를 이 채팅방에 그대로 붙여넣기",
    "내 텔레그램 ID 확인: /id"
  ].join("\n"));
});

bot.command("help", (ctx) => {
  ctx.reply([
    "사용법",
    "1) 쇼츠/릴스/Threads/X 링크 복사",
    "2) 이 봇에게 링크 전송",
    "3) mp4 파일 수신",
    "",
    `파일 제한: ${MAX_FILE_SIZE_MB}MB`,
    "비공개 게시물, 로그인 필요한 게시물, 너무 긴 영상은 실패할 수 있어요.",
    "Threads 공유 링크는 가능한 경우 원본 게시물 주소로 자동 변환합니다."
  ].join("\n"));
});

bot.command("id", (ctx) => {
  ctx.reply(`내 Telegram user ID: ${ctx.from?.id}`);
});

bot.on("text", async (ctx) => {
  if (!isAllowedUser(ctx)) {
    await ctx.reply("허용된 사용자만 이용할 수 있어요.");
    return;
  }

  let url = extractFirstUrl(ctx.message.text);
  if (!url) {
    await ctx.reply("YouTube Shorts, Instagram Reels, Threads, X/Twitter 링크를 보내주세요.");
    return;
  }

  let filePath;
  const status = await ctx.reply("링크 확인 중이에요. 잠시만 기다려주세요.");

  try {
    if (isThreadsShareUrl(url)) {
      const resolved = await resolveThreadsShareUrl(url);
      console.log(`Threads URL resolved: ${url} -> ${resolved}`);
      url = resolved;
    }

    const info = await getVideoInfo(url);

    await ctx.telegram.editMessageText(
      ctx.chat.id,
      status.message_id,
      undefined,
      `다운로드 중이에요.\n${info.title ? `제목: ${info.title}` : ""}`.trim()
    ).catch(() => {});

    filePath = await downloadVideo(url);
    const size = fs.statSync(filePath).size;

    await ctx.telegram.sendChatAction(ctx.chat.id, "upload_video");

    const captionParts = [
      info.title && info.title !== "video" ? info.title : "다운로드 완료",
      `파일 크기: ${readableSize(size)}`
    ];

    try {
      await ctx.replyWithVideo({ source: filePath }, {
        caption: captionParts.join("\n"),
        reply_parameters: { message_id: ctx.message.message_id }
      });
    } catch (videoError) {
      console.error("영상 전송 실패, 문서 전송으로 재시도:", videoError);
      await ctx.replyWithDocument(
        { source: filePath, filename: `clip-${Date.now()}.mp4` },
        {
          caption: captionParts.join("\n"),
          reply_parameters: { message_id: ctx.message.message_id }
        }
      );
    }

    await ctx.telegram.editMessageText(
      ctx.chat.id,
      status.message_id,
      undefined,
      "완료했어요."
    ).catch(() => {});
  } catch (error) {
    console.error("다운로드 오류:", error);

    const friendly = classifyDownloadError(error);
    await ctx.telegram.editMessageText(
      ctx.chat.id,
      status.message_id,
      undefined,
      friendly
    ).catch(() => ctx.reply(friendly));

    await sendDebugError(ctx, error);
  } finally {
    cleanup(filePath);
  }
});

bot.catch((error) => {
  console.error("Bot error:", error);
});

const app = express();
app.get("/", (_, res) => res.send("clipgrab telegram bot is running"));
app.get("/health", (_, res) => res.json({ ok: true }));
app.listen(PORT, () => console.log(`Health server listening on ${PORT}`));

bot.launch({ dropPendingUpdates: true });
console.log("Telegram bot started");

process.once("SIGINT", () => bot.stop("SIGINT"));
process.once("SIGTERM", () => bot.stop("SIGTERM"));
