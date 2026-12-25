// The JellyJar and Bridge files a paired PC installs by itself, read from the
// private crm-downloads bucket. Release zips are uploaded by
// .github/workflows/release-downloads.yml together with release.json, which
// holds their SHA-256; a zip that doesn't match it is never handed out.
import { createHash } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import JSZip from "jszip";
import type { Database } from "@/integrations/supabase/types";
import {
  buildExtensionZip,
  EXTENSION_BUCKET,
  EXTENSION_OBJECT,
  extensionFiles,
  readExtensionVersion,
  rowToSettings,
} from "./extension-settings";

export const BRIDGE_OBJECT = "incogniton-bridge.zip";
export const RELEASE_OBJECT = "release.json";

type Files = Record<string, string>;
export type FileKind = "jellyjar" | "bridge";
export type FileSet = { version: string; stamp: string; files: Files; fingerprint: string };

const sha256 = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");

/** One hash over names and contents; the Bridge makes the same one (updates.js). */
export function fingerprint(files: Files): string {
  const hash = createHash("sha256");
  for (const name of Object.keys(files).sort()) hash.update(`${name}\0${files[name]}\n`);
  return hash.digest("hex");
}

/** The Bridge program inside its zip, without a top folder: file name → base64. */
export async function bridgeFiles(
  zipBytes: ArrayBuffer,
): Promise<{ version: string; files: Files }> {
  const zip = await JSZip.loadAsync(zipBytes);
  const manifest = Object.keys(zip.files)
    .filter((name) => /(^|\/)package\.json$/.test(name))
    .sort((a, b) => a.length - b.length)[0];
  if (!manifest) throw new Error("The Bridge zip has no package.json.");
  const folder = manifest.slice(0, -"package.json".length);
  const files: Files = {};
  for (const [name, entry] of Object.entries(zip.files)) {
    const rest = name.slice(folder.length);
    if (entry.dir || !name.startsWith(folder) || !/^[\w-]+\.(js|json|txt|bat)$/.test(rest)) {
      continue;
    }
    files[rest] = await entry.async("base64");
  }
  const { version } = JSON.parse(await zip.file(manifest)!.async("string")) as { version: string };
  return { version, files };
}

async function stored(db: SupabaseClient<Database>, object: string) {
  const download = async (name: string) =>
    (await db.storage.from(EXTENSION_BUCKET).download(name)).data;
  const [zip, release] = await Promise.all([download(object), download(RELEASE_OBJECT)]);
  if (!zip) return null;
  const bytes = await zip.arrayBuffer();
  const sha = sha256(new Uint8Array(bytes));
  const published = release
    ? (JSON.parse(await release.text()) as Record<string, { sha256?: string }>)[object]?.sha256
    : undefined;
  // No release.json yet: zips are still uploaded by hand.
  if (published && published !== sha) {
    console.error(`[Bridge] ${object} is not the published file`);
    return null;
  }
  return { bytes, blob: new Blob([bytes]), sha };
}

async function settings(db: SupabaseClient<Database>) {
  const { data, error } = await db
    .from("extension_settings")
    .select("searches, include_keywords, exclude_keywords, revision, updated_at")
    .eq("id", 1)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return data ? rowToSettings(data) : null;
}

/** JellyJar with the team's searches and keywords, or the Bridge program. */
export async function fileSet(kind: FileKind): Promise<FileSet | null> {
  const { supabaseAdmin: db } = await import("@/integrations/supabase/client.server");
  if (kind === "bridge") {
    const zip = await stored(db, BRIDGE_OBJECT);
    if (!zip) return null;
    const { version, files } = await bridgeFiles(zip.bytes);
    return { version, stamp: zip.sha, files, fingerprint: fingerprint(files) };
  }
  const [zip, saved] = await Promise.all([stored(db, EXTENSION_OBJECT), settings(db)]);
  const version = zip && (await readExtensionVersion(zip.blob));
  // Without the settings a PC would fall back to the built-in searches.
  if (!zip || !saved || !version) return null;
  const files = await extensionFiles((await buildExtensionZip(zip.blob, saved)).blob);
  return {
    version,
    stamp: `${zip.sha.slice(0, 16)}-${saved.revision}`,
    files,
    fingerprint: fingerprint(files),
  };
}

type Release = { version: string; stamp: string };
let cache: { at: number; value: Record<FileKind, Release | null> } | null = null;

/** The versions PCs should have. Remembered for a minute: every PC asks. */
export async function release(now = Date.now()) {
  if (cache && now - cache.at < 60_000) return cache.value;
  const jellyjar = await fileSet("jellyjar");
  const bridge = await fileSet("bridge");
  const short = (set: FileSet | null) => set && { version: set.version, stamp: set.stamp };
  cache = { at: now, value: { jellyjar: short(jellyjar), bridge: short(bridge) } };
  return cache.value;
}
