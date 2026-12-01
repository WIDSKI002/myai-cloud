interface Env {
  DB: D1Database;
  AI: { run(model: string, inputs: Record<string, unknown>): Promise<any> };
  ASSETS: Fetcher;
  APP_PASSWORD: string;
  SESSION_SECRET: string;
  TEXT_MODEL?: string;
  VISION_MODEL?: string;
  AUTO_MEMORY?: string;
}

type ChatMessage = { role: "system" | "user" | "assistant"; content: string };

const COOKIE_NAME = "myai_session";
const SESSION_DAYS = 14;
const MAX_IMAGE_BYTES = 1_500_000;
const MAX_IMAGES_PER_MESSAGE = 3;
const ALLOWED_IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);
const DEFAULT_TEXT_MODEL = "@cf/meta/llama-3.1-8b-instruct-fast";
const DEFAULT_VISION_MODEL = "@cf/meta/llama-3.2-11b-vision-instruct";

function json(data: unknown, status = 200, headers: HeadersInit = {}): Response {
  return Response.json(data, { status, headers });
}

function error(message: string, status = 400): Response {
  return json({ error: message }, status);
}

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, Math.min(i + 0x8000, bytes.length)));
  }
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function fromBase64Url(value: string): Uint8Array {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
  const binary = atob(padded);
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

async function sign(value: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(value));
  return base64Url(new Uint8Array(signature));
}

async function makeSession(secret: string): Promise<string> {
  const expires = Math.floor(Date.now() / 1000) + SESSION_DAYS * 86400;
  const payload = `${expires}.${crypto.randomUUID()}`;
  return `${payload}.${await sign(payload, secret)}`;
}

async function validSession(request: Request, env: Env): Promise<boolean> {
  try {
    if (!env.SESSION_SECRET) return false;
    const cookie = request.headers.get("Cookie") || "";
    const entry = cookie.split(";").map((part) => part.trim()).find((part) => part.startsWith(`${COOKIE_NAME}=`));
    if (!entry) return false;
    const token = decodeURIComponent(entry.slice(COOKIE_NAME.length + 1));
    const lastDot = token.lastIndexOf(".");
    if (lastDot < 0) return false;
    const payload = token.slice(0, lastDot);
    const signature = token.slice(lastDot + 1);
    const expires = Number(payload.split(".")[0]);
    if (!Number.isFinite(expires) || expires < Math.floor(Date.now() / 1000)) return false;
    const expected = await sign(payload, env.SESSION_SECRET);
    if (signature.length !== expected.length) return false;
    const a = fromBase64Url(signature);
    const b = fromBase64Url(expected);
    let diff = 0;
    for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
    return diff === 0;
  } catch {
    return false;
  }
}

function constantTimeTextEqual(left: string, right: string): boolean {
  const a = new TextEncoder().encode(left);
  const b = new TextEncoder().encode(right);
  let diff = a.length ^ b.length;
  const length = Math.max(a.length, b.length);
  for (let i = 0; i < length; i++) diff |= (a[i] || 0) ^ (b[i] || 0);
  return diff === 0;
}

function setCookie(token: string, maxAge: number): string {
  return `${COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${maxAge}`;
}

function isSameOrigin(request: Request): boolean {
  const origin = request.headers.get("Origin");
  if (!origin) return true;
  try { return new URL(origin).origin === new URL(request.url).origin; } catch { return false; }
}

function textModel(env: Env): string { return env.TEXT_MODEL || DEFAULT_TEXT_MODEL; }
function visionModel(env: Env): string { return env.VISION_MODEL || DEFAULT_VISION_MODEL; }

async function getResponseText(result: any): Promise<string> {
  if (typeof result === "string") return result.trim();
  if (typeof result?.response === "string") return result.response.trim();
  if (typeof result?.result === "string") return result.result.trim();
  return "Nie udało mi się odczytać odpowiedzi modelu.";
}

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

async function ensureConversation(env: Env): Promise<string> {
  const existing = await env.DB.prepare("SELECT id FROM conversations ORDER BY rowid ASC LIMIT 1").first<{ id: string }>();
  if (existing?.id) return existing.id;
  const id = crypto.randomUUID();
  await env.DB.prepare("INSERT INTO conversations (id, title) VALUES (?, ?)").bind(id, "Główna rozmowa").run();
  return id;
}

async function getRelevantMemories(env: Env, query: string): Promise<string[]> {
  const words = [...new Set((query.toLocaleLowerCase("pl").match(/[\p{L}\p{N}]{4,}/gu) || []).slice(0, 8))];
  if (words.length) {
    const where = words.map(() => "content LIKE ?").join(" OR ");
    const values = words.map((word) => `%${word}%`);
    const found = await env.DB.prepare(`SELECT content FROM memories WHERE ${where} ORDER BY created_at DESC, rowid DESC LIMIT 12`)
      .bind(...values).all<{ content: string }>();
    if (found.results?.length) return found.results.map((row) => row.content);
  }
  const recent = await env.DB.prepare("SELECT content FROM memories ORDER BY created_at DESC, rowid DESC LIMIT 12").all<{ content: string }>();
  return (recent.results || []).map((row) => row.content);
}

async function getConversationContext(env: Env, conversationId: string): Promise<{ summary: string; messages: ChatMessage[] }> {
  const summaryRow = await env.DB.prepare("SELECT summary FROM conversation_summaries WHERE conversation_id = ?")
    .bind(conversationId).first<{ summary: string }>();
  const rows = await env.DB.prepare(
    "SELECT role, content FROM messages WHERE conversation_id = ? ORDER BY rowid DESC LIMIT 18"
  ).bind(conversationId).all<{ role: "user" | "assistant"; content: string }>();
  const messages = (rows.results || []).reverse().map((row) => ({
    role: row.role,
    content: truncate(row.content, 6000)
  }));
  return { summary: summaryRow?.summary || "", messages };
}

async function toDataUrl(bytes: ArrayBuffer, mimeType: string): Promise<string> {
  const data = new Uint8Array(bytes);
  let binary = "";
  for (let i = 0; i < data.length; i += 0x8000) {
    binary += String.fromCharCode(...data.subarray(i, Math.min(i + 0x8000, data.length)));
  }
  return `data:${mimeType};base64,${btoa(binary)}`;
}

async function findLatestAttachments(
  env: Env,
  conversationId: string
): Promise<Array<{ image_data: ArrayBuffer; mime_type: string }>> {

  const latest = await env.DB.prepare(
    `SELECT m.id AS message_id
     FROM messages m
     JOIN attachments a ON a.message_id = m.id
     WHERE m.conversation_id = ?
     ORDER BY m.rowid DESC LIMIT 1`
  ).bind(conversationId)
    .first<{ message_id: string }>();

  if (!latest) return [];

  const rows = await env.DB.prepare(
    `SELECT image_data, mime_type
     FROM attachments
     WHERE message_id = ?
     ORDER BY rowid ASC LIMIT 3`
  ).bind(latest.message_id)
    .all<{ image_data: ArrayBuffer; mime_type: string }>();

  return rows.results || [];
}
function asksAboutPreviousImage(message: string): boolean {
  return /(zdję|fotograf|obraz|obrazek|screen|zrzut|na nim|na niej|na tym|ten obraz|ta fotografia|co przedstawia|co widać)/i.test(message);
}

async function makeAssistantAnswer(
  env: Env,
  conversationId: string,
  latestUserMessage: string,
  uploadedImages: Array<{ bytes: ArrayBuffer; mimeType: string }>
): Promise<{ answer: string; usedImage: boolean }> {
  const context = await getConversationContext(env, conversationId);
  const memories = await getRelevantMemories(env, latestUserMessage);
  const system = [
    "Jesteś MyAI — prywatnym, rzeczowym i życzliwym asystentem użytkownika.",
    "Domyślnie odpowiadasz po polsku. Dopasuj styl do pytania; nie udawaj, że wiesz coś, czego nie ma w kontekście.",
    "Traktuj wspomnienia i streszczenie jako pomocniczy kontekst, nie jako bezbłędne fakty. W razie sprzeczności dopytaj.",
    context.summary ? `STRESZCZENIE WCZEŚNIEJSZEJ ROZMOWY:\n${context.summary}` : "",
    memories.length ? `PAMIĘĆ DŁUGOTERMINOWA UŻYTKOWNIKA:\n${memories.map((item) => `- ${item}`).join("\n")}` : ""
  ].filter(Boolean).join("\n\n");

  const priorMessages = context.messages.length &&
    context.messages[context.messages.length - 1].role === "user" &&
    context.messages[context.messages.length - 1].content === latestUserMessage
      ? context.messages.slice(0, -1)
      : context.messages;
  const messages: ChatMessage[] = [
    { role: "system", content: system },
    ...priorMessages,
    { role: "user", content: latestUserMessage }
  ];

  let images = uploadedImages;
  if (!images.length && asksAboutPreviousImage(latestUserMessage)) {
    const previous = await findLatestAttachments(env, conversationId);
    for (const item of previous) {
 images.push({
  bytes: item.image_data,
  mimeType: item.mime_type
});
    }
  }

  if (images.length) {
    const visualAnalyses: string[] = [];
    for (let index = 0; index < images.length; index++) {
      const image = images[index];
      const imageMessages = images.length === 1 ? messages : [
        ...messages.slice(0, -1),
        { role: "user" as const, content: `Przeanalizuj obraz ${index + 1} z ${images.length} załączonych w kontekście prośby użytkownika: ${latestUserMessage}. Opisz istotne szczegóły i widoczny tekst. Nie twórz jeszcze końcowej odpowiedzi.` }
      ];
      const result = await env.AI.run(visionModel(env), {
        messages: imageMessages,
        image: await toDataUrl(image.bytes, image.mimeType),
        max_tokens: images.length === 1 ? 900 : 500,
        temperature: 0.3
      });
      visualAnalyses.push(await getResponseText(result));
    }
    if (visualAnalyses.length === 1) return { answer: visualAnalyses[0], usedImage: true };
    const combined = await env.AI.run(textModel(env), {
      messages: [
        { role: "system", content: `${system}\n\nOtrzymujesz analizy kilku zdjęć. Porównaj je i odpowiedz na pytanie użytkownika, nie dopowiadając szczegółów niewidocznych na zdjęciach.` },
        { role: "user", content: `Pytanie użytkownika: ${latestUserMessage}\n\n${visualAnalyses.map((text, i) => `ANALIZA ZDJĘCIA ${i + 1}:\n${text}`).join("\n\n")}` }
      ],
      max_tokens: 900,
      temperature: 0.5
    });
    return { answer: await getResponseText(combined), usedImage: true };
  }

  const result = await env.AI.run(textModel(env), {
    messages,
    max_tokens: 900,
    temperature: 0.65,
    top_p: 0.9
  });
  return { answer: await getResponseText(result), usedImage: false };
}

async function updateLongTermMemory(env: Env, conversationId: string): Promise<void> {
  const context = await getConversationContext(env, conversationId);
  if (context.messages.length < 4) return;
  const previous = context.summary || "(brak wcześniejszego streszczenia)";
  const transcript = context.messages.map((m) => `${m.role === "user" ? "Użytkownik" : "MyAI"}: ${m.content}`).join("\n\n");
  const prompt = `Zaktualizuj pamięć prywatnego asystenta. Na podstawie starego streszczenia i najnowszego fragmentu rozmowy zwróć WYŁĄCZNIE poprawny JSON: {"summary":"...","memories":["..."]}.\n\nZasady: summary to zwięzłe streszczenie kontekstu projektu/rozmowy (maks. 1800 znaków); memories to maksymalnie 5 krótkich, trwałych informacji o użytkowniku, jego preferencjach, projektach, celach lub ustaleniach. Nie zapisuj chwilowych pytań, haseł, danych logowania, numerów dokumentów ani wrażliwych danych. Nie dopowiadaj faktów. Jeśli nie ma nowych trwałych informacji, zwróć pustą tablicę.\n\nStare streszczenie:\n${previous}\n\nNajnowsze wiadomości:\n${transcript}`;
  const result = await env.AI.run(textModel(env), {
    messages: [{ role: "user", content: prompt }],
    max_tokens: 650,
    temperature: 0.1
  });
  const raw = await getResponseText(result);
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) return;
  let parsed: { summary?: unknown; memories?: unknown };
  try { parsed = JSON.parse(raw.slice(start, end + 1)); } catch { return; }
  if (typeof parsed.summary === "string" && parsed.summary.trim()) {
    await env.DB.prepare(
      `INSERT INTO conversation_summaries (conversation_id, summary, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)
       ON CONFLICT(conversation_id) DO UPDATE SET summary = excluded.summary, updated_at = CURRENT_TIMESTAMP`
    ).bind(conversationId, truncate(parsed.summary.trim(), 1800)).run();
  }
  if (Array.isArray(parsed.memories)) {
    for (const value of parsed.memories.slice(0, 5)) {
      if (typeof value !== "string") continue;
      const content = value.trim();
      if (content.length < 8 || content.length > 300) continue;
      await env.DB.prepare("INSERT OR IGNORE INTO memories (id, content) VALUES (?, ?)")
        .bind(crypto.randomUUID(), content).run();
    }
  }
}

async function handleApi(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method.toUpperCase();

  if (path === "/api/health" && method === "GET") return json({ ok: true, app: "MyAI Cloud" });

  if (path === "/api/login" && method === "POST") {
    if (!isSameOrigin(request)) return error("Niedozwolone źródło żądania.", 403);
    if (!env.APP_PASSWORD || !env.SESSION_SECRET) return error("Brak konfiguracji APP_PASSWORD lub SESSION_SECRET.", 500);
    let body: { password?: string };
    try { body = await request.json() as { password?: string }; } catch { return error("Nieprawidłowy JSON."); }
    const password = body.password || "";
    if (password.length > 500 || !constantTimeTextEqual(password, env.APP_PASSWORD)) return error("Nieprawidłowe hasło.", 401);
    const token = await makeSession(env.SESSION_SECRET);
    return json({ ok: true }, 200, { "Set-Cookie": setCookie(token, SESSION_DAYS * 86400) });
  }

  if (path === "/api/logout" && method === "POST") {
    if (!isSameOrigin(request)) return error("Niedozwolone źródło żądania.", 403);
    return json({ ok: true }, 200, { "Set-Cookie": setCookie("", 0) });
  }

  if (!(await validSession(request, env))) return error("Zaloguj się ponownie.", 401);
  if (["POST", "PUT", "PATCH", "DELETE"].includes(method) && !isSameOrigin(request)) {
    return error("Niedozwolone źródło żądania.", 403);
  }

  if (path === "/api/me" && method === "GET") return json({ authenticated: true });

  if (path === "/api/conversations" && method === "GET") {
    await ensureConversation(env);
    const rows = await env.DB.prepare(
      "SELECT id, title, created_at, updated_at FROM conversations ORDER BY updated_at DESC, rowid DESC"
    ).all();
    return json(rows.results || []);
  }

  if (path === "/api/conversations" && method === "POST") {
    const id = crypto.randomUUID();
    const body = await request.json().catch(() => ({})) as { title?: string };
    await env.DB.prepare("INSERT INTO conversations (id, title) VALUES (?, ?)")
      .bind(id, truncate((body.title || "Nowa rozmowa").trim(), 80)).run();
    return json({ id, title: body.title || "Nowa rozmowa" }, 201);
  }

  const conversationMatch = path.match(/^\/api\/conversations\/([^/]+)$/);
  if (conversationMatch) {
    const id = decodeURIComponent(conversationMatch[1]);
    const found = await env.DB.prepare("SELECT id FROM conversations WHERE id = ?").bind(id).first();
    if (!found) return error("Nie znaleziono rozmowy.", 404);
    if (method === "PATCH") {
      const body = await request.json().catch(() => ({})) as { title?: string };
      const title = truncate((body.title || "").trim(), 80);
      if (!title) return error("Nazwa rozmowy nie może być pusta.");
      await env.DB.prepare("UPDATE conversations SET title = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?")
        .bind(title, id).run();
      return json({ ok: true });
    }
    if (method === "DELETE") {
      const keys = await env.DB.prepare(
        "SELECT a.r2_key FROM attachments a JOIN messages m ON m.id = a.message_id WHERE m.conversation_id = ?"
      ).bind(id).all<{ r2_key: string }>();
      for (const row of keys.results || []) await env.MEDIA.delete(row.r2_key);
      await env.DB.prepare("DELETE FROM conversations WHERE id = ?").bind(id).run();
      return json({ ok: true });
    }
  }

  if (path === "/api/messages" && method === "GET") {
    const conversationId = url.searchParams.get("conversationId") || "";
    const before = url.searchParams.get("before");
    const limit = Math.min(100, Math.max(10, Number(url.searchParams.get("limit") || 50)));
    let rows;
    if (before) {
      rows = await env.DB.prepare(
        `SELECT id, role, content, created_at FROM messages
         WHERE conversation_id = ? AND rowid < (SELECT rowid FROM messages WHERE id = ? AND conversation_id = ?)
         ORDER BY rowid DESC LIMIT ?`
      ).bind(conversationId, before, conversationId, limit + 1).all<{ id: string; role: string; content: string; created_at: string }>();
    } else {
      rows = await env.DB.prepare(
        "SELECT id, role, content, created_at FROM messages WHERE conversation_id = ? ORDER BY rowid DESC LIMIT ?"
      ).bind(conversationId, limit + 1).all<{ id: string; role: string; content: string; created_at: string }>();
    }
    const descRows = rows.results || [];
    const hasMore = descRows.length > limit;
    const pageRows = descRows.slice(0, limit).reverse();
    const ids = pageRows.map((row) => row.id);
    let attachments: Array<{ id: string; message_id: string; mime_type: string }> = [];
    if (ids.length) {
      const placeholders = ids.map(() => "?").join(",");
      const att = await env.DB.prepare(`SELECT id, message_id, mime_type FROM attachments WHERE message_id IN (${placeholders}) ORDER BY rowid ASC`)
        .bind(...ids).all<{ id: string; message_id: string; mime_type: string }>();
      attachments = att.results || [];
    }
    return json({
      items: pageRows.map((row) => ({
        ...row,
        images: attachments.filter((item) => item.message_id === row.id).map((item) => ({ id: item.id, mime_type: item.mime_type }))
      })),
      hasMore,
      nextBefore: pageRows[0]?.id || null
    });
  }

  if (path === "/api/chat" && method === "POST") {
    let form: FormData;
    try { form = await request.formData(); } catch { return error("Nie udało się odczytać formularza."); }
    const conversationId = String(form.get("conversationId") || "");
    const content = String(form.get("message") || "").trim();
    const imageFiles = form.getAll("images").filter((entry): entry is File => entry instanceof File && entry.size > 0);
    if (!conversationId) return error("Brak identyfikatora rozmowy.");
    if (!content && !imageFiles.length) return error("Wpisz wiadomość lub dodaj zdjęcie.");
    if (content.length > 12000) return error("Wiadomość jest za długa (maks. 12 000 znaków).");
    if (imageFiles.length > MAX_IMAGES_PER_MESSAGE) return error(`Możesz dodać maksymalnie ${MAX_IMAGES_PER_MESSAGE} zdjęcia w jednej wiadomości.`);
    const conv = await env.DB.prepare("SELECT id, title FROM conversations WHERE id = ?")
      .bind(conversationId).first<{ id: string; title: string }>();
    if (!conv) return error("Nie znaleziono rozmowy.", 404);
    for (const imageFile of imageFiles) {
      if (!ALLOWED_IMAGE_TYPES.has(imageFile.type)) return error("Dozwolone formaty zdjęć: JPG, PNG i WebP.");
      if (imageFile.size > MAX_IMAGE_BYTES) return error("Każde zdjęcie może mieć maksymalnie 5 MB.");
    }

    const messageId = crypto.randomUUID();
    const visibleContent = content || "Opisz proszę załączone zdjęcia.";
    await env.DB.prepare("INSERT INTO messages (id, conversation_id, role, content) VALUES (?, ?, 'user', ?)")
      .bind(messageId, conversationId, visibleContent).run();

    const uploadedImages: Array<{ bytes: ArrayBuffer; mimeType: string }> = [];
    for (const imageFile of imageFiles) {
      const bytes = await imageFile.arrayBuffer();
      const attachmentId = crypto.randomUUID();
    await env.DB.prepare(
  `INSERT INTO attachments
   (id, message_id, image_data, mime_type, size_bytes)
   VALUES (?, ?, ?, ?, ?)`
).bind(
  attachmentId,
  messageId,
  bytes,
  imageFile.type,
  bytes.byteLength
).run();
      uploadedImages.push({ bytes, mimeType: imageFile.type });
    }

    try {
      const { answer } = await makeAssistantAnswer(env, conversationId, visibleContent, uploadedImages);
      const assistantId = crypto.randomUUID();
      await env.DB.prepare("INSERT INTO messages (id, conversation_id, role, content) VALUES (?, ?, 'assistant', ?)")
        .bind(assistantId, conversationId, answer).run();
      const title = conv.title === "Nowa rozmowa" || conv.title === "Główna rozmowa"
        ? truncate(visibleContent.replace(/\s+/g, " "), 42) : conv.title;
      await env.DB.prepare("UPDATE conversations SET title = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?")
        .bind(title || "Nowa rozmowa", conversationId).run();
      const countRow = await env.DB.prepare("SELECT COUNT(*) AS total FROM messages WHERE conversation_id = ? AND role = 'user'")
        .bind(conversationId).first<{ total: number }>();
      if (env.AUTO_MEMORY !== "false" && (Number(countRow?.total || 0) % 3 === 0)) {
        ctx.waitUntil(updateLongTermMemory(env, conversationId).catch((err) => console.error("Memory update failed", err)));
      }
      return json({ answer, messageId, assistantId });
    } catch (err) {
      console.error("AI request failed", err);
      return error(`Nie udało się wygenerować odpowiedzi. Sprawdź limit Workers AI i konfigurację modelu. Szczegóły: ${err instanceof Error ? err.message : "nieznany błąd"}`, 502);
    }
  }

 const mediaMatch = path.match(/^\/api\/media\/([^/]+)$/);

if (mediaMatch && method === "GET") {
  const id = decodeURIComponent(mediaMatch[1]);

  const row = await env.DB.prepare(
    "SELECT image_data, mime_type FROM attachments WHERE id = ?"
  ).bind(id).first<{
    image_data: ArrayBuffer;
    mime_type: string;
  }>();

  if (!row) return error("Nie znaleziono zdjęcia.", 404);

  return new Response(row.image_data, {
    headers: {
      "Content-Type": row.mime_type,
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox"
    }
  });
}

  if (path === "/api/memories" && method === "GET") {
    const rows = await env.DB.prepare("SELECT id, content, created_at FROM memories ORDER BY created_at DESC, rowid DESC LIMIT 100").all();
    return json(rows.results || []);
  }

  if (path === "/api/memories" && method === "POST") {
    const body = await request.json().catch(() => ({})) as { content?: string };
    const content = (body.content || "").trim();
    if (content.length < 8 || content.length > 300) return error("Wspomnienie musi mieć od 8 do 300 znaków.");
    await env.DB.prepare("INSERT OR IGNORE INTO memories (id, content) VALUES (?, ?)")
      .bind(crypto.randomUUID(), content).run();
    return json({ ok: true }, 201);
  }

  const memoryMatch = path.match(/^\/api\/memories\/([^/]+)$/);
  if (memoryMatch && method === "DELETE") {
    await env.DB.prepare("DELETE FROM memories WHERE id = ?").bind(decodeURIComponent(memoryMatch[1])).run();
    return json({ ok: true });
  }

  return error("Nie znaleziono endpointu.", 404);
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/")) return handleApi(request, env, ctx);
    const response = await env.ASSETS.fetch(request);
    const headers = new Headers(response.headers);
    headers.set("X-Content-Type-Options", "nosniff");
    headers.set("Referrer-Policy", "no-referrer");
    headers.set("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  }
} satisfies ExportedHandler<Env>;
