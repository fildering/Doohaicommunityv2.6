import puppeteer from "puppeteer";
import crypto from "crypto";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * REQUIRED ENV:
 * - GROUP_URLS
 * - COOKIES_JSON
 * - GOOGLE_SHEET_ID
 * - GOOGLE_CREDENTIALS   (service account JSON string)
 *
 * OPTIONAL:
 * - GOOGLE_SHEET_NAME (default "ชีต1")
 * - MAX_POSTS_PER_GROUP (default 10)
 * - SCROLL_ROUNDS (default 8)
 */

function parseGroupUrls(raw) {
  if (!raw) return [];
  const s = String(raw).trim();

  // JSON array
  if (s.startsWith("[") && s.endsWith("]")) {
    try {
      const arr = JSON.parse(s);
      return Array.isArray(arr) ? arr.filter(Boolean) : [];
    } catch {}
  }

  // newline separated
  if (s.includes("\n")) {
    return s
      .split("\n")
      .map((x) => x.trim())
      .filter(Boolean);
  }

  // comma separated
  if (s.includes(",")) {
    return s
      .split(",")
      .map((x) => x.trim())
      .filter(Boolean);
  }

  return [s];
}

function normalizeToMobile(url) {
  try {
    const u = new URL(url);
    if (u.hostname === "www.facebook.com" || u.hostname === "facebook.com") u.hostname = "m.facebook.com";
    if (u.hostname.endsWith("facebook.com") && u.hostname !== "m.facebook.com") u.hostname = "m.facebook.com";
    return u.toString();
  } catch {
    return String(url)
      .replace("www.facebook.com", "m.facebook.com")
      .replace("facebook.com", "m.facebook.com");
  }
}

function toWww(url) {
  if (!url) return "";
  try {
    const u = new URL(url);
    if (u.hostname === "m.facebook.com") u.hostname = "www.facebook.com";
    return u.toString();
  } catch {
    return url;
  }
}

async function applyCookies(page) {
  const raw = process.env.COOKIES_JSON;
  if (!raw) {
    console.log("⚠️ COOKIES_JSON not set");
    return false;
  }

  try {
    const cookies = JSON.parse(raw);
    if (!Array.isArray(cookies) || cookies.length === 0) {
      console.log("⚠️ COOKIES_JSON empty / not array");
      return false;
    }

    await page.goto("https://m.facebook.com/", { waitUntil: "domcontentloaded", timeout: 90000 });
    await page.setCookie(...cookies);
    await page.reload({ waitUntil: "domcontentloaded", timeout: 90000 });

    console.log(`🍪 Cookies applied (${cookies.length})`);
    return true;
  } catch (e) {
    console.log("❌ Cookie parse/apply error:", e?.message || e);
    return false;
  }
}

async function isLoginOrCheckpoint(page) {
  const url = page.url();
  if (url.includes("/login") || url.includes("checkpoint") || url.includes("recover")) return true;

  const text = await page.evaluate(() => (document.body?.innerText || "").toLowerCase()).catch(() => "");
  return text.includes("เข้าสู่ระบบ") || text.includes("login") || text.includes("checkpoint");
}

async function waitForAnyPost(page, timeoutMs = 30000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const found = await page
      .evaluate(() => {
        const feed = document.querySelector('[role="feed"]');
        const articles = document.querySelectorAll('div[role="article"], article');
        const msgs = document.querySelectorAll('div[data-ad-preview="message"]');
        return (feed && feed.children.length > 0) || articles.length > 0 || msgs.length > 0;
      })
      .catch(() => false);

    if (found) return true;
    await sleep(1000);
  }
  return false;
}

async function autoScroll(page, rounds = 8) {
  for (let i = 0; i < rounds; i++) {
    console.log(`⬇️ Scrolling ${i + 1}/${rounds}`);
    await page.evaluate(() => window.scrollBy(0, 1600));
    await sleep(1200);
  }
}

/**
 * Extract structured posts from m.facebook group feed.
 * Return: [{ author, content, timeText, postUrl, likes, comments }]
 */
async function extractStructuredPosts(page, limit = 10) {
  return page.evaluate((LIMIT) => {
    const clean = (t) =>
      (t || "")
        .replace(/\u00a0/g, " ")
        .replace(/\n{3,}/g, "\n\n")
        .trim();

    const isUiNoise = (t) => {
      const s = (t || "").toLowerCase();
      return (
        s.includes("private group") ||
        s.includes("members") ||
        s.includes("invite") ||
        s.includes("videos") ||
        s.includes("announcements") ||
        s.includes("events") ||
        s.includes("write something") ||
        s.includes("create new account") ||
        s.includes("cookie") ||
        s.includes("privacy") ||
        s.includes("settings") ||
        s.includes("กลุ่มส่วนตัว") ||
        s.includes("สมาชิก") ||
        s.includes("เชิญ") ||
        s.includes("วิดีโอ") ||
        s.includes("ประกาศ") ||
        s.includes("กิจกรรม") ||
        s.includes("เขียนอะไร") ||
        s.includes("คุกกี้") ||
        s.includes("ความเป็นส่วนตัว") ||
        s.includes("ตั้งค่า")
      );
    };

    const feed =
      document.querySelector('[role="feed"]') ||
      document.querySelector('div[data-pagelet*="Feed"]') ||
      document.querySelector('div[data-sigil*="m-feed"]');

    const articles = feed
      ? Array.from(feed.querySelectorAll('div[role="article"], article'))
      : Array.from(document.querySelectorAll('div[role="article"], article'));

    const results = [];
    const seen = new Set();

    for (const art of articles) {
      // ---- AUTHOR (best effort)
      let author = "";
      const authorEl =
        art.querySelector("h3 a, h4 a, strong a") ||
        art.querySelector('a[href*="/profile.php"], a[href^="/people/"]');
      if (authorEl?.textContent) author = clean(authorEl.textContent);

      // ---- TIME + POST URL (best effort)
      let timeText = "";
      let postUrl = "";

      const timeAnchor =
        art.querySelector('a[href*="/story.php"], a[href*="/permalink/"], a[href*="/posts/"], a[href*="fbid="]') ||
        art.querySelector("abbr") ||
        art.querySelector("time");

      if (timeAnchor) {
        timeText = clean(timeAnchor.textContent || "");
        const href = timeAnchor.getAttribute?.("href") || "";
        if (href) postUrl = href;
      }

      // normalize postUrl to absolute
      if (postUrl && postUrl.startsWith("/")) postUrl = "https://m.facebook.com" + postUrl;

      // ---- CONTENT: prefer data-ad-preview="message"
      let content = "";
      const msg = art.querySelector('div[data-ad-preview="message"]');
      if (msg) {
        content = clean(msg.innerText || msg.textContent || "");
      } else {
        // fallback: choose longest meaningful block inside article
        const blocks = Array.from(art.querySelectorAll("div"))
          .map((d) => clean(d.innerText || ""))
          .filter((t) => t && t.length >= 30 && !isUiNoise(t));

        blocks.sort((a, b) => b.length - a.length);
        content = blocks[0] || "";
      }

      if (!content || content.length < 10) continue;
      if (isUiNoise(content)) continue;

      // ---- LIKES / COMMENTS (best effort)
      const fullText = clean(art.innerText || "");

      let likes = "";
      let comments = "";

      // likes (TH/EN)
      let m =
        fullText.match(/(\d[\d,\.]*)\s*(ถูกใจ|likes)\b/i) ||
        fullText.match(/\b(ถูกใจ)\s*(\d[\d,\.]*)/i);
      if (m) likes = (m[1] && /\d/.test(m[1]) ? m[1] : m[2]) || "";

      // comments (TH/EN)
      m =
        fullText.match(/(\d[\d,\.]*)\s*(ความคิดเห็น|comments)\b/i) ||
        fullText.match(/\b(ความคิดเห็น)\s*(\d[\d,\.]*)/i);
      if (m) comments = (m[1] && /\d/.test(m[1]) ? m[1] : m[2]) || "";

      // ---- dedupe key: prefer postUrl, else author+time+content head
      const key = (postUrl || "") + "|" + author + "|" + timeText + "|" + content.slice(0, 120);
      if (seen.has(key)) continue;
      seen.add(key);

      results.push({ author, content, timeText, postUrl, likes, comments });
      if (results.length >= LIMIT) break;
    }

    return results;
  }, limit);
}

/** ---------- Google auth (JWT) without extra libs ---------- */
function base64url(input) {
  return Buffer.from(input)
    .toString("base64")
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}

async function getGoogleAccessTokenFromServiceAccount(sa, scopes) {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: "RS256", typ: "JWT" };
  const claimSet = {
    iss: sa.client_email,
    scope: scopes.join(" "),
    aud: "https://oauth2.googleapis.com/token",
    iat: now,
    exp: now + 3600,
  };

  const unsigned = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(claimSet))}`;

  const signer = crypto.createSign("RSA-SHA256");
  signer.update(unsigned);
  signer.end();
  const signature = signer.sign(sa.private_key);
  const jwt = `${unsigned}.${base64url(signature)}`;

  const body = new URLSearchParams();
  body.set("grant_type", "urn:ietf:params:oauth:grant-type:jwt-bearer");
  body.set("assertion", jwt);

  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });

  if (!res.ok) {
    const t = await res.text().catch(() => "");
    throw new Error(`Google token error: ${res.status} ${t}`);
  }

  const json = await res.json();
  return json.access_token;
}

async function appendToSheet({ spreadsheetId, sheetName, accessToken, rows }) {
  // A:J (10 columns) ตามชีตของท่านฟิวส์
  const range = `${sheetName}!A:J`;
  const url =
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}` +
    `/values/${encodeURIComponent(range)}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`;

  const res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ values: rows }),
  });

  if (!res.ok) {
    const t = await res.text().catch(() => "");
    throw new Error(`Sheets append error: ${res.status} ${t}`);
  }

  return res.json();
}

function hashShort(s) {
  return crypto.createHash("sha1").update(String(s || "")).digest("hex").slice(0, 12);
}

// Map to sheet columns (A-J):
// A groupUrl | B group name | C postUrl | D auther | E Content | F timeText | G likes | H comments | I scraped_at | J updated_at
function toSheetRow({ groupUrl, groupName, post, scrapedAtISO }) {
  const postUrl = post.postUrl ? toWww(post.postUrl) : "";
  const author = post.author || "";
  const content = post.content || "";
  const timeText = post.timeText || "";
  const likes = post.likes || "";
  const comments = post.comments || "";

  return [groupUrl, groupName, postUrl, author, content, timeText, likes, comments, scrapedAtISO, scrapedAtISO];
}

function mergeAndDedupePosts(postsA, postsB, maxPosts) {
  const map = new Map();

  for (const p of [...(postsA || []), ...(postsB || [])]) {
    const purl = p.postUrl ? toWww(p.postUrl) : "";
    const key = purl || hashShort(`${p.author}|${p.timeText}|${(p.content || "").slice(0, 300)}`);
    if (!map.has(key)) map.set(key, { ...p, postUrl: purl || p.postUrl || "" });
  }

  return Array.from(map.values()).slice(0, maxPosts);
}

async function scrapeGroup(page, rawUrl, maxPosts, scrollRounds) {
  const groupUrlM = normalizeToMobile(rawUrl);
  console.log("🔎 Scraping:", groupUrlM);

  await page.goto(groupUrlM, { waitUntil: "domcontentloaded", timeout: 90000 });
  await sleep(2000);

  if (await isLoginOrCheckpoint(page)) {
    console.log("⛔ Login/Checkpoint detected:", page.url());
    return { ok: false, reason: "login_or_checkpoint", groupUrl: rawUrl, groupName: "", posts: [] };
  }

  // ✅ รอ feed/โพสต์โผล่ก่อน (กันบางรอบเป็น shell)
  let okFeed = await waitForAnyPost(page, 25000);
  if (!okFeed) {
    console.log("⚠️ Feed not ready, reloading once...");
    await page.reload({ waitUntil: "domcontentloaded", timeout: 90000 });
    await sleep(2500);
    okFeed = await waitForAnyPost(page, 25000);
  }

  const title = await page.title().catch(() => "");
  const groupName = title ? title.replace(" | Facebook", "").trim() : "";

  const head = await page.evaluate(() => (document.body?.innerText || "").slice(0, 1400)).catch(() => "");
  if (/เข้าร่วม|ขอเข้าร่วม|request to join|join group|คุณต้องเข้าร่วมกลุ่ม/i.test(head)) {
    console.log("⛔ Looks like not a member / join required.");
    return { ok: false, reason: "not_member_or_join_required", groupUrl: rawUrl, groupName, posts: [] };
  }

  // ✅ รอบแรก: ดึงทันที (กันเคส "เห็น 5 โพสต์แล้วมันหาย")
  const postsA = await extractStructuredPosts(page, maxPosts);

  // scroll เพิ่ม
  await autoScroll(page, scrollRounds);

  // ✅ รอบสอง: ดึงหลัง scroll
  const postsB = await extractStructuredPosts(page, maxPosts);

  // รวม + กันซ้ำ
  let posts = mergeAndDedupePosts(postsA, postsB, maxPosts);

  // ถ้ายัง 0 ให้ debug ชัด ๆ
  if (!posts.length) {
    const dbg = await page
      .evaluate(() => ({
        url: location.href,
        hasFeed: !!document.querySelector('[role="feed"]'),
        articles: document.querySelectorAll('div[role="article"], article').length,
        messages: document.querySelectorAll('div[data-ad-preview="message"]').length,
        bodyHead: (document.body?.innerText || "").slice(0, 400),
      }))
      .catch(() => ({}));
    console.log("🧪 DEBUG:", JSON.stringify(dbg, null, 2));
  }

  console.log("📦 Posts found:", posts.length);
  posts.slice(0, 3).forEach((p, i) => {
    const one = (p.content || "").replace(/\s+/g, " ").slice(0, 120);
    console.log(
      `🧾 Sample#${i + 1}: [${p.author || "-"}] (${p.timeText || "-"}) ${one}${(p.content || "").length > 120 ? "..." : ""}`
    );
  });

  return { ok: posts.length > 0, reason: posts.length ? "ok" : "no_posts_matched_selector", groupUrl: rawUrl, groupName, posts };
}

async function run() {
  const GROUP_URLS = parseGroupUrls(process.env.GROUP_URLS);
  if (!GROUP_URLS.length) {
    console.log("❌ GROUP_URLS empty");
    process.exit(1);
  }

  const spreadsheetId = process.env.GOOGLE_SHEET_ID;
  const sheetName = process.env.GOOGLE_SHEET_NAME || "ชีต1";
  const maxPosts = Number(process.env.MAX_POSTS_PER_GROUP || 10);
  const scrollRounds = Number(process.env.SCROLL_ROUNDS || 8);

  if (!spreadsheetId) {
    console.log("❌ GOOGLE_SHEET_ID not set");
    process.exit(1);
  }

  const credsRaw = process.env.GOOGLE_CREDENTIALS;
  if (!credsRaw) {
    console.log("❌ GOOGLE_CREDENTIALS not set");
    process.exit(1);
  }

  let sa;
  try {
    sa = JSON.parse(credsRaw);
  } catch {
    console.log("❌ GOOGLE_CREDENTIALS must be valid JSON string");
    process.exit(1);
  }

  console.log("🔐 Getting Google access token...");
  const accessToken = await getGoogleAccessTokenFromServiceAccount(sa, [
    "https://www.googleapis.com/auth/spreadsheets",
  ]);
  console.log("✅ Google token OK");

  const browser = await puppeteer.launch({
    headless: "new",
    args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage", "--disable-gpu"],
  });

  const page = await browser.newPage();
  await page.setUserAgent(
    "Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.0 Mobile/15E148 Safari/604.1"
  );
  await page.setViewport({ width: 390, height: 844 });

  await applyCookies(page);

  const scrapedAtISO = new Date().toISOString();
  const allRows = [];
  const globalDedupe = new Set();

  for (const url of GROUP_URLS) {
    try {
      const result = await scrapeGroup(page, url, maxPosts, scrollRounds);

      console.log("=================================");
      console.log("URL:", url);
      console.log("STATUS:", result.ok ? "✅ OK" : `❌ ${result.reason}`);
      console.log("Group:", result.groupName || "(unknown)");
      console.log("Posts:", result.posts.length);
      console.log("=================================");

      for (const post of result.posts) {
        const purl = post.postUrl ? toWww(post.postUrl) : "";
        const key = purl || hashShort(`${result.groupName}|${post.author}|${post.timeText}|${(post.content || "").slice(0, 300)}`);
        if (globalDedupe.has(key)) continue;
        globalDedupe.add(key);

        allRows.push(
          toSheetRow({
            groupUrl: url,
            groupName: result.groupName || "",
            post: { ...post, postUrl: purl || post.postUrl || "" },
            scrapedAtISO,
          })
        );
      }
    } catch (e) {
      console.log("💥 Error scraping:", url, "|", e?.message || e);
    }
  }

  await browser.close();

  if (!allRows.length) {
    console.log("⚠️ No rows to append (no posts found).");
    return;
  }

  console.log(`🧾 Appending ${allRows.length} rows to Google Sheet...`);
  const resp = await appendToSheet({
    spreadsheetId,
    sheetName,
    accessToken,
    rows: allRows,
  });

  console.log("✅ Appended to Sheet:", JSON.stringify(resp.updates || resp, null, 2));
}

run().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
