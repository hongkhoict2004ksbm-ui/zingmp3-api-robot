"use strict";

const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const ffmpegPath = require("ffmpeg-static");

function createYoutubeCookieConfig() {
  const cookiesFile = String(
    process.env.YOUTUBE_COOKIES_FILE || "/etc/secrets/cookies.txt"
  ).trim();
  if (!cookiesFile || !fs.existsSync(cookiesFile)) {
    console.warn("[YouTube] Cookie secret file not found; starting without cookies");
    return { args: [], cleanup: () => {} };
  }

  let tempDir;
  try {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "otto-yt-cookies-"));
    const writableCookieFile = path.join(tempDir, "cookies.txt");
    fs.copyFileSync(cookiesFile, writableCookieFile);
    fs.chmodSync(writableCookieFile, 0o600);
    console.log("[YouTube] Cookie secret file detected; using a private writable copy");
    return {
      args: ["--cookies", writableCookieFile],
      cleanup: () => {
        try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch (_) {}
      },
    };
  } catch (error) {
    if (tempDir) {
      try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch (_) {}
    }
    console.error("[YouTube] Could not prepare cookie file:", error?.message || error);
    return { args: [], cleanup: () => {} };
  }
}

function searchYoutube(query, limit = 5) {
  return new Promise((resolve) => {
    const cleanQuery = String(query || "").trim();
    const safeLimit = Math.max(1, Math.min(10, Number.parseInt(limit, 10) || 5));
    if (!cleanQuery) return resolve([]);

    const cookieConfig = createYoutubeCookieConfig();
    let cleaned = false;
    const cleanupCookies = () => {
      if (cleaned) return;
      cleaned = true;
      cookieConfig.cleanup();
    };

    let ytdlp;
    try {
      ytdlp = spawn("yt-dlp", [
        ...cookieConfig.args,
        "--flat-playlist",
        "--dump-json",
        "--no-warnings",
        "--skip-download",
        "--js-runtimes", "node",
        "--playlist-end", String(safeLimit),
        `ytsearch${safeLimit}:${cleanQuery}`,
      ], { stdio: ["ignore", "pipe", "pipe"] });
    } catch (err) {
      cleanupCookies();
      console.error("[YouTube Search Error] Could not start yt-dlp:", err.message);
      return resolve([]);
    }

    let output = "";
    let errOutput = "";
    ytdlp.stdout.setEncoding("utf8");
    ytdlp.stderr.setEncoding("utf8");
    ytdlp.stdout.on("data", (chunk) => {
      if (output.length < 2 * 1024 * 1024) output += chunk;
    });
    ytdlp.stderr.on("data", (chunk) => {
      if (errOutput.length < 16 * 1024) errOutput += chunk;
    });
    ytdlp.on("error", (err) => {
      cleanupCookies();
      console.error("[YouTube Search Error] yt-dlp unavailable:", err.message);
      resolve([]);
    });
    ytdlp.on("close", (code) => {
      cleanupCookies();
      if (code !== 0 || !output.trim()) {
        console.error("[YouTube Search Error] code:", code, "detail:", errOutput.trim());
        return resolve([]);
      }

      const songs = [];
      for (const line of output.trim().split(/\r?\n/)) {
        try {
          const item = JSON.parse(line);
          if (!item || !item.id) continue;
          const id = "yt_" + item.id;
          const thumbnails = Array.isArray(item.thumbnails) ? item.thumbnails : [];
          const thumbnail = item.thumbnail || thumbnails.at(-1)?.url || thumbnails[0]?.url || "";
          songs.push({
            encodeId: id,
            id,
            title: item.title || "YouTube Audio",
            artistsNames: item.uploader || item.channel || "YouTube",
            duration: Math.floor(Number(item.duration || 0)),
            thumbnail,
            thumbnailM: thumbnail,
            sourceUrl: `https://www.youtube.com/watch?v=${item.id}`,
          });
        } catch (_) {
          // Skip invalid metadata rows and preserve the remaining results.
        }
      }
      console.log(`[YouTube Search OK] Found ${songs.length} tracks for: ${cleanQuery}`);
      resolve(songs.slice(0, safeLimit));
    });
  });
}

function startYoutubeStream(req, res, rawId) {
  const videoId = String(rawId || "").replace(/^yt_/, "");
  if (!/^[a-zA-Z0-9_-]{11}$/.test(videoId)) {
    res.writeHead(400, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ err: -1, msg: "Invalid YouTube video ID" }));
    return;
  }
  if (!ffmpegPath) {
    res.writeHead(500, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ err: -1, msg: "FFmpeg binary is unavailable" }));
    return;
  }

  const videoUrl = `https://www.youtube.com/watch?v=${videoId}`;
  const cookieConfig = createYoutubeCookieConfig();
  let settled = false;
  let headerSent = false;
  let ytdlp;
  let ffmpeg;

  const cleanup = () => {
    if (ytdlp && !ytdlp.killed) ytdlp.kill("SIGKILL");
    if (ffmpeg && !ffmpeg.killed) ffmpeg.kill("SIGKILL");
    cookieConfig.cleanup();
  };

  const fail = (err) => {
    if (settled) return;
    settled = true;
    console.error("[YouTube Stream Error]:", err?.message || err);
    cleanup();
    if (!headerSent && !res.headersSent) {
      res.writeHead(502, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ err: -1, msg: "Unable to stream YouTube audio" }));
    } else if (!res.writableEnded) {
      res.destroy();
    }
  };

  try {
    ytdlp = spawn("yt-dlp", [
      ...cookieConfig.args,
      "-f", "bestaudio/best",
      "--no-playlist",
      "--no-warnings",
      "--js-runtimes", "node",
      "-o", "-",
      videoUrl,
    ], { stdio: ["ignore", "pipe", "pipe"] });

    ffmpeg = spawn(ffmpegPath, [
      "-hide_banner", "-loglevel", "error",
      "-i", "pipe:0",
      "-vn", "-ac", "1", "-ar", "24000",
      "-codec:a", "libmp3lame", "-b:a", "96k",
      "-flush_packets", "1",
      "-f", "mp3", "pipe:1",
    ], { stdio: ["pipe", "pipe", "pipe"] });
  } catch (err) {
    return fail(err);
  }

  ytdlp.stdout.pipe(ffmpeg.stdin);
  ytdlp.stderr.on("data", (chunk) => console.error("[yt-dlp stderr]:", chunk.toString().trim()));
  ytdlp.on("error", fail);
  ytdlp.on("close", (code) => {
    cookieConfig.cleanup();
    if (!settled && code !== 0) {
      fail(new Error(`yt-dlp exited with code ${code}`));
    }
  });
  ffmpeg.stdin.on("error", () => {});
  ffmpeg.on("error", fail);

  ffmpeg.stdout.on("data", (chunk) => {
    if (settled || res.destroyed) return;
    if (!headerSent && !res.headersSent) {
      headerSent = true;
      res.writeHead(200, {
        "content-type": "audio/mpeg",
        "cache-control": "no-store",
        "content-disposition": "inline; filename=music.mp3",
        "x-content-type-options": "nosniff",
      });
    }
    if (!res.writableEnded && !res.write(chunk)) {
      ffmpeg.stdout.pause();
      res.once("drain", () => {
        if (!settled && ffmpeg && !ffmpeg.killed) ffmpeg.stdout.resume();
      });
    }
  });

  ffmpeg.stderr.on("data", (chunk) => console.error("[ffmpeg]:", chunk.toString().trim()));
  ffmpeg.on("close", (code) => {
    if (settled) return;
    if (code !== 0) return fail(new Error(`FFmpeg exited with code ${code}`));
    settled = true;
    if (!headerSent && !res.headersSent) {
      res.writeHead(502, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ err: -1, msg: "YouTube returned an empty audio stream" }));
    } else if (!res.writableEnded) {
      res.end();
    }
  });

  res.on("close", () => {
    if (!res.writableEnded && !settled) { settled = true; cleanup(); }
  });
}

module.exports = { searchYoutube, startYoutubeStream };
