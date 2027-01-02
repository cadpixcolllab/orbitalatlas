const express = require("express");
const http = require("http");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const cors = require("cors");
const { Server } = require("socket.io");

const app = express();
app.use(cors());
app.use(express.json({ limit: "1mb" }));

const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: "*",
    methods: ["GET", "POST", "PUT", "DELETE"],
  },
});

const PORT = process.env.PORT || 3000;
// Set DEV_CODE in Railway Variables so it is never stored in a public GitHub repo.
const DEV_CODE = (process.env.DEV_CODE || "AOC20267").trim().toUpperCase();
function verifyDevCode(input) {
  const a = crypto.createHash("sha256").update(String(input || "").trim().toUpperCase()).digest();
  const b = crypto.createHash("sha256").update(DEV_CODE).digest();
  return crypto.timingSafeEqual(a, b);
}
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, "data", "state.json");
const VALID_BUCKETS = ["customLaunches", "customNews", "customProbes"];

// Live external feed endpoints (free, no API keys required)
const NEWS_API_URL = "https://api.spaceflightnewsapi.net/v4/articles/?limit=12";
const LAUNCH_API_URL = "https://ll.thespacedevs.com/2.2.0/launch/upcoming/?limit=16";
const NEWS_POLL_MS = 60 * 1000; // Check news every 1 minute
const LAUNCH_POLL_MS = 5 * 60 * 1000; // Check launches every 5 min (respects LL2 15 req/hr free limit)

function createDefaultState() {
  return {
    announcements: [],
    customLaunches: [],
    customNews: [],
    customProbes: [],
    issues: [],
  };
}

function loadState() {
  try {
    if (!fs.existsSync(DATA_FILE)) return createDefaultState();
    const raw = fs.readFileSync(DATA_FILE, "utf8");
    const parsed = JSON.parse(raw);
    return {
      announcements: Array.isArray(parsed.announcements) ? parsed.announcements : [],
      customLaunches: Array.isArray(parsed.customLaunches) ? parsed.customLaunches : [],
      customNews: Array.isArray(parsed.customNews) ? parsed.customNews : [],
      customProbes: Array.isArray(parsed.customProbes) ? parsed.customProbes : [],
      issues: Array.isArray(parsed.issues) ? parsed.issues : [],
    };
  } catch (err) {
    console.warn("Could not read state file, starting fresh:", err.message);
    return createDefaultState();
  }
}

let state = loadState();

const liveFeeds = {
  news: [],
  launches: [],
  lastNewsUpdate: null,
  lastLaunchUpdate: null,
  lastCheck: null,
};

function persistState() {
  try {
    fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
    fs.writeFileSync(DATA_FILE, JSON.stringify(state, null, 2), "utf8");
  } catch (err) {
    console.error("Failed to save state file:", err.message);
  }
}

function requireDevCode(req, res, next) {
  const provided = String(req.headers["x-dev-code"] || req.query.code || "").trim().toUpperCase();
  if (!provided || !verifyDevCode(provided)) {
    return res.status(401).json({ error: "Unauthorized: invalid dev access code" });
  }
  next();
}

function classifyNewsCategory(title = "", summary = "") {
  const text = `${title} ${summary}`.toLowerCase();
  if (/artemis|moon|lunar|mars|rover|perseverance|bepicolombo|jupiter|europa|voyager/.test(text)) return "Lunar & Mars";
  if (/webb|jwst|roman|hubble|telescope|galaxy|black hole|exoplanet|nebula|science|study/.test(text)) return "Telescopes & Science";
  if (/astronaut|crew|iss|tiangong|spacewalk|station|dragon|starliner|soyuz/.test(text)) return "Human Spaceflight";
  if (/starship|falcon|rocket|booster|launch|vulcan|ariane|new glenn|electron|engine/.test(text)) return "Rockets & Vehicles";
  return "Space Tech & Policy";
}

function mapOrbitCode(orbitName = "") {
  const o = String(orbitName).toLowerCase();
  if (o.includes("sun-synchronous") || o.includes("sso") || o.includes("polar")) return "SSO";
  if (o.includes("lunar") || o.includes("moon")) return "Lunar";
  if (o.includes("geo") || o.includes("gto") || o.includes("escape") || o.includes("heliocentric")) return "GTO";
  return "LEO";
}

function mapLaunchStatus(statusObj) {
  const abbrev = (statusObj && (statusObj.abbrev || statusObj.name)) || "";
  const s = abbrev.toLowerCase();
  if (s.includes("success")) return "Success";
  if (s.includes("go")) return "Go For Launch";
  return "NET / TBD";
}

async function fetchLiveNews() {
  try {
    const res = await fetch(NEWS_API_URL, {
      headers: { "User-Agent": "OrbitalAtlas/1.0" },
      signal: AbortSignal.timeout(12000),
    });
    if (!res.ok) throw new Error(`SNAPI HTTP ${res.status}`);
    const data = await res.json();
    const results = Array.isArray(data.results) ? data.results : [];
    if (!results.length) return false;

    const mapped = results.map((a, idx) => {
      const pubDate = a.published_at ? new Date(a.published_at) : new Date();
      const summary = String(a.summary || "").trim();
      const words = summary.split(/\s+/).filter(Boolean).length;
      const category = classifyNewsCategory(a.title, summary);
      return {
        id: `snapi-${a.id}`,
        title: String(a.title || "Space News Dispatch").trim(),
        category,
        date: pubDate.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }),
        readTime: `${Math.max(2, Math.round(words / 45) + 1)} min read`,
        source: String(a.news_site || "Spaceflight News").trim(),
        lead: idx === 0,
        summary: summary || "Click below to read the full live dispatch.",
        takeaways: [
          `Published ${pubDate.toLocaleString("en-US", { timeZone: "UTC", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })} UTC via ${a.news_site || "Spaceflight News API"}.`,
          "Auto-refreshed every minute from the live Orbital Atlas feed."
        ],
        relatedTag: a.news_site || "Live News",
        url: a.url || "",
        imageUrl: a.image_url || "",
        live: true,
      };
    });

    const changed = JSON.stringify(mapped.map((x) => x.id)) !== JSON.stringify(liveFeeds.news.map((x) => x.id));
    liveFeeds.news = mapped;
    liveFeeds.lastNewsUpdate = new Date().toISOString();
    liveFeeds.lastCheck = liveFeeds.lastNewsUpdate;
    return changed;
  } catch (err) {
    console.warn("Live news fetch skipped:", err.message);
    return false;
  }
}

async function fetchLiveLaunches() {
  try {
    const res = await fetch(LAUNCH_API_URL, {
      headers: { "User-Agent": "OrbitalAtlas/1.0" },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error(`LL2 HTTP ${res.status}`);
    const data = await res.json();
    const results = Array.isArray(data.results) ? data.results : [];
    if (!results.length) return false;

    const mapped = results.map((l) => {
      const orbitName = (l.mission && l.mission.orbit && l.mission.orbit.name) || "Low Earth Orbit";
      const padName = (l.pad && l.pad.name) || "Launch Complex TBD";
      const locName = (l.pad && l.pad.location && l.pad.location.name) || "";
      const provider = (l.launch_service_provider && l.launch_service_provider.name) || "Agency TBD";
      const rocket = (l.rocket && l.rocket.configuration && (l.rocket.configuration.full_name || l.rocket.configuration.name)) || "Vehicle TBD";
      const status = mapLaunchStatus(l.status);
      const missionDesc = (l.mission && l.mission.description) || "Live mission manifest provided by Launch Library 2.";
      const missionName = (l.mission && l.mission.name) || l.name || "Orbital Mission";
      return {
        id: `ll2-${l.id}`,
        name: String(l.name || missionName).trim(),
        provider: String(provider).trim(),
        rocket: String(rocket).trim(),
        site: locName ? `${padName}, ${locName}` : padName,
        netIso: l.net || new Date().toISOString(),
        exact: Boolean(l.status && l.status.abbrev === "Go"),
        orbit: mapOrbitCode(orbitName),
        orbitLabel: orbitName,
        status,
        payload: missionName,
        recovery: (l.status && l.status.description) || "See live webcast details",
        summary: missionDesc,
        source: "Launch Library 2 (Live)",
        live: true,
      };
    });

    const sig = (arr) => arr.map((x) => `${x.id}:${x.netIso}:${x.status}`).join("|");
    const changed = sig(mapped) !== sig(liveFeeds.launches);
    liveFeeds.launches = mapped;
    liveFeeds.lastLaunchUpdate = new Date().toISOString();
    liveFeeds.lastCheck = liveFeeds.lastLaunchUpdate;
    return changed;
  } catch (err) {
    console.warn("Live launch fetch skipped:", err.message);
    return false;
  }
}

function broadcastFeeds() {
  io.emit("feeds:updated", {
    news: liveFeeds.news,
    launches: liveFeeds.launches,
    lastNewsUpdate: liveFeeds.lastNewsUpdate,
    lastLaunchUpdate: liveFeeds.lastLaunchUpdate,
    lastCheck: liveFeeds.lastCheck,
  });
}

async function runNewsTick() {
  await fetchLiveNews();
  liveFeeds.lastCheck = new Date().toISOString();
  broadcastFeeds();
}

async function runLaunchTick() {
  await fetchLiveLaunches();
  liveFeeds.lastCheck = new Date().toISOString();
  broadcastFeeds();
}

// Health check for Railway
app.get("/health", (req, res) => {
  res.json({
    ok: true,
    connectedDevices: io.engine.clientsCount,
    counts: {
      announcements: state.announcements.length,
      customLaunches: state.customLaunches.length,
      customNews: state.customNews.length,
      customProbes: state.customProbes.length,
      liveNews: liveFeeds.news.length,
      liveLaunches: liveFeeds.launches.length,
      openIssues: state.issues.filter((i) => i.status !== "resolved").length,
    },
    lastNewsUpdate: liveFeeds.lastNewsUpdate,
    lastLaunchUpdate: liveFeeds.lastLaunchUpdate,
    uptimeSeconds: Math.floor(process.uptime()),
  });
});

// Full shared state (public read — excludes private issue reports)
app.get("/api/state", (req, res) => {
  const { issues, ...publicState } = state;
  res.json({
    ...publicState,
    liveFeeds,
  });
});

// Live feeds endpoint
app.get("/api/feeds", (req, res) => {
  res.json(liveFeeds);
});

// Verify dev access code against server env var
app.post("/api/auth/verify", (req, res) => {
  const provided = String((req.body && req.body.code) || "").trim().toUpperCase();
  if (provided && verifyDevCode(provided)) {
    return res.json({ ok: true });
  }
  res.status(401).json({ ok: false, error: "Invalid access code" });
});

// --- Announcements ---
app.post("/api/announcements", requireDevCode, (req, res) => {
  const item = req.body;
  if (!item || !item.id || !item.title || !item.message) {
    return res.status(400).json({ error: "Announcement requires id, title, and message." });
  }
  const idx = state.announcements.findIndex((a) => a.id === item.id);
  if (idx >= 0) {
    state.announcements[idx] = { ...state.announcements[idx], ...item };
  } else {
    state.announcements.unshift(item);
  }
  persistState();
  io.emit("announcements:updated", state.announcements);
  res.status(idx >= 0 ? 200 : 201).json({ ok: true, announcement: item, announcements: state.announcements });
});

app.post("/api/announcements/rebroadcast/:id", requireDevCode, (req, res) => {
  const id = req.params.id;
  const item = state.announcements.find((a) => a.id === id);
  if (!item) {
    return res.status(404).json({ error: "Announcement not found." });
  }
  item.active = true;
  persistState();
  io.emit("announcements:updated", state.announcements);
  io.emit("announcement:rebroadcast", id);
  res.json({ ok: true, id });
});

app.delete("/api/announcements/:id", requireDevCode, (req, res) => {
  const id = req.params.id;
  state.announcements = state.announcements.filter((a) => a.id !== id);
  persistState();
  io.emit("announcements:updated", state.announcements);
  res.json({ ok: true, announcements: state.announcements });
});

app.post("/api/announcements/clear", requireDevCode, (req, res) => {
  state.announcements = [];
  persistState();
  io.emit("announcements:updated", state.announcements);
  io.emit("announcement:clear-dismissed");
  res.json({ ok: true, announcements: state.announcements });
});

// --- Custom Content (Launches, News, Probes) ---
app.post("/api/custom/:bucket", requireDevCode, (req, res) => {
  const { bucket } = req.params;
  if (!VALID_BUCKETS.includes(bucket)) {
    return res.status(400).json({ error: "Invalid bucket name." });
  }
  const item = req.body;
  if (!item || !item.id) {
    return res.status(400).json({ error: "Item requires an id." });
  }
  const list = state[bucket];
  const idx = list.findIndex((x) => x.id === item.id);
  if (idx >= 0) {
    list[idx] = item;
  } else if (bucket === "customNews") {
    list.unshift(item);
  } else {
    list.push(item);
  }
  persistState();
  io.emit("custom:updated", { bucket, items: list });
  res.status(idx >= 0 ? 200 : 201).json({ ok: true, item, items: list });
});

app.delete("/api/custom/:bucket/:id", requireDevCode, (req, res) => {
  const { bucket, id } = req.params;
  if (!VALID_BUCKETS.includes(bucket)) {
    return res.status(400).json({ error: "Invalid bucket name." });
  }
  state[bucket] = state[bucket].filter((x) => x.id !== id);
  persistState();
  io.emit("custom:updated", { bucket, items: state[bucket] });
  res.json({ ok: true, items: state[bucket] });
});

app.post("/api/custom/clear", requireDevCode, (req, res) => {
  VALID_BUCKETS.forEach((b) => {
    state[b] = [];
  });
  persistState();
  io.emit("custom:clear-all");
  res.json({ ok: true });
});

// --- User Issue Reports (public submit, dev-only read/manage) ---
app.post("/api/issues", (req, res) => {
  const { category = "Bug", title, details, contact = "", tab = "", viewport = "" } = req.body || {};
  const cleanTitle = String(title || "").trim().slice(0, 120);
  const cleanDetails = String(details || "").trim().slice(0, 2000);
  if (!cleanTitle || !cleanDetails) {
    return res.status(400).json({ error: "Both title and details are required." });
  }
  const issue = {
    id: `iss-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    category: String(category).trim().slice(0, 40) || "Bug",
    title: cleanTitle,
    details: cleanDetails,
    contact: String(contact || "").trim().slice(0, 100),
    tab: String(tab || "").trim().slice(0, 30),
    viewport: String(viewport || "").trim().slice(0, 30),
    status: "open",
    createdAt: new Date().toISOString(),
  };
  state.issues.unshift(issue);
  if (state.issues.length > 200) state.issues.pop();
  persistState();
  io.emit("issues:ping", { openCount: state.issues.filter((i) => i.status !== "resolved").length });
  res.status(201).json({ ok: true, id: issue.id });
});

app.get("/api/issues", requireDevCode, (req, res) => {
  res.json({ ok: true, issues: state.issues });
});

app.patch("/api/issues/:id", requireDevCode, (req, res) => {
  const issue = state.issues.find((i) => i.id === req.params.id);
  if (!issue) return res.status(404).json({ error: "Issue not found." });
  const nextStatus = req.body && req.body.status === "resolved" ? "resolved" : "open";
  issue.status = nextStatus;
  persistState();
  io.emit("issues:ping", { openCount: state.issues.filter((i) => i.status !== "resolved").length });
  res.json({ ok: true, issue, issues: state.issues });
});

app.delete("/api/issues/:id", requireDevCode, (req, res) => {
  state.issues = state.issues.filter((i) => i.id !== req.params.id);
  persistState();
  io.emit("issues:ping", { openCount: state.issues.filter((i) => i.status !== "resolved").length });
  res.json({ ok: true, issues: state.issues });
});

app.post("/api/issues/clear", requireDevCode, (req, res) => {
  state.issues = [];
  persistState();
  io.emit("issues:ping", { openCount: 0 });
  res.json({ ok: true, issues: [] });
});

// Serve Orbital Atlas frontend from the same folder
app.use(express.static(__dirname, { index: "index.html" }));
app.get("*", (req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

// Push current state & live feeds immediately when any device connects
io.on("connection", (socket) => {
  console.log(`Device connected: ${socket.id} (${io.engine.clientsCount} online)`);
  const { issues, ...publicState } = state;
  socket.emit("sync:init", {
    ...publicState,
    liveFeeds,
  });
  io.emit("clients:count", io.engine.clientsCount);

  socket.on("disconnect", () => {
    console.log(`Device disconnected: ${socket.id} (${io.engine.clientsCount} online)`);
    io.emit("clients:count", io.engine.clientsCount);
  });
});

server.listen(PORT, "0.0.0.0", async () => {
  console.log(`Orbital Atlas real-time server running on port ${PORT}`);
  // Initial fetch on boot, then automatic background polling
  await Promise.all([fetchLiveNews(), fetchLiveLaunches()]);
  broadcastFeeds();
  setInterval(runNewsTick, NEWS_POLL_MS);
  setInterval(runLaunchTick, LAUNCH_POLL_MS);
});
