const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const { execFile } = require("node:child_process");
const { URL } = require("node:url");

const host = process.env.HOST || "127.0.0.1";
const port = Number(process.env.PORT || 8766);
const comfyUrl = (process.env.COMFYUI_URL || "").replace(/\/$/, "");
const root = __dirname;
const maxBody = 25 * 1024 * 1024;

const mime = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".webmanifest": "application/manifest+json",
};

function json(res, status, value) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(value));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxBody) {
        reject(new Error("Body exceeds 25 MB."));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

async function fetchComfy(url, options = {}) {
  if (!comfyUrl) throw new Error("COMFYUI_URL is not configured.");
  const response = await fetch(`${comfyUrl}${url}`, options);
  if (!response.ok) throw new Error(`ComfyUI returned HTTP ${response.status}.`);
  return response;
}

async function executeComfyPrompt(body) {
  if (!body || typeof body !== "object") throw new Error("A ComfyUI prompt JSON object is required.");
  if (!body.prompt || typeof body.prompt !== "object") throw new Error("Request must contain a prompt object.");
  const response = await fetchComfy("/prompt", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return response.json();
}

async function getComfyHistory(promptId) {
  const response = await fetchComfy(`/history/${encodeURIComponent(promptId)}`);
  return response.json();
}

async function getComfyOutput(filename, subfolder = "", folderType = "output") {
  const params = new URLSearchParams({ filename, subfolder, type: folderType });
  const response = await fetchComfy(`/view?${params}`);
  return { response, type: response.headers.get("content-type") || "application/octet-stream" };
}

function runCommand(command, args, timeout = 120000) {
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout, maxBuffer: 32 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) reject(new Error(stderr || error.message));
      else resolve({ stdout, stderr });
    });
  });
}

async function handleApi(req, res, url) {
  if (url.pathname === "/api/health" && req.method === "GET") {
    let comfy = "not-configured";
    if (comfyUrl) {
      try {
        const response = await fetchComfy("/system_stats");
        comfy = response.ok ? "reachable" : "unreachable";
      } catch {
        comfy = "unreachable";
      }
    }
    let ffmpeg = "missing";
    try {
      await runCommand("ffmpeg", ["-version"], 10000);
      ffmpeg = "available";
    } catch {}
    let piper = "missing";
    try {
      await runCommand("piper", ["--version"], 10000);
      piper = "available";
    } catch {}
    let rhubarb = "missing";
    try {
      await runCommand("rhubarb", ["--version"], 10000);
      rhubarb = "available";
    } catch {}
    return json(res, 200, { comfy, ffmpeg, piper, rhubarb, paidApiRequired: false });
  }

  if (url.pathname === "/api/comfy/prompt" && req.method === "POST") {
    try {
      const body = JSON.parse((await readBody(req)).toString("utf8"));
      return json(res, 200, await executeComfyPrompt(body));
    } catch (error) {
      return json(res, 400, { error: error.message });
    }
  }

  if (url.pathname.startsWith("/api/comfy/history/") && req.method === "GET") {
    try {
      const promptId = decodeURIComponent(url.pathname.slice("/api/comfy/history/".length));
      return json(res, 200, await getComfyHistory(promptId));
    } catch (error) {
      return json(res, 400, { error: error.message });
    }
  }

  if (url.pathname === "/api/comfy/output" && req.method === "GET") {
    try {
      const { response, type } = await getComfyOutput(
        url.searchParams.get("filename"),
        url.searchParams.get("subfolder") || "",
        url.searchParams.get("type") || "output"
      );
      const bytes = Buffer.from(await response.arrayBuffer());
      res.writeHead(200, { "Content-Type": type, "Cache-Control": "private, no-store" });
      res.end(bytes);
    } catch (error) {
      return json(res, 400, { error: error.message });
    }
  }

  if (url.pathname === "/api/lipsync/rhubarb" && req.method === "POST") {
    try {
      const body = JSON.parse((await readBody(req)).toString("utf8"));
      if (typeof body.audioBase64 !== "string") throw new Error("audioBase64 is required.");
      if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(body.audioBase64)) {
        throw new Error("audioBase64 is not valid.");
      }
      const tempDir = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "hikaya-"));
      const input = path.join(tempDir, "dialogue.wav");
      fs.writeFileSync(input, Buffer.from(body.audioBase64, "base64"));
      const result = await runCommand("rhubarb", ["-f", "json", "-r", "phonetic", input]);
      fs.rmSync(tempDir, { recursive: true, force: true });
      return json(res, 200, JSON.parse(result.stdout));
    } catch (error) {
      return json(res, 400, { error: error.message });
    }
  }

  return json(res, 404, { error: "Unknown API route." });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);

  if (url.pathname.startsWith("/api/")) {
    try {
      await handleApi(req, res, url);
    } catch (error) {
      json(res, 500, { error: error.message });
    }
    return;
  }

  const requested = url.pathname === "/" ? "/index.html" : url.pathname;
  const relative = path.normalize(decodeURIComponent(requested)).replace(/^(\.\.(\/|\\|$))+/, "");
  const filePath = path.join(root, relative);
  if (!filePath.startsWith(root)) return json(res, 403, { error: "Forbidden." });

  fs.readFile(filePath, (error, data) => {
    if (error) return json(res, 404, { error: "File not found." });
    res.writeHead(200, {
      "Content-Type": mime[path.extname(filePath)] || "application/octet-stream",
      "Cache-Control": "no-cache",
    });
    res.end(data);
  });
});

server.listen(port, host, () => {
  console.log(`Hikaya Studio: http://${host}:${port}`);
  console.log(`ComfyUI: ${comfyUrl || "not configured"}`);
});
