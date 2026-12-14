const http = require("http");
const path = require("path");
const express = require("express");
const { WebSocketServer } = require("ws");
const puppeteer = require("puppeteer-core");

const app = express();
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: "/ws" });

const PORT = process.env.PORT || 3000;
const ACCESS_KEY = process.env.PROXY_KEY || "";
const XOR_BYTE = 0x5a;
const VIEWPORT = { width: 1280, height: 720 };

function scramble(buffer) {
  const out = Buffer.allocUnsafe(buffer.length);
  for (let i = 0; i < buffer.length; i++) out[i] = buffer[i] ^ XOR_BYTE;
  return out;
}

app.use(express.static(path.join(__dirname, "public")));

wss.on("connection", async (ws, req) => {
  const reqUrl = new URL(req.url, "http://" + req.headers.host);
  if (ACCESS_KEY && reqUrl.searchParams.get("k") !== ACCESS_KEY) {
    ws.send(JSON.stringify({ type: "error", message: "מפתח גישה שגוי" }));
    ws.close();
    return;
  }

  let browser = null;
  let page = null;
  let cdp = null;

  try {
    ws.send(JSON.stringify({ type: "status", text: "טוען מערכת..." }));
    browser = await puppeteer.launch({
      executablePath: process.env.PUPPETEER_EXECUTABLE_PATH || "/usr/bin/chromium",
      headless: "new",
      args: [
        "--no-sandbox",
        "--disable-setuid-sandbox",
        "--disable-dev-shm-usage",
        "--disable-gpu",
        "--no-first-run",
        "--no-zygote",
        "--disable-extensions",
        "--disable-background-networking",
        "--window-size=" + VIEWPORT.width + "," + VIEWPORT.height
      ]
    });

    page = await browser.newPage();
    await page.setViewport(VIEWPORT);
    await page.setUserAgent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36");

    await page.evaluateOnNewDocument(() => {
      window.open = (u) => { if (u) location.href = u; return window; };
    });

    browser.on("targetcreated", async (target) => {
      if (target.type() === "page") {
        const newPage = await target.page().catch(() => null);
        if (newPage && newPage !== page) {
          const url = newPage.url();
          await newPage.close().catch(() => {});
          if (url && url !== "about:blank") page.goto(url, { waitUntil: "domcontentloaded" }).catch(() => {});
        }
      }
    });

    page.on("framenavigated", (frame) => {
      if (frame === page.mainFrame() && ws.readyState === ws.OPEN) {
        ws.send(JSON.stringify({ type: "url", url: frame.url() }));
      }
    });

    cdp = await page.createCDPSession();
    cdp.on("Page.screencastFrame", async ({ data, sessionId }) => {
      if (ws.readyState === ws.OPEN) {
        ws.send(scramble(Buffer.from(data, "base64")), { binary: true });
      }
      await cdp.send("Page.screencastFrameAck", { sessionId }).catch(() => {});
    });

    await cdp.send("Page.startScreencast", {
      format: "jpeg",
      quality: 55,
      maxWidth: VIEWPORT.width,
      maxHeight: VIEWPORT.height,
      everyNthFrame: 1
    });

    await page.goto("https://www.google.com", { waitUntil: "domcontentloaded", timeout: 25000 }).catch(() => {});
    ws.send(JSON.stringify({ type: "status", text: "מחובר" }));
  } catch (err) {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ type: "error", message: err.message }));
    if (browser) await browser.close().catch(() => {});
    ws.close();
    return;
  }

  ws.on("message", async (rawMsg) => {
    if (!page) return;
    try {
      const msg = JSON.parse(rawMsg.toString());
      if (msg.type === "goto") {
        let target = (msg.url || "").trim();
        if (!target) return;
        if (!/^https?:\/\//i.test(target)) {
          target = target.includes(".") && !target.includes(" ")
            ? "https://" + target
            : "https://www.google.com/search?q=" + encodeURIComponent(target);
        }
        page.goto(target, { waitUntil: "domcontentloaded", timeout: 25000 }).catch(() => {});
      } else if (msg.type === "click") {
        await page.mouse.click(msg.x, msg.y);
      } else if (msg.type === "wheel") {
        await page.mouse.wheel({ deltaX: msg.dx || 0, deltaY: msg.dy || 0 });
      } else if (msg.type === "type" && msg.text) {
        await page.keyboard.type(msg.text);
      } else if (msg.type === "key" && msg.key) {
        await page.keyboard.press(msg.key);
      } else if (msg.type === "back") {
        await page.goBack({ waitUntil: "domcontentloaded" }).catch(() => {});
      } else if (msg.type === "forward") {
        await page.goForward({ waitUntil: "domcontentloaded" }).catch(() => {});
      } else if (msg.type === "reload") {
        await page.reload({ waitUntil: "domcontentloaded" }).catch(() => {});
      }
    } catch {}
  });

  ws.on("close", async () => {
    if (cdp) await cdp.send("Page.stopScreencast").catch(() => {});
    if (browser) await browser.close().catch(() => {});
  });
});

server.listen(PORT, () => console.log("Listening on", PORT));
