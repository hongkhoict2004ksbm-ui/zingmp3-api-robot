"use strict";

const { spawn } = require("node:child_process");
const ffmpegPath = require("ffmpeg-static");

// Tìm kiếm bài hát trên YouTube (trả về định dạng giống SoundCloud để robot hiểu)
function searchYoutube(query, limit = 5) {
  return new Promise((resolve) => {
    const ytdlp = spawn("yt-dlp", [
      "--dump-json",
      "--flat-playlist",
      "--no-warnings",
      `ytsearch${limit}:${query}`
    ]);

    let output = "";
    ytdlp.stdout.on("data", (chunk) => {
      output += chunk.toString();
    });

    ytdlp.on("close", () => {
      const songs = [];
      const lines = output.trim().split("\n");
      for (const line of lines) {
        if (!line) continue;
        try {
          const item = JSON.parse(line);
          if (item && item.id) {
            // Gắn tiền tố "yt_" vào ID để server biết đây là nhạc YouTube
            const id = "yt_" + item.id;
            const thumb = item.thumbnails?.[0]?.url || "";
            songs.push({
              encodeId: id,
              id,
              title: item.title || "YouTube Audio",
              artistsNames: item.uploader || item.channel || "YouTube",
              duration: Math.floor(Number(item.duration || 0)),
              thumbnail: thumb,
              thumbnailM: thumb,
              sourceUrl: `https://youtube.com{item.id}`
            });
          }
        } catch (_) {}
      }
      resolve(songs);
    });

    ytdlp.on("error", () => resolve([]));
  });
}

// Phát nhạc từ YouTube bằng ID (đã bỏ tiền tố "yt_")
function startYoutubeStream(req, res, rawId) {
  const videoId = String(rawId).replace(/^yt_/, "");
  const videoUrl = `https://youtube.com{videoId}`;

  let settled = false;
  let headerSent = false;

  const ytdlp = spawn("yt-dlp", [
    "-f", "bestaudio/best",
    "--no-playlist",
    "-o", "-", // Xuất dữ liệu audio thô ra stdout
    videoUrl
  ]);

  // Chuyển đổi sang đúng chuẩn MP3 24kHz Mono mà robot đang dùng
  const ffmpeg = spawn(ffmpegPath, [
    "-hide_banner", "-loglevel", "error",
    "-i", "pipe:0",
    "-vn", "-ac", "1", "-ar", "24000",
    "-codec:a", "libmp3lame", "-b:a", "128k",
    "-flush_packets", "1",
    "-f", "mp3", "pipe:1"
  ], { stdio: ["pipe", "pipe", "pipe"] });

  const cleanup = () => {
    if (!ytdlp.killed) ytdlp.kill("SIGKILL");
    if (!ffmpeg.killed) ffmpeg.kill("SIGKILL");
  };

  const fail = (err) => {
    if (settled) return;
    settled = true;
    console.error("YouTube stream failed:", err?.message || err);
    cleanup();
    if (!headerSent && !res.headersSent) {
      res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ err: -1, msg: "Unable to stream YouTube audio" }));
    } else if (!res.writableEnded) {
      res.destroy();
    }
  };

  ytdlp.stdout.pipe(ffmpeg.stdin);
  ytdlp.on("error", fail);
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
        "x-content-type-options": "nosniff"
      });
    }
    if (!res.writableEnded && !res.write(chunk)) {
      ffmpeg.stdout.pause();
      res.once("drain", () => {
        if (!settled && !ffmpeg.killed) ffmpeg.stdout.resume();
      });
    }
  });

  ffmpeg.on("close", () => {
    if (!settled) {
      settled = true;
      if (!res.writableEnded) res.end();
    }
  });

  req.on("close", () => { settled = true; cleanup(); });
  res.on("close", () => { if (!res.writableEnded) { settled = true; cleanup(); } });
}

module.exports = { searchYoutube, startYoutubeStream };
