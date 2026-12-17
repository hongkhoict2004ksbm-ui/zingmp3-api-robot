"use strict";

const { searchYoutube, startYoutubeStream } = require("./youtube");
const http = require("node:http");
const { spawn } = require("node:child_process");
const ffmpegPath = require("ffmpeg-static");
const scdl = require("soundcloud-downloader").default;

const PORT = Number(process.env.PORT || 5555);
const API_TOKEN = (process.env.API_TOKEN || "").trim();
const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || "").trim().replace(/\/$/, "");

const CACHE_TTL_MS = 3 * 60 * 1000;
const MAX_CACHE_ENTRIES = 200;
const searchCache = new Map();
const trackInfoCache = new Map();

function getCached(map, key) {
  const entry = map.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    map.delete(key);
    return null;
  }
  return entry.value;
}

function setCached(map, key, value, ttlMs = CACHE_TTL_MS) {
  if (map.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = map.keys().next().value;
    if (oldestKey !== undefined) map.delete(oldestKey);
  }
  map.set(key, { value, expiresAt: Date.now() + ttlMs });
}

function json(res, status, body) {
  if (res.headersSent) return res.end();
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

function isAuthorized(req) {
  if (!API_TOKEN) return true;
  return String(req.headers["x-api-key"] || "").trim() === API_TOKEN;
}

function publicBaseUrl(req) {
  if (PUBLIC_BASE_URL) return PUBLIC_BASE_URL;
  const host = String(req.headers["x-forwarded-host"] || req.headers.host || "localhost").split(",")[0].trim();
  const proto = String(req.headers["x-forwarded-proto"] || "http").split(",")[0].trim();
  return proto + "://" + host;
}

function isYoutubeId(value) {
  return /^yt_[a-zA-Z0-9_-]{6,20}$/.test(String(value || "").trim());
}

function normalizeTrackId(value) {
  const raw = String(value || "").trim();
  if (isYoutubeId(raw)) return raw;
  const id = raw.replace(/^soundcloud:tracks:/, "");
  if (!/^\d{1,20}$/.test(id)) throw new Error("Invalid Track ID");
  return id;
}

function trackToSong(track) {
  const id = track && track.id != null ? String(track.id) : "";
  if (!/^\d{1,20}$/.test(id)) return null;
  const artwork = track.artwork_url || track.user?.avatar_url || "";
  return {
    encodeId: id,
    id,
    title: track.title || "Unknown title",
    artistsNames: track.user?.username || track.publisher_metadata?.artist || "SoundCloud",
    duration: Math.floor(Number(track.duration || 0) / 1000),
    thumbnail: artwork,
    thumbnailM: artwork,
    sourceUrl: track.permalink_url || "",
  };
}

async function searchTracks(query) {
  const cacheKey = query.toLowerCase();
  const cached = getCached(searchCache, cacheKey);
  if (cached) return cached;

  const scPromise = scdl.search({ query, resourceType: "tracks", limit: 5 })
    .then((response) => {
      const collection = Array.isArray(response) ? response : response?.collection;
      if (!Array.isArray(collection)) return [];
      return collection
        .filter((item) => item && item.streamable !== false)
        .map(trackToSong)
        .filter(Boolean)
        .slice(0, 2);
    })
    .catch((error) => {
      console.error("[SoundCloud Search Error]:", error?.message || error);
      return [];
    });

  const ytPromise = searchYoutube(query, 3);

  // Keep one provider's failure from discarding successful results from the other.
  const [ytResult, scResult] = await Promise.allSettled([ytPromise, scPromise]);
  const ytSongs = ytResult.status === "fulfilled" && Array.isArray(ytResult.value)
    ? ytResult.value
    : [];
  const scSongs = scResult.status === "fulfilled" && Array.isArray(scResult.value)
    ? scResult.value
    : [];
  if (ytResult.status === "rejected") {
    console.error("YouTube search failed:", ytResult.reason?.message || ytResult.reason);
  }
  if (scResult.status === "rejected") {
    console.error("SoundCloud search failed:", scResult.reason?.message || scResult.reason);
  }
  // Prefer SoundCloud entries: they can be streamed by this API on Vercel too.
  const songs = [...scSongs, ...ytSongs];

  if (songs.length > 0) setCached(searchCache, cacheKey, songs);
  return songs;
}

async function getTrackInfo(id) {
  const normalizedId = normalizeTrackId(id);
  const cached = getCached(trackInfoCache, normalizedId);
  if (cached) return cached;

  const numericId = Number(normalizedId);
  const tracks = await scdl.getTrackInfoByID([numericId]);
  const track = Array.isArray(tracks) ? tracks[0] : null;
  if (!track || !track.permalink_url) throw new Error("SoundCloud track not found or unavailable");
  const info = await scdl.getInfo(track.permalink_url);
  setCached(trackInfoCache, normalizedId, info);
  return info;
}

async function getPlayableTrack(id) {
  const info = await getTrackInfo(id);
  const transcodings = info.media?.transcodings;
  if (!Array.isArray(transcodings) || transcodings.length === 0) {
    throw new Error("This SoundCloud track has no playable audio stream");
  }
  return info;
}

function startMp3Stream(req, res, rawId) {
  const id = normalizeTrackId(rawId);

  // Điều hướng sang YouTube nếu ID có tiền tố yt_
  if (isYoutubeId(id)) {
    return startYoutubeStream(req, res, id);
  }

  let source = null;
  let ffmpeg = null;
  let settled = false;
  let headerSent = false;

  const cleanup = () => {
    if (source && !source.destroyed) source.destroy();
    if (ffmpeg && !ffmpeg.killed) ffmpeg.kill("SIGKILL");
  };

  const fail = (error) => {
    if (settled) return;
    settled = true;
    console.error("SoundCloud MP3 stream failed:", error?.message || error);
    cleanup();
    if (!headerSent && !res.headersSent) {
      json(res, 502, { err: -1, msg: "Unable to create MP3 audio stream" });
    } else if (!res.writableEnded) {
      res.destroy();
    }
  };

  const ensureAudioHeader = () => {
    if (headerSent || res.headersSent || res.writableEnded || settled) return;
    headerSent = true;
    res.writeHead(200, {
      "content-type": "audio/mpeg",
      "cache-control": "no-store",
      "content-disposition": "inline; filename=music.mp3",
      "x-content-type-options": "nosniff",
    });
  };

  getPlayableTrack(id).then(async (info) => {
    if (settled || res.destroyed) return;
    if (!ffmpegPath) throw new Error("FFmpeg binary is unavailable");

    source = await scdl.download(info.permalink_url, false);
    if (settled || res.destroyed) {
      if (source && !source.destroyed) source.destroy();
      return;
    }

    ffmpeg = spawn(ffmpegPath, [
      "-hide_banner", "-loglevel", "error",
      "-i", "pipe:0",
      "-vn", "-ac", "1", "-ar", "24000",
      "-codec:a", "libmp3lame", "-b:a", "128k",
      "-flush_packets", "1",
      "-f", "mp3", "pipe:1",
    ], { stdio: ["pipe", "pipe", "pipe"] });

    source.on("error", fail);
    ffmpeg.stdin.on("error", fail);

    ffmpeg.stdout.on("data", (chunk) => {
      if (settled || res.destroyed) return;
      ensureAudioHeader();
      if (!res.writableEnded && !res.write(chunk)) {
        ffmpeg.stdout.pause();
        res.once("drain", () => {
          if (!settled && ffmpeg && !ffmpeg.killed) ffmpeg.stdout.resume();
        });
      }
    });

    ffmpeg.stderr.on("data", (chunk) => console.error("ffmpeg:", chunk.toString().trim()));
    ffmpeg.on("error", fail);
    ffmpeg.on("close", (code) => {
      if (settled) return;
      settled = true;
      if (code !== 0) {
        if (!headerSent && !res.headersSent) {
          json(res, 502, { err: -1, msg: "Unable to transcode SoundCloud audio" });
        } else if (!res.writableEnded) {
          res.destroy();
        }
        return;
      }
      if (!headerSent && !res.headersSent) {
        json(res, 502, { err: -1, msg: "SoundCloud returned an empty audio stream" });
        return;
      }
      if (!res.writableEnded) res.end();
    });

    res.on("close", () => {
      if (!res.writableEnded && !settled) { settled = true; cleanup(); }
    });

    source.pipe(ffmpeg.stdin);
  }).catch(fail);
}

async function handler(req, res) {
  try {
    const requestUrl = new URL(req.url, "http://" + (req.headers.host || "localhost"));
    const path = requestUrl.pathname;

    if (path === "/" || path === "/health" || path === "/api/health") {
      return json(res, 200, { ok: true, provider: "soundcloud-youtube-hybrid" });
    }
    if (!isAuthorized(req)) return json(res, 401, { err: -1, msg: "Unauthorized" });

    if (path === "/api/search") {
      const query = (requestUrl.searchParams.get("q") || "").trim();
      if (!query) return json(res, 400, { err: -1, msg: "Missing query q" });
      const songs = await searchTracks(query);
      return json(res, 200, { err: 0, msg: "Success", data: { songs } });
    }

    if (path === "/api/info-song") {
      const id = normalizeTrackId(requestUrl.searchParams.get("id"));
      if (isYoutubeId(id)) {
        return json(res, 200, { err: 0, msg: "Success", data: { encodeId: id, id, title: "YouTube Track" } });
      }
      const info = await getTrackInfo(id);
      const song = trackToSong(info);
      if (!song) return json(res, 404, { err: -1, msg: "SoundCloud track not found" });
      return json(res, 200, { err: 0, msg: "Success", data: song });
    }

    if (path === "/api/song") {
      const id = normalizeTrackId(requestUrl.searchParams.get("id"));
      const streamUrl = publicBaseUrl(req) + "/api/audio?id=" + encodeURIComponent(id);
      return json(res, 200, { err: 0, msg: "Success", data: { "128": streamUrl } });
    }

    if (path === "/api/audio") {
      startMp3Stream(req, res, requestUrl.searchParams.get("id"));
      return;
    }

    if (path === "/api/song/stream") {
      const id = normalizeTrackId(requestUrl.searchParams.get("id"));
      const streamUrl = publicBaseUrl(req) + "/api/audio?id=" + encodeURIComponent(id);
      res.writeHead(302, { location: streamUrl, "cache-control": "no-store" });
      return res.end();
    }

    return json(res, 404, { error: "Not found" });
  } catch (error) {
    console.error("API request failed:", error?.message || error);
    return json(res, 502, { err: -1, msg: error?.message || "Internal error" });
  }
}

module.exports = handler;

if (require.main === module) {
  http.createServer(handler).listen(PORT, "0.0.0.0", () => {
    console.log("Hybrid SoundCloud + YouTube API listening on port " + PORT);
  });
}
