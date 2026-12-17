import { createClient } from "npm:@supabase/supabase-js@2";

const origin = "https://julia15anos.github.io";
const cors = {
  "Access-Control-Allow-Origin": origin,
  "Access-Control-Allow-Headers": "authorization, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Cache-Control": "no-store",
  "Vary": "Origin",
};
const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false, autoRefreshToken: false },
});
const photos = () => admin.from("julia_video_test_photos");
const bucket = admin.storage.from("julia-video-teste");
const path = (id: string, type = "image/jpeg") => "album/" + id + (type === "video/webm" ? ".webm" : type === "video/mp4" ? ".mp4" : ".jpg");
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const reply = (data: object, status = 200) => Response.json(data, { status, headers: cors });
const photoLimit = 768 * 1024;
const videoLimit = 3 * 1024 * 1024;
const pageSize = 12;

async function limitedBody(req: Request, limit: number) {
  const reader = req.body?.getReader();
  if (!reader) return null;
  const bytes = new Uint8Array(limit);
  let length = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) return bytes.subarray(0, length);
    if (length + value.length > limit) {
      await reader.cancel();
      return null;
    }
    bytes.set(value, length);
    length += value.length;
  }
}

// Accept the single-scan baseline JPEG emitted by the camera preview.
// Copy image segments only and discard EXIF, comments and appended data.
function cleanJpeg(bytes: Uint8Array) {
  if (bytes[0] !== 255 || bytes[1] !== 216) return null;
  const clean = new Uint8Array(bytes.length);
  clean.set(bytes.subarray(0, 2));
  let size = 2;
  let frame = false;
  for (let pos = 2; pos + 4 <= bytes.length;) {
    if (bytes[pos] !== 255) return null;
    const marker = bytes[pos + 1];
    const length = bytes[pos + 2] * 256 + bytes[pos + 3];
    const end = pos + 2 + length;
    if (length < 2 || end > bytes.length) return null;
    if (marker === 192) {
      if (frame || length !== 17 || bytes[pos + 4] !== 8 || bytes[pos + 9] !== 3) return null;
      const height = bytes[pos + 5] * 256 + bytes[pos + 6];
      const width = bytes[pos + 7] * 256 + bytes[pos + 8];
      if (!width || !height || width > 1600 || height > 1600) return null;
      frame = true;
    }
    if ([192, 196, 219, 221, 218].includes(marker)) {
      clean.set(bytes.subarray(pos, end), size);
      size += end - pos;
    } else if (marker < 224 || (marker > 239 && marker !== 254)) {
      return null;
    }
    if (marker === 218) {
      if (!frame || length !== 12 || bytes[pos + 4] !== 3) return null;
      for (let i = end; i + 1 < bytes.length; i++) {
        if (bytes[i] !== 255) continue;
        const next = bytes[i + 1];
        if (next === 255) continue;
        if (next === 0 || (next >= 208 && next <= 215)) {
          i++;
          continue;
        }
        if (next !== 217 || i + 2 !== bytes.length) return null;
        clean.set(bytes.subarray(end, i + 2), size);
        return clean.subarray(0, size + i + 2 - end);
      }
      return null;
    }
    pos = end;
  }
  return null;
}

async function takeSlot(scope: string, subject: string, window: number, max: number) {
  const { data, error } = await admin.rpc("julia_album_take_slot", {
    p_scope: scope, p_subject: subject, p_window: window, p_max: max,
  });
  if (error) throw error;
  return data === true;
}

async function submit(req: Request, userId: string, id: string) {
  const type = req.headers.get("content-type") ?? "";
  const video = type === "video/webm" || type === "video/mp4";
  if (!uuid.test(id) || (!video && type !== "image/jpeg")) {
    return reply({ error: "Formato de foto inválido." }, 400);
  }
  const { data: existing, error: lookupError } = await photos().select("status")
    .eq("id", id).eq("owner_id", userId).maybeSingle();
  if (lookupError) throw lookupError;
  if (existing?.status === "processing") return reply({ error: "Esta foto ainda está sendo enviada." }, 409);
  if (existing) return reply({ status: ["approved", "pending"].includes(existing.status) ? existing.status : "blocked" });

  const bytes = await limitedBody(req, video ? videoLimit : photoLimit);
  const validVideo = bytes && (type === "video/webm" ? bytes.length > 4 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3 : bytes.length > 12 && new TextDecoder().decode(bytes.subarray(4, 8)) === "ftyp");
  const image = video ? (validVideo ? bytes : null) : bytes && cleanJpeg(bytes);
  if (!image) return reply({ error: "Arquivo inválido ou maior que o limite permitido." }, 400);
  const { error: reserveError } = await photos().insert({ id, owner_id: userId, status: "processing", media_type: type });
  if (reserveError?.code === "23505") return reply({ error: "Esta foto já foi enviada ou ainda está sendo enviada." }, 409);
  if (reserveError) throw reserveError;

  let uploadAttempted = false;
  try {
    if (!await takeSlot("test-video-upload-user", userId, 86400, 25) ||
        !await takeSlot("test-video-upload-album", "all", 0, 600)) {
      return reply({ error: "O limite de envios foi atingido." }, 429);
    }
    if (video && (!await takeSlot("test-video-user", userId, 86400, 3) || !await takeSlot("test-video-album", "all", 0, 60))) {
      return reply({ error: "O limite de vídeos foi atingido." }, 429);
    }

    uploadAttempted = true;
    const { error: uploadError } = await bucket.upload(path(id, type), image, {
      contentType: type, cacheControl: "0", upsert: false,
    });
    if (uploadError) {
      console.warn("album: private storage upload failed");
      throw uploadError;
    }
    const { error: saveError } = await photos().update({ status: "approved" }).eq("id", id).eq("status", "processing");
    if (saveError) {
      console.warn("album: photo status update failed");
      throw saveError;
    }
    return reply({ status: "approved" });
  } finally {
    const { data: stillProcessing } = await photos().select("id").eq("id", id)
      .eq("status", "processing").maybeSingle();
    if (stillProcessing) {
      if (uploadAttempted) {
        const { error } = await bucket.remove([path(id, type)]);
        if (error) throw error;
      }
      await photos().delete().eq("id", id).eq("status", "processing");
    }
  }
}

async function list(action: string, page: number) {
  const isReview = action === "review";
  let query = photos().select("id, status, created_at, media_type, julia_video_test_reports(count)");
  query = isReview ? query.in("status", ["approved", "pending", "hidden", "deleting"]) : query.eq("status", "approved");
  const { data, error } = await query.order("created_at", { ascending: false })
    .order("id", { ascending: false }).range(page * pageSize, (page + 1) * pageSize);
  if (error) throw error;
  const rows = data.slice(0, pageSize);
  const visible = rows.filter((photo) => photo.status !== "deleting");
  const signed = visible.length ? await bucket.createSignedUrls(visible.map((photo) => path(photo.id, photo.media_type)), 75) : null;
  if (signed?.error) throw signed.error;
  const links = new Map(signed?.data?.filter((item) => item.path && item.signedUrl)
    .map((item) => [item.path, item.signedUrl]));
  return reply({
    more: data.length > pageSize,
    items: rows.map((photo) => ({
      id: photo.id, type: photo.media_type, url: links.get(path(photo.id, photo.media_type)),
      ...(isReview ? { status: photo.status, reports: photo.julia_video_test_reports[0]?.count ?? 0 } : {}),
    })),
  });
}

async function manage(id: string, action: string) {
  if (action === "delete") {
    const { data, error } = await photos().update({ status: "deleting" }).eq("id", id)
      .neq("status", "processing").select("id, media_type").maybeSingle();
    if (error) throw error;
    if (data) {
      const { error: removeError } = await bucket.remove([path(id, data.media_type)]);
      if (removeError) throw removeError;
      const { error: deleteError } = await photos().delete().eq("id", id).eq("status", "deleting");
      if (deleteError) throw deleteError;
    }
    return reply({ success: true });
  }
  const { data, error } = await photos().update({ status: action === "approve" ? "approved" : "hidden" })
    .eq("id", id).in("status", ["approved", "pending", "hidden"]).select("id").maybeSingle();
  if (error) throw error;
  return data ? reply({ success: true }) : reply({ error: "Foto indisponível." }, 404);
}

async function handleRequest(req: Request): Promise<Response> {
  if (req.method === "OPTIONS") return new Response(null, { headers: cors });
  if (req.method !== "POST") return reply({ error: "Método inválido." }, 405);
  try {
    const token = req.headers.get("Authorization")?.match(/^Bearer (\S+)$/i)?.[1];
    if (!token) return reply({ error: "Acesso negado." }, 401);
    const { data: { user }, error } = await admin.auth.getUser(token);
    if (error || !user) return reply({ error: "Acesso negado." }, 401);

    const params = new URL(req.url).searchParams;
    const action = params.get("action") ?? "submit";
    const id = (params.get("id") ?? "").toLowerCase();
    const isAdminAction = ["admin", "review", "approve", "hide", "delete"].includes(action);
    if (isAdminAction) {
      if (user.is_anonymous) return reply({ error: "Acesso administrativo negado." }, 403);
      const { data, error } = await admin.from("julia_album_admins").select("user_id").eq("user_id", user.id).maybeSingle();
      if (error) throw error;
      if (!data) return reply({ error: "Acesso administrativo negado." }, 403);
    } else if (!user.is_anonymous || user.app_metadata?.album_access !== "granted") {
      return reply({ error: "Acesso ao álbum negado." }, 403);
    }

    // Thirty full days after the party, in São Paulo time. Administrators keep access.
    if (!isAdminAction && Date.now() >= Date.parse("2027-02-16T03:00:00Z")) {
      return reply({ error: "O prazo de acesso ao álbum terminou. Fale com a família da Júlia." }, 410);
    }

    if (action === "session" || action === "admin") return reply({ success: true });
    if (action === "submit") return await submit(req, user.id, id);
    if (action === "list" || action === "review") {
      const page = params.get("page") ?? "0";
      if (!/^\d{1,2}$/.test(page)) return reply({ error: "Página inválida." }, 400);
      if (!isAdminAction && !await takeSlot("test-video-gallery-user", user.id, 60, 30)) {
        return reply({ error: "Aguarde um minuto para abrir mais fotos." }, 429);
      }
      return await list(action, Number(page));
    }
    if (!uuid.test(id)) return reply({ error: "Foto inválida." }, 400);
    if (action === "download") {
      const { data, error } = await photos().select("id, media_type").eq("id", id).eq("status", "approved").maybeSingle();
      if (error) throw error;
      if (!data) return reply({ error: "Foto indisponível." }, 404);
      if (!await takeSlot("test-video-download-user", user.id, 60, 20)) return reply({ error: "Aguarde um minuto para baixar mais fotos." }, 429);
      const { data: signed, error: signError } = await bucket.createSignedUrl(path(id, data.media_type), 60, {
        download: "Julia-15-anos-" + id.slice(0, 8) + (data.media_type === "video/mp4" ? ".mp4" : data.media_type === "video/webm" ? ".webm" : ".jpg"),
      });
      if (signError) throw signError;
      return reply({ url: signed.signedUrl });
    }
    if (action === "report") {
      const { data, error } = await photos().select("id").eq("id", id).eq("status", "approved").maybeSingle();
      if (error) throw error;
      if (!data) return reply({ error: "Foto indisponível." }, 404);
      if (!await takeSlot("test-video-report-user", user.id, 86400, 20)) return reply({ error: "Limite de denúncias atingido." }, 429);
      const { error: reportError } = await admin.from("julia_video_test_reports").upsert(
        { photo_id: id, reporter_id: user.id }, { onConflict: "photo_id,reporter_id", ignoreDuplicates: true },
      );
      if (reportError) throw reportError;
      return reply({ success: true });
    }
    if (isAdminAction) return await manage(id, action);
    return reply({ error: "Ação inválida." }, 400);
  } catch {
    return reply({ error: "Não foi possível concluir a operação. Tente novamente." }, 503);
  }
}

Deno.serve(async (req) => {
  const response = await handleRequest(req);
  const origin = req.headers.get("origin");
  const allowed = ["https://julia15anos.github.io", "https://www.festclick.com.br"];
  const headers = new Headers(response.headers);
  if (origin && allowed.includes(origin)) headers.set("Access-Control-Allow-Origin", origin);
  else headers.delete("Access-Control-Allow-Origin");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
});

