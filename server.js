const express = require("express");
const http = require("http");
const path = require("path");
const fs = require("fs");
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
// Matches the existing Devs Only unlock code in index.html; override via Railway Variables if desired
const DEV_CODE = (process.env.DEV_CODE || "OAC").trim().toUpperCase();
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, "data", "state.json");
const VALID_BUCKETS = ["customLaunches", "customNews", "customProbes"];

function createDefaultState() {
  return {
    announcements: [],
    customLaunches: [],
    customNews: [],
    customProbes: [],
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
    };
  } catch (err) {
    console.warn("Could not read state file, starting fresh:", err.message);
    return createDefaultState();
  }
}

let state = loadState();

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
  if (!provided || provided !== DEV_CODE) {
    return res.status(401).json({ error: "Unauthorized: invalid dev access code" });
  }
  next();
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
    },
    uptimeSeconds: Math.floor(process.uptime()),
  });
});

// Full shared state (public read so all devices sync immediately)
app.get("/api/state", (req, res) => {
  res.json(state);
});

// Verify dev access code against server env var
app.post("/api/auth/verify", (req, res) => {
  const provided = String((req.body && req.body.code) || "").trim().toUpperCase();
  if (provided === DEV_CODE) {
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
  io.emit("custom:updated", {
    bucket,
    items: list,
  });
  res.status(idx >= 0 ? 200 : 201).json({ ok: true, item, items: list });
});

app.delete("/api/custom/:bucket/:id", requireDevCode, (req, res) => {
  const { bucket, id } = req.params;
  if (!VALID_BUCKETS.includes(bucket)) {
    return res.status(400).json({ error: "Invalid bucket name." });
  }
  state[bucket] = state[bucket].filter((x) => x.id !== id);
  persistState();
  io.emit("custom:updated", {
    bucket,
    items: state[bucket],
  });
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

// Serve Orbital Atlas frontend from the same folder
app.use(express.static(__dirname, { index: "index.html" }));

app.get("*", (req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

// Push current state immediately whenever any device connects
io.on("connection", (socket) => {
  console.log(`Device connected: ${socket.id} (${io.engine.clientsCount} online)`);
  socket.emit("sync:init", state);
  io.emit("clients:count", io.engine.clientsCount);

  socket.on("disconnect", () => {
    console.log(`Device disconnected: ${socket.id} (${io.engine.clientsCount} online)`);
    io.emit("clients:count", io.engine.clientsCount);
  });
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Orbital Atlas real-time server running on port ${PORT}`);
});
