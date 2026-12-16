"use strict";

const { spawn } = require("node:child_process");
const ffmpegPath = require("ffmpeg-static");

function searchYoutube(query, limit = 5) {
  return new Promise((resolve) => {
  const ytdlp = spawn("yt-dlp", [
    "--cookies", "cookies.txt",
    "-f", "bestaudio/best",
    "--no-playlist",
    "--no-warnings",
    "--js-runtimes", "node",
    "--extractor-args", "youtube:player_client=web",
    "-o", "-",
    videoUrl
  ]);
    
    let output = "";
    let errOutput = "";

    ytdlp.stdout.on("data", (chunk) => {
      output += chunk.toString();
    });

    ytdlp.stderr.on("data", (chunk) => {
      errOutput += chunk.toString();
    });

    ytdlp.on("close", (code) => {
      if (code !== 0 || !output.trim()) {
        console.error("[YouTube Search Error] code:", code, "detail:", errOutput.trim());
        return resolve([]);
      }

      const songs = [];
      const lines = output.trim().split("\n");
      for (const line of lines) {
        if (!line) continue;
        try {
          const item = JSON.parse(line);
          if (item && item.id) {
            const id = "yt_" + item.id;
            const thumb = item.thumbnails?.[0]?.url || "";
            const watchUrl = ["https://youtube.com", "/watch?v=", item.id].join("");
            songs.push({
              encodeId: id,
              id,
              title: item.title || "YouTube Audio",
              artistsNames: item.uploader || item.channel || "YouTube",
              duration: Math.floor(Number(item.duration || 0)),
              thumbnail: thumb,
              thumbnailM: thumb,
              sourceUrl: watchUrl
            });
          }
        } catch (_) {}
      }
      console.log(`[YouTube Search OK] Tìm thấy ${songs.length} bài cho từ khóa: ${query}`);
      resolve(songs);
    });

    ytdlp.on("error", (err) => {
      console.error("[YouTube Spawn Error] Không tìm thấy lệnh yt-dlp:", err.message);
      resolve([]);
    });
  });
}

function startYoutubeStream(req, res, rawId) {
  const videoId = String(rawId).replace(/^yt_/, "");
  const videoUrl = ["https://youtube.com", "/watch?v=", videoId].join("");

  let settled = false;
  let headerSent = false;

    const ytdlp = spawn("yt-dlp", [
    "-f", "bestaudio/best",
    "--no-playlist",
    "--no-warnings",
    "--js-runtimes", "node",
    "--extractor-args", "youtube:player_client=tv_embedded,ios,web",
    "-o", "-",
    videoUrl
  ]);


  const ffmpeg = spawn(ffmpegPath, [
    "-hide_banner", "-loglevel", "error",
    "-i", "pipe:0",
    "-vn", "-ac", "1", "-ar", "24000",
    "-codec:a", "libmp3lame", "-b:a", "96k",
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
    console.error("[YouTube Stream Error]:", err?.message || err);
    cleanup();
    if (!headerSent && !res.headersSent) {
      res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ err: -1, msg: "Unable to stream YouTube audio" }));
    } else if (!res.writableEnded) {
      res.destroy();
    }
  };

  ytdlp.stdout.pipe(ffmpeg.stdin);
  ytdlp.stderr.on("data", (d) => console.error("[yt-dlp stderr]:", d.toString().trim()));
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
