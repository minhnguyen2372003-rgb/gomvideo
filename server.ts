// GomVideo — giao diện web chạy trên máy cho yt-dlp.
// Chạy: bin\deno.exe run --allow-all server.ts   (start.bat làm việc này cho bạn)

const IS_WIN = Deno.build.os === "windows";
const SEP = IS_WIN ? "\\" : "/";
let ROOT = decodeURIComponent(new URL(".", import.meta.url).pathname);
if (IS_WIN) ROOT = ROOT.replace(/^\//, "").replaceAll("/", "\\");
ROOT = ROOT.replace(/[\\/]+$/, "");
const p = (...xs: string[]) => xs.join(SEP);

const BIN = p(ROOT, "bin");
const DATA = p(ROOT, "data");
const YTDLP = p(BIN, IS_WIN ? "yt-dlp.exe" : "yt-dlp");
const FFMPEG_LOCAL = p(BIN, IS_WIN ? "ffmpeg.exe" : "ffmpeg");
const SETTINGS_FILE = p(DATA, "settings.json");
const JOBS_FILE = p(DATA, "jobs.json");
const COOKIES_FILE = p(DATA, "cookies.txt");
const ARCHIVE_FILE = p(DATA, "archive.txt");
const PORT = Number(Deno.env.get("GOMVIDEO_PORT") ?? 8686);
const NO_OPEN = Deno.args.includes("--no-open");

Deno.mkdirSync(DATA, { recursive: true });

function exists(path: string) {
  try { Deno.statSync(path); return true; } catch { return false; }
}
function readJson(path: string, fallback: any) {
  // Bỏ BOM: Notepad/PowerShell hay thêm vào khi người dùng tự sửa file.
  try { return JSON.parse(Deno.readTextFileSync(path).replace(/^\uFEFF/, "")); } catch { return fallback; }
}

// ---------- Cài đặt ----------
const HOME = Deno.env.get("USERPROFILE") || Deno.env.get("HOME") || ROOT;
const DEFAULT_SETTINGS = {
  downloadDir: p(HOME, "Downloads", "GomVideo"),
  concurrency: 3,
  subfolderByPlatform: true,
  useArchive: true,
  noPlaylist: true,
  cookiesMode: "none", // none | browser | file
  cookiesBrowser: "firefox",
  // Bật tự động khi phát hiện lỗi "Resolving timed out": cho yt-dlp đi qua proxy cục bộ dùng DNS của hệ điều hành.
  dnsFix: false,
  rateLimitMB: 0, // MB/s cho toàn bộ hàng chờ, 0 = không giới hạn
};
type Settings = typeof DEFAULT_SETTINGS;
const settings: Settings = { ...DEFAULT_SETTINGS, ...readJson(SETTINGS_FILE, {}) };
const saveSettings = () => Deno.writeTextFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2));

// ---------- Hàng chờ ----------
type Job = {
  id: string; url: string; quality: string; status: string;
  progress: number; downloaded: number; total: number; speed: number; eta: number;
  title: string; platform: string; uploader: string; stage: string;
  items: number; files: string[]; error: string; hint: string; log: string[];
  createdAt: number; startedAt: number; finishedAt: number;
  locked?: boolean; // tiêu đề/tác giả đã lấy từ bộ đọc riêng, không để yt-dlp ghi đè
  media?: Media | null; // thông số thật của file đã tải (đọc bằng ffprobe)
  force?: boolean; // người dùng bấm Tải lại một mục đã xong: bỏ qua lịch sử, ghi đè file
};
type Media = { w: number; h: number; fps: number; vcodec: string; vbr: number; acodec: string; abr: number; size: number; duration: number };

// Đọc thông số thật của file đã tải để người dùng tự kiểm tra chất lượng.
const FFPROBE = exists(p(BIN, IS_WIN ? "ffprobe.exe" : "ffprobe")) ? p(BIN, IS_WIN ? "ffprobe.exe" : "ffprobe") : "ffprobe";
async function probeMedia(file: string): Promise<Media | null> {
  try {
    const out = await new Deno.Command(FFPROBE, {
      args: ["-v", "error", "-print_format", "json", "-show_streams", "-show_format", file],
      stdout: "piped", stderr: "null",
    }).output();
    if (!out.success) return null;
    const j = JSON.parse(new TextDecoder().decode(out.stdout));
    const v = j.streams?.find((s: any) => s.codec_type === "video" && !s.disposition?.attached_pic);
    const a = j.streams?.find((s: any) => s.codec_type === "audio");
    const [n, d] = String(v?.avg_frame_rate || v?.r_frame_rate || "0/1").split("/").map(Number);
    const size = Number(j.format?.size) || 0, duration = Number(j.format?.duration) || 0;
    let vbr = Number(v?.bit_rate) || 0;
    const abr = Number(a?.bit_rate) || 0;
    // MKV/WebM hay không ghi bitrate từng luồng: ước tính từ dung lượng và thời lượng.
    if (v && !vbr && duration) vbr = Math.max(0, (size * 8) / duration - abr);
    return {
      w: v?.width ?? 0, h: v?.height ?? 0, fps: d ? Math.round((n / d) * 100) / 100 : 0,
      vcodec: v?.codec_name ?? "", vbr, acodec: a?.codec_name ?? "", abr, size, duration,
    };
  } catch { return null; }
}
const ACTIVE = new Set(["starting", "downloading", "processing"]);
const children = new Map<string, Deno.ChildProcess>();

function newJob(url: string, quality: string): Job {
  return {
    id: crypto.randomUUID().slice(0, 8), url, quality, status: "queued",
    progress: 0, downloaded: 0, total: 0, speed: 0, eta: 0,
    title: "", platform: "", uploader: "", stage: "",
    items: 0, files: [], error: "", hint: "", log: [],
    createdAt: Date.now(), startedAt: 0, finishedAt: 0,
  };
}
function resetJob(j: Job) {
  Object.assign(j, {
    status: "queued", progress: 0, downloaded: 0, total: 0, speed: 0, eta: 0,
    stage: "", items: 0, files: [], error: "", hint: "", log: [], startedAt: 0, finishedAt: 0, locked: false, media: null,
  });
}

// Mục đang tải dở khi tắt app sẽ được tải tiếp (yt-dlp nối tiếp file .part).
const jobs: Job[] = (readJson(JOBS_FILE, []) as Job[]).map((j) => {
  if (ACTIVE.has(j.status)) resetJob(j);
  return j;
});

let saveTimer: number | undefined;
function saveJobs() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try { Deno.writeTextFileSync(JOBS_FILE, JSON.stringify(jobs)); } catch { /* bỏ qua */ }
  }, 800);
}

// ---------- Proxy cục bộ sửa lỗi DNS ----------
// Thư viện curl_cffi trong yt-dlp tự hỏi mọi máy chủ DNS mà Windows liệt kê, kể cả địa chỉ IPv6 cũ đã chết
// (fec0::1…), nên bị treo "Resolving timed out". Đi qua proxy này thì curl không phải tự phân giải tên miền:
// Deno.connect dùng DNS của hệ điều hành. Đường hầm CONNECT giữ nguyên TLS đầu cuối.
let proxyPort = 0;
const enc = new TextEncoder();
async function writeAll(conn: Deno.Conn, data: Uint8Array) {
  for (let off = 0; off < data.length;) off += await conn.write(data.subarray(off));
}
function headerEnd(buf: Uint8Array, len: number) {
  for (let i = 3; i < len; i++) if (buf[i - 3] === 13 && buf[i - 2] === 10 && buf[i - 1] === 13 && buf[i] === 10) return i + 1;
  return -1;
}
async function handleProxyConn(client: Deno.Conn) {
  let upstream: Deno.Conn | undefined;
  try {
    const buf = new Uint8Array(32768);
    let len = 0, end = -1;
    while (end < 0) {
      const n = await client.read(buf.subarray(len));
      if (n === null || len + n >= buf.length) throw new Error("bad request");
      len += n;
      end = headerEnd(buf, len);
    }
    const head = new TextDecoder().decode(buf.subarray(0, end)).replace(/\r\n\r\n$/, "");
    const rest = buf.slice(end, len);
    const lines = head.split("\r\n");
    const [method, target, version] = lines[0].split(" ");
    if (method === "CONNECT") {
      const m = target.match(/^\[?([^\]]+?)\]?:(\d+)$/);
      if (!m) throw new Error("bad target");
      upstream = await Deno.connect({ hostname: m[1], port: Number(m[2]) });
      await writeAll(client, enc.encode("HTTP/1.1 200 Connection Established\r\n\r\n"));
    } else {
      const u = new URL(target);
      upstream = await Deno.connect({ hostname: u.hostname, port: Number(u.port || 80) });
      const out = [`${method} ${u.pathname}${u.search} ${version}`,
        ...lines.slice(1).filter((l) => !/^(proxy-)?connection:/i.test(l)), "Connection: close"];
      await writeAll(upstream, enc.encode(out.join("\r\n") + "\r\n\r\n"));
    }
    if (rest.length) await writeAll(upstream, rest);
    await Promise.all([
      client.readable.pipeTo(upstream.writable).catch(() => {}),
      upstream.readable.pipeTo(client.writable).catch(() => {}),
    ]);
  } catch {
    if (!upstream) await writeAll(client, enc.encode("HTTP/1.1 502 Bad Gateway\r\n\r\n")).catch(() => {});
  } finally {
    try { client.close(); } catch { /* đã đóng */ }
    try { upstream?.close(); } catch { /* đã đóng */ }
  }
}
try {
  const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  proxyPort = (listener.addr as Deno.NetAddr).port;
  (async () => { for await (const c of listener) handleProxyConn(c); })();
} catch { proxyPort = 0; }

// ---------- Chuẩn hoá link ----------
// yt-dlp chưa nhận các dạng link mới này, nên đổi về dạng nó hiểu.
function normalizeUrl(raw: string): string {
  let u: URL;
  try { u = new URL(raw); } catch { return raw; }
  const host = u.hostname.replace(/^www\./, "");
  // Xiaohongshu bản quốc tế: rednote.com → xiaohongshu.com (giữ nguyên xsec_token).
  if (host === "rednote.com") { u.hostname = "www.xiaohongshu.com"; return u.toString(); }
  // Douyin mở video dạng cửa sổ: /jingxuan?modal_id=123, /user/...?modal_id=123 → /video/123
  if (host.endsWith("douyin.com")) {
    const id = u.searchParams.get("modal_id") ?? u.searchParams.get("vid");
    if (id && /^\d+$/.test(id)) return `https://www.douyin.com/video/${id}`;
  }
  return raw;
}

// ---------- Douyin ----------
// Bộ tải Douyin của yt-dlp đang hỏng (cần chữ ký a_bogus, xem yt-dlp issue #9667). Trang chia sẻ cho điện thoại
// iesdouyin.com không cần chữ ký: lấy thông tin ở đó, rồi đưa link MP4 không logo cho yt-dlp tải.
const MOBILE_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";
const isDouyin = (url: string) => /(^|\.)(douyin|iesdouyin)\.com$/i.test((() => { try { return new URL(url).hostname; } catch { return ""; } })());
type Resolved = { url: string; name: string; title: string; uploader: string; platform: string };

async function douyinId(url: string): Promise<string> {
  const direct = url.match(/\/(?:video|note|share\/video|share\/note)\/(\d{8,})/);
  if (direct) return direct[1];
  // Link rút gọn v.douyin.com/xxxx: xem nó chuyển hướng tới đâu.
  const r = await fetch(url, { redirect: "manual", headers: { "user-agent": MOBILE_UA }, signal: AbortSignal.timeout(15000) });
  await r.body?.cancel();
  const loc = r.headers.get("location") ?? "";
  const m = loc.match(/\/(?:video|note)\/(\d{8,})/) ?? loc.match(/[?&](?:modal_id|vid)=(\d{8,})/);
  if (!m) throw new Error("Không tìm thấy mã video trong link Douyin");
  return m[1];
}

async function resolveDouyin(url: string): Promise<Resolved> {
  const id = await douyinId(url);
  const r = await fetch(`https://www.iesdouyin.com/share/video/${id}/`, { headers: { "user-agent": MOBILE_UA }, signal: AbortSignal.timeout(20000) });
  const html = await r.text();
  const m = html.match(/window\._ROUTER_DATA\s*=\s*(\{.*?\})<\/script>/s);
  if (!m) throw new Error("Douyin đổi cấu trúc trang chia sẻ");
  const data = JSON.parse(m[1]);
  const page: any = Object.values(data.loaderData ?? {}).find((v: any) => v?.videoInfoRes);
  const item = page?.videoInfoRes?.item_list?.[0];
  if (!item) throw new Error("Video Douyin không tồn tại hoặc đã bị xoá");
  if (item.images?.length) throw new Error("Bài Douyin này là album ảnh, không phải video");
  const uri = item.video?.play_addr?.uri;
  if (!uri) throw new Error("Không lấy được link video Douyin");
  // ratio=default là bản gốc người đăng tải lên (vd 8,3 Mbps + AAC 128k). ratio=1080p cùng độ phân giải
  // nhưng bị nén lại còn ~1,4 Mbps + HE-AAC 53k, nên tuyệt đối không dùng.
  const ratio = "default";
  const title = String(item.desc || "").replace(/#\S+/g, "").replace(/\s+/g, " ").trim() || `Douyin ${id}`;
  const uploader = String(item.author?.nickname || "Douyin");
  const safe = (s: string, n: number) => s.replace(/[\\/:*?"<>|\x00-\x1f]/g, "_").slice(0, n).trim();
  return {
    url: `https://aweme.snssdk.com/aweme/v1/play/?video_id=${encodeURIComponent(uri)}&ratio=${ratio}&line=0`,
    name: `${safe(uploader, 40)} - ${safe(title, 100)} [${id}]`,
    title, uploader, platform: "Douyin",
  };
}

// ---------- Cookie Firefox ----------
// Khi Firefox đang mở, cookie mới nằm trong cookies.sqlite-wal mà yt-dlp không đọc. Tự đọc cả db + wal
// từ một bản sao tạm rồi xuất file cookies.txt cục bộ cho yt-dlp.
// Mỗi lượt tải một file riêng (tải song song không giẫm nhau), xoá ngay khi lượt tải kết thúc.
async function exportFirefoxCookies(out: string): Promise<boolean> {
  const base = IS_WIN ? p(Deno.env.get("APPDATA") ?? "", "Mozilla", "Firefox", "Profiles")
    : Deno.build.os === "darwin" ? p(HOME, "Library", "Application Support", "Firefox", "Profiles") : p(HOME, ".mozilla", "firefox");
  let best = "", bestTime = 0;
  try {
    for (const e of Deno.readDirSync(base)) {
      if (!e.isDirectory) continue;
      const db = p(base, e.name, "cookies.sqlite");
      const t = [db, db + "-wal"].map((f) => { try { return Deno.statSync(f).mtime?.getTime() ?? 0; } catch { return 0; } });
      if (Math.max(...t) > bestTime) { bestTime = Math.max(...t); best = db; }
    }
  } catch { return false; }
  if (!best) return false;
  const tmp = out.replace(/\.txt$/, ".sqlite");
  try {
    Deno.copyFileSync(best, tmp);
    try { Deno.copyFileSync(best + "-wal", tmp + "-wal"); } catch { /* không có wal */ }
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(tmp);
    const rows = db.prepare("SELECT host, path, isSecure, expiry, name, value FROM moz_cookies").all() as any[];
    db.close();
    const lines = ["# Netscape HTTP Cookie File"];
    for (const r of rows) {
      let exp = Number(r.expiry) || 0;
      if (exp > 1e11) exp = Math.floor(exp / 1000); // bản Firefox mới lưu mili-giây
      lines.push([r.host, r.host.startsWith(".") ? "TRUE" : "FALSE", r.path || "/", r.isSecure ? "TRUE" : "FALSE", exp, r.name, r.value].join("\t"));
    }
    Deno.writeTextFileSync(out, lines.join("\n") + "\n");
    return true;
  } catch (e) {
    console.log("  Không đọc được cookie Firefox:", (e as Error).message);
    return false;
  } finally {
    for (const ext of ["", "-wal", "-shm"]) { try { Deno.removeSync(tmp + ext); } catch { /* */ } }
  }
}

// ---------- Gọi yt-dlp ----------
// Yêu cầu bắt buộc: luôn lấy bản chất lượng cao nhất nền tảng cung cấp, và KHÔNG BAO GIỜ nén lại.
// Xếp hạng: độ phân giải → fps → HDR → bitrate (nhiều dữ liệu nhất). Không ưu tiên codec nào để khỏi bị lấy bản thấp hơn.
// Ghép hình + tiếng và đổi sang MP4 chỉ là đóng gói lại (ffmpeg -c copy), không đụng tới chất lượng.
const QUALITY_ARGS: Record<string, string[]> = {
  best: ["-f", "bv*+ba/b", "-S", "res,fps,hdr:12,br", "--merge-output-format", "mp4", "--remux-video", "mp4"],
  // Âm thanh gốc: tách nguyên luồng tiếng (AAC/Opus…), --audio-format best = không chuyển đổi.
  audio: ["-f", "ba/b", "-S", "abr,br", "-x", "--audio-format", "best"],
};
// Xiaohongshu: định dạng "direct" là file gốc người đăng tải lên (vd 1080p60 H.265 14,8 Mbps + AAC 125k), nhưng
// không ghi độ phân giải nên bị xếp sau bản 720p30 4,4 Mbps đã nén lại. Luôn lấy "direct" trước.
const isXhs = (url: string) => /(^|\.)(xiaohongshu|xhslink|rednote)\.com/i.test(url);
function formatArgs(job: Job): string[] {
  const q = normQuality(job.quality);
  const base = [...QUALITY_ARGS[q]];
  if (isXhs(job.url)) base[1] = q === "audio" ? "direct/ba/b" : "direct/bv*+ba/b";
  return base;
}
// Mục cũ trong hàng chờ (1080/720/480/mp3) được đưa về bản gốc.
const normQuality = (q: string) => (q === "audio" || q === "mp3" ? "audio" : "best");

function buildArgs(job: Job, firefoxCookies = "", resolved?: Resolved): string[] {
  // Với link đã tự giải (Douyin), tên file lấy từ thông tin mình đọc được; % phải nhân đôi trong mẫu tên của yt-dlp.
  const name = resolved ? `${resolved.name.replaceAll("%", "%%")}.%(ext)s` : "%(uploader,channel,creator|Unknown)s - %(title).120B [%(id)s].%(ext)s";
  // Âm thanh để thư mục riêng: nếu trùng tên với video đã tải, yt-dlp sẽ coi file MP4 có sẵn là file tạm rồi xoá mất.
  const audio = normQuality(job.quality) === "audio" ? "Audio/" : "";
  const folder = (settings.subfolderByPlatform ? (resolved ? `${resolved.platform}/` : "%(extractor_key)s/") : "") + audio;
  const a = [
    // yt-dlp.exe bỏ qua biến môi trường PYTHONIOENCODING, nên phải ép UTF-8 ở đây để tiêu đề tiếng Việt/Trung không lỗi font.
    "--ignore-config", "--encoding", "utf-8", "--newline", "--progress", "--no-colors", "--no-simulate",
    "--progress-template",
    "download:[P]%(progress.downloaded_bytes)s|%(progress.total_bytes)s|%(progress.total_bytes_estimate)s|%(progress.speed)s|%(progress.eta)s",
    "--progress-template", "postprocess:[PP]%(progress.postprocessor)s",
    "--print", "before_dl:[T]%(title)s\t%(extractor_key)s\t%(uploader,channel,creator|)s",
    "--print", "after_move:[F]%(filepath)s",
    "--no-mtime", "--retries", "5", "--fragment-retries", "5", "--concurrent-fragments", "4",
    "--js-runtimes", `deno:${Deno.execPath()}`,
    "-P", settings.downloadDir,
    "-o", folder + name,
    ...formatArgs(job),
    settings.noPlaylist ? "--no-playlist" : "--yes-playlist",
  ];
  if (IS_WIN) a.push("--windows-filenames");
  // Link MP4 trực tiếp có mã "play" giống nhau, dùng lịch sử sẽ bỏ qua nhầm video khác, nên tắt cho trường hợp này.
  // Lịch sử âm thanh tách riêng, để đã tải video rồi vẫn tải được âm thanh của nó (và ngược lại).
  if (settings.useArchive && !resolved) a.push("--download-archive", audio ? ARCHIVE_FILE.replace(/\.txt$/, "-audio.txt") : ARCHIVE_FILE);
  // Người dùng bấm "Tải lại": tải thật dù đã có trong lịch sử, và ghi đè file cũ cùng tên.
  if (job.force) a.push("--force-overwrites", "--no-download-archive");
  if (resolved) a.push("--user-agent", MOBILE_UA);
  // Giới hạn tổng băng thông, chia đều cho số video sẽ tải cùng lúc (không chia thừa khi hàng chờ chỉ có 1 video).
  if (settings.rateLimitMB > 0) {
    const pending = jobs.filter((j) => j.status === "queued" || ACTIVE.has(j.status)).length;
    const share = Math.max(1, Math.min(settings.concurrency, pending));
    a.push("--limit-rate", `${Math.max(0.1, settings.rateLimitMB / share).toFixed(2)}M`);
  }
  if (exists(FFMPEG_LOCAL)) a.push("--ffmpeg-location", BIN);
  if (firefoxCookies) a.push("--cookies", firefoxCookies);
  else if (settings.cookiesMode === "browser") a.push("--cookies-from-browser", settings.cookiesBrowser);
  if (settings.cookiesMode === "file" && exists(COOKIES_FILE)) a.push("--cookies", COOKIES_FILE);
  if (settings.dnsFix && proxyPort) a.push("--proxy", `http://127.0.0.1:${proxyPort}`);
  a.push("--", resolved ? resolved.url : job.url);
  return a;
}

function hintFor(msg: string): string {
  const m = msg.toLowerCase();
  if (m.includes("dpapi") || m.includes("decrypt") || m.includes("could not copy") || m.includes("cookie database"))
    return "Không đọc được cookie từ trình duyệt. Chrome/Edge bản mới khoá cookie: hãy đóng hẳn trình duyệt rồi thử lại, chuyển sang Firefox, hoặc nạp file cookies.txt trong Cài đặt.";
  if (m.includes("sign in to confirm") || m.includes("not a bot"))
    return "YouTube đòi xác minh. Bật đăng nhập bằng cookie trong Cài đặt rồi thử lại.";
  if (m.includes("unsupported url")) return "Trang này chưa được yt-dlp hỗ trợ.";
  if (m.includes("fresh cookies"))
    return "Trang này cần cookie mới của trình duyệt (không cần đăng nhập): mở trang đó một lần trên trình duyệt, rồi bật \"Lấy cookie từ trình duyệt\" trong Cài đặt.";
  if (m.includes("ip address is blocked") || m.includes("not available in your country") || m.includes("not available in your region"))
    return "Video bị giới hạn khu vực, không xem được từ Việt Nam.";
  if (m.includes("[xiaohongshu]") && m.includes("no video formats"))
    return "Link Xiaohongshu đã hết hạn hoặc thiếu mã xsec_token. Bấm Chia sẻ → Sao chép link trong app Xiaohongshu rồi dán lại. Nếu vẫn lỗi, bật cookie trong Cài đặt.";
  if (m.includes("resolving timed out")) return "Lỗi phân giải tên miền. App đã bật chế độ mạng tương thích, bấm Thử lại.";
  if (m.includes("ffmpeg")) return "Thiếu ffmpeg. Tắt app rồi chạy lại start.bat để tự cài.";
  if (m.includes("javascript") || m.includes("js runtime") || m.includes("challenge"))
    return "yt-dlp chưa giải được mã của YouTube. Bấm Cập nhật yt-dlp trong Cài đặt rồi thử lại.";
  if (m.includes("video is unavailable") || m.includes("has been removed") || m.includes("no longer available"))
    return "Video đã bị xoá, để riêng tư hoặc bị chặn ở Việt Nam.";
  if (m.includes("404")) return "Link không tồn tại. Kiểm tra lại link đã sao chép.";
  if (m.includes("geo") && m.includes("restrict")) return "Video bị chặn theo khu vực.";
  if (m.includes("403")) return "Trang chặn lượt tải (403). Cập nhật yt-dlp, hoặc bật cookie rồi thử lại.";
  if (m.includes("login") || m.includes("log in") || m.includes("private") || m.includes("cookies") || m.includes("authenticat"))
    return "Video cần đăng nhập. Bật dùng cookie trong Cài đặt.";
  if (m.includes("timed out") || m.includes("getaddrinfo") || m.includes("connection"))
    return "Lỗi mạng. Kiểm tra kết nối rồi bấm Thử lại.";
  return "";
}

const num = (s: string | undefined) => {
  const n = Number(s);
  return Number.isFinite(n) ? n : 0;
};

function onLine(job: Job, line: string) {
  if (line.startsWith("[P]")) {
    const [d, t, e, s, eta] = line.slice(3).split("|");
    const dl = num(d), total = num(t) || num(e);
    Object.assign(job, { status: "downloading", downloaded: dl, total, speed: num(s), eta: num(eta) });
    if (total) job.progress = Math.min(100, (dl / total) * 100);
    return;
  }
  if (line.startsWith("[PP]")) {
    job.status = "processing";
    job.stage = line.slice(4).trim();
    return;
  }
  if (line.startsWith("[T]")) {
    const [title, platform, uploader] = line.slice(3).split("\t");
    if (!job.locked) Object.assign(job, { title, platform, uploader: uploader ?? "" });
    job.progress = 0;
    job.items++;
    return;
  }
  if (line.startsWith("[F]")) {
    job.files.push(line.slice(3).trim());
    return;
  }
  job.log.push(line);
  if (job.log.length > 30) job.log.shift();
  if (line.startsWith("ERROR:")) {
    job.error = line.replace(/^ERROR:\s*/, "");
    job.hint = hintFor(job.error) || job.hint;
  }
}

async function readLines(stream: ReadableStream<Uint8Array>, cb: (l: string) => void) {
  const reader = stream.pipeThrough(new TextDecoderStream()).getReader();
  let buf = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += value;
    const parts = buf.split(/\r?\n|\r/);
    buf = parts.pop() ?? "";
    for (const l of parts) if (l.trim()) cb(l);
  }
  if (buf.trim()) cb(buf);
}

async function runJob(job: Job) {
  job.status = "starting";
  job.startedAt = Date.now();
  saveJobs();
  const usedProxy = settings.dnsFix && proxyPort > 0;
  let ffCookieFile = "";
  try {
    Deno.mkdirSync(settings.downloadDir, { recursive: true });
    let resolved: Resolved | undefined;
    if (isDouyin(job.url)) {
      try {
        resolved = await resolveDouyin(job.url);
        Object.assign(job, { title: resolved.title, uploader: resolved.uploader, platform: resolved.platform, locked: true });
      } catch (e) {
        const msg = (e as Error).message;
        // Video đã xoá hoặc là album ảnh thì yt-dlp cũng không cứu được; lỗi khác thì thử yt-dlp như bình thường.
        if (/không tồn tại|album/.test(msg)) { job.status = "error"; job.error = msg; return; }
        job.log.push(`Douyin: ${msg}, thử bằng yt-dlp`);
      }
    }
    if (job.status === "canceled") return;
    if (settings.cookiesMode === "browser" && settings.cookiesBrowser === "firefox") {
      const out = p(DATA, `ff-${job.id}.txt`);
      if (await exportFirefoxCookies(out)) ffCookieFile = out;
    }
    const child = new Deno.Command(YTDLP, {
      args: buildArgs(job, ffCookieFile, resolved),
      stdout: "piped",
      stderr: "piped",
      env: { PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1" },
    }).spawn();
    children.set(job.id, child);
    await Promise.all([readLines(child.stdout, (l) => onLine(job, l)), readLines(child.stderr, (l) => onLine(job, l))]);
    const { code } = await child.status;
    children.delete(job.id);
    if (job.status === "canceled") return;
    if (code === 0) {
      job.progress = 100;
      if (job.files.length) job.media = await probeMedia(job.files.at(-1)!);
      job.status = job.files.length ? "done" : "skipped";
      if (!job.files.length) job.hint = "Video này đã tải trước đây nên được bỏ qua. Muốn tải lại thì tắt \"Bỏ qua video đã tải\" trong Cài đặt.";
    } else if (/resolving timed out|could not resolve host/i.test(job.error) && !usedProxy && proxyPort) {
      // Lỗi DNS của curl_cffi: bật proxy cục bộ cho mọi lượt tải sau, rồi tự tải lại mục này.
      if (!settings.dnsFix) {
        settings.dnsFix = true;
        saveSettings();
        console.log("  Phát hiện lỗi DNS, đã bật chế độ mạng tương thích.");
      }
      resetJob(job);
    } else {
      job.status = "error";
      if (!job.error) job.error = job.log.at(-1) ?? `yt-dlp dừng với mã ${code}`;
    }
  } catch (e) {
    job.status = "error";
    job.error = exists(YTDLP) ? String((e as Error).message ?? e) : "Không tìm thấy yt-dlp.";
    job.hint = exists(YTDLP) ? "" : "Tắt app rồi chạy lại start.bat để tự cài yt-dlp.";
  } finally {
    if (ffCookieFile) { try { Deno.removeSync(ffCookieFile); } catch { /* */ } }
    job.finishedAt = Date.now();
    job.speed = 0;
    saveJobs();
    pump();
  }
}

function pump() {
  let running = jobs.filter((j) => ACTIVE.has(j.status)).length;
  for (const j of jobs) {
    if (running >= settings.concurrency) break;
    if (j.status === "queued") { running++; runJob(j); }
  }
}

async function killJob(job: Job) {
  const child = children.get(job.id);
  job.status = "canceled";
  job.speed = 0;
  if (!child) return;
  try {
    if (IS_WIN) await new Deno.Command("taskkill", { args: ["/PID", String(child.pid), "/T", "/F"], stdout: "null", stderr: "null" }).output();
    else child.kill("SIGTERM");
  } catch { /* đã dừng */ }
}

// ---------- Tiện ích hệ thống ----------
let ytVersion = "";
async function refreshVersion() {
  try {
    const out = await new Deno.Command(YTDLP, { args: ["--version"], stdout: "piped", stderr: "null" }).output();
    ytVersion = new TextDecoder().decode(out.stdout).trim();
  } catch { ytVersion = ""; }
}
let hasFfmpeg = exists(FFMPEG_LOCAL);
if (!hasFfmpeg) {
  try {
    const out = await new Deno.Command(IS_WIN ? "where" : "which", { args: ["ffmpeg"], stdout: "null", stderr: "null" }).output();
    hasFfmpeg = out.success;
  } catch { /* không có */ }
}

function openInExplorer(target: string, select = false) {
  const path = IS_WIN ? target.replaceAll("/", "\\") : target;
  const cmd = IS_WIN ? "explorer.exe" : Deno.build.os === "darwin" ? "open" : "xdg-open";
  const args = IS_WIN && select ? [`/select,${path}`] : [path];
  new Deno.Command(cmd, { args, stdout: "null", stderr: "null" }).spawn();
}

async function pickFolder(): Promise<string> {
  if (!IS_WIN) return "";
  const script = `
Add-Type -AssemblyName System.Windows.Forms
$owner = New-Object System.Windows.Forms.Form -Property @{ TopMost = $true; ShowInTaskbar = $false }
$d = New-Object System.Windows.Forms.FolderBrowserDialog
$d.Description = 'Chọn thư mục lưu video'
if (Test-Path $env:GV_DIR) { $d.SelectedPath = $env:GV_DIR }
[Console]::OutputEncoding = [Text.Encoding]::UTF8
if ($d.ShowDialog($owner) -eq 'OK') { Write-Output $d.SelectedPath }`;
  const out = await new Deno.Command("powershell", {
    args: ["-NoProfile", "-STA", "-Command", script],
    env: { GV_DIR: settings.downloadDir },
    stdout: "piped", stderr: "null",
  }).output();
  return new TextDecoder().decode(out.stdout).trim();
}

function publicJob(j: Job) {
  return { ...j, log: j.status === "error" ? j.log.slice(-6) : [] };
}

// ---------- HTTP ----------
const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8" } });

async function api(req: Request, url: URL): Promise<Response> {
  const path = url.pathname;
  const body = req.method === "POST" ? await req.json().catch(() => ({})) : {};

  if (path === "/api/state") {
    return json({
      jobs: jobs.map(publicJob),
      settings,
      info: { ytdlp: ytVersion, ffmpeg: hasFfmpeg, cookiesFile: exists(COOKIES_FILE), os: Deno.build.os },
    });
  }

  if (path === "/api/jobs" && req.method === "POST") {
    const quality = normQuality(String(body.quality ?? ""));
    const urls: string[] = Array.isArray(body.urls) ? body.urls : [];
    let added = 0, dup = 0;
    for (const raw of urls.slice(0, 500)) {
      const u = normalizeUrl(String(raw).trim());
      if (!/^https?:\/\/\S+$/i.test(u)) continue;
      if (jobs.some((j) => j.url === u && (j.status === "queued" || ACTIVE.has(j.status)))) { dup++; continue; }
      jobs.push(newJob(u, quality));
      added++;
    }
    saveJobs();
    pump();
    return json({ added, dup });
  }

  const m = path.match(/^\/api\/jobs\/([\w-]+)\/(cancel|retry|remove)$/);
  if (m && req.method === "POST") {
    const job = jobs.find((j) => j.id === m[1]);
    if (!job) return json({ error: "Không tìm thấy" }, 404);
    if (m[2] === "cancel") await killJob(job);
    if (m[2] === "retry") {
      const force = job.status === "done" || job.status === "skipped";
      if (ACTIVE.has(job.status)) await killJob(job);
      resetJob(job);
      job.force = force;
    }
    if (m[2] === "remove") {
      if (ACTIVE.has(job.status)) await killJob(job);
      jobs.splice(jobs.indexOf(job), 1);
    }
    saveJobs();
    pump();
    return json({ ok: true });
  }

  if (path === "/api/clear" && req.method === "POST") {
    const drop = new Set(["done", "skipped", "canceled", ...(body.errors ? ["error"] : [])]);
    for (let i = jobs.length - 1; i >= 0; i--) if (drop.has(jobs[i].status)) jobs.splice(i, 1);
    saveJobs();
    return json({ ok: true });
  }

  if (path === "/api/settings" && req.method === "POST") {
    if (typeof body.downloadDir === "string" && body.downloadDir.trim()) settings.downloadDir = body.downloadDir.trim();
    if (Number.isInteger(body.concurrency)) settings.concurrency = Math.min(8, Math.max(1, body.concurrency));
    if (typeof body.rateLimitMB === "number" && body.rateLimitMB >= 0) settings.rateLimitMB = Math.min(1000, body.rateLimitMB);
    for (const k of ["subfolderByPlatform", "useArchive", "noPlaylist", "dnsFix"] as const)
      if (typeof body[k] === "boolean") settings[k] = body[k];
    if (["none", "browser", "file"].includes(body.cookiesMode)) settings.cookiesMode = body.cookiesMode;
    if (/^[a-z]+$/.test(body.cookiesBrowser ?? "")) settings.cookiesBrowser = body.cookiesBrowser;
    saveSettings();
    pump();
    return json({ ok: true, settings });
  }

  if (path === "/api/cookies") {
    if (req.method === "POST") {
      const text = String(body.text ?? "");
      if (!text.includes("\t") || text.length > 5_000_000) return json({ error: "File cookies.txt không hợp lệ (cần định dạng Netscape)." }, 400);
      Deno.writeTextFileSync(COOKIES_FILE, text);
      settings.cookiesMode = "file";
      saveSettings();
      return json({ ok: true });
    }
    if (req.method === "DELETE") {
      try { Deno.removeSync(COOKIES_FILE); } catch { /* chưa có */ }
      if (settings.cookiesMode === "file") settings.cookiesMode = "none";
      saveSettings();
      return json({ ok: true });
    }
  }

  if (path === "/api/open" && req.method === "POST") {
    const job = jobs.find((j) => j.id === body.id);
    const file = job?.files.at(-1);
    if (file && exists(file)) openInExplorer(file, true);
    else { Deno.mkdirSync(settings.downloadDir, { recursive: true }); openInExplorer(settings.downloadDir); }
    return json({ ok: true });
  }

  if (path === "/api/pick-folder" && req.method === "POST") return json({ path: await pickFolder() });

  if (path === "/api/update" && req.method === "POST") {
    const out = await new Deno.Command(YTDLP, { args: ["-U"], stdout: "piped", stderr: "piped" }).output();
    const dec = new TextDecoder();
    await refreshVersion();
    const text = (dec.decode(out.stdout) + dec.decode(out.stderr)).trim().split(/\r?\n/).at(-1) ?? "";
    return json({ ok: out.success, message: text, version: ytVersion });
  }

  return json({ error: "Not found" }, 404);
}

function handler(req: Request): Response | Promise<Response> {
  const url = new URL(req.url);
  // Chỉ nhận truy cập từ chính máy này (chống DNS rebinding).
  if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(req.headers.get("host") ?? "")) return new Response("Forbidden", { status: 403 });
  if (url.pathname === "/" || url.pathname === "/index.html") {
    return new Response(Deno.readTextFileSync(p(ROOT, "static", "index.html")), {
      headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
    });
  }
  if (url.pathname.startsWith("/api/")) {
    // Header riêng buộc trình duyệt kiểm tra CORS, nên trang web lạ không gọi lén được API này.
    if (req.headers.get("x-gomvideo") !== "1") return new Response("Forbidden", { status: 403 });
    return api(req, url).catch((e) => json({ error: String(e?.message ?? e) }, 500));
  }
  return new Response("Not found", { status: 404 });
}

const APP_URL = `http://127.0.0.1:${PORT}/`;
function openBrowser() {
  if (NO_OPEN) return;
  const [cmd, args] = IS_WIN ? ["cmd", ["/c", "start", "", APP_URL]] : [Deno.build.os === "darwin" ? "open" : "xdg-open", [APP_URL]];
  new Deno.Command(cmd as string, { args: args as string[], stdout: "null", stderr: "null" }).spawn();
}

await refreshVersion();
try {
  Deno.serve({ hostname: "127.0.0.1", port: PORT, onListen: () => {
    console.log(`\n  GomVideo đang chạy tại ${APP_URL}`);
    console.log(`  yt-dlp ${ytVersion || "(chưa cài)"} · ffmpeg ${hasFfmpeg ? "có" : "THIẾU"}`);
    console.log("  Đóng cửa sổ này để tắt app.\n");
    openBrowser();
    pump();
  } }, handler);
} catch (e) {
  if (e instanceof Deno.errors.AddrInUse) {
    console.log("GomVideo đã chạy sẵn, mở lại trình duyệt...");
    openBrowser();
    Deno.exit(0);
  }
  throw e;
}
