// Builds the zips operators and Bridges download, with release.json (version and
// SHA-256 of each), into a folder:  node scripts/build-downloads.mjs dist-downloads
// With --upload they go to the private crm-downloads bucket; that needs
// SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY and is done by CI after a merge.
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import JSZip from "jszip";

const SETS = {
  "JellyJar.zip": {
    folder: "integrations/chrome-extension/JellyJar",
    top: "JellyJar",
    manifest: "manifest.json",
    keep: () => true,
  },
  "incogniton-bridge.zip": {
    folder: "integrations/incogniton-bridge",
    top: "incogniton-bridge",
    manifest: "package.json",
    // Both describe or start the 1.x Bridge, which ran from the unzipped folder.
    keep: (name) => name !== "start-bridge.bat" && !name.endsWith(".pdf"),
  },
};
// One fixed date: the same files always make the same zip, and the same SHA-256.
const DATE = new Date("2020-01-01T00:00:00Z");
const TEXT = /\.(js|json|html|css|svg|md|txt|bat)$/;

const list = (folder) =>
  readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => join(e.parentPath, e.name))
    .sort();

async function build({ folder, top, manifest, keep }) {
  const zip = new JSZip();
  for (const file of list(folder)) {
    const name = relative(folder, file).replaceAll("\\", "/");
    if (!keep(name)) continue;
    let body = readFileSync(file);
    if (TEXT.test(name)) {
      const text = body.toString("utf8").replaceAll("\r\n", "\n");
      body = Buffer.from(name.endsWith(".bat") ? text.replaceAll("\n", "\r\n") : text);
    }
    zip.file(`${top}/${name}`, body, { date: DATE, createFolders: false });
  }
  const bytes = await zip.generateAsync({
    type: "nodebuffer",
    compression: "DEFLATE",
    platform: "DOS",
  });
  const { version } = JSON.parse(readFileSync(join(folder, manifest), "utf8"));
  return { bytes, version, sha256: createHash("sha256").update(bytes).digest("hex") };
}

async function upload(name, bytes, type) {
  const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY: key } = process.env;
  const res = await fetch(`${SUPABASE_URL}/storage/v1/object/crm-downloads/${name}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${key}`,
      apikey: key,
      "Content-Type": type,
      "x-upsert": "true",
    },
    body: bytes,
  });
  if (!res.ok) throw new Error(`${name}: ${res.status} ${await res.text()}`);
}

const out = process.argv.slice(2).find((a) => !a.startsWith("--")) ?? "dist-downloads";
mkdirSync(out, { recursive: true });
const release = {};
const built = {};
for (const [name, set] of Object.entries(SETS)) {
  const { bytes, ...about } = await build(set);
  built[name] = bytes;
  release[name] = about;
  writeFileSync(join(out, name), bytes);
  console.log(`${name}  v${about.version}  ${about.sha256.slice(0, 12)}`);
}
const releaseJson = Buffer.from(JSON.stringify(release, null, 2));
writeFileSync(join(out, "release.json"), releaseJson);

if (process.argv.includes("--pc-update")) {
  const bundle = new JSZip();
  for (const bytes of Object.values(built)) {
    const download = await JSZip.loadAsync(bytes);
    for (const entry of Object.values(download.files)) {
      if (!entry.dir) bundle.file(entry.name, await entry.async("nodebuffer"), { date: DATE });
    }
  }
  bundle.file(
    "Update Auto Run.bat",
    '@echo off\r\ncall "%~dp0incogniton-bridge\\install.bat" "%~dp0JellyJar"\r\n',
    { date: DATE },
  );
  const bytes = await bundle.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
  writeFileSync(join(out, "Auto-Run-PC-Update.zip"), bytes);
  console.log("Auto-Run-PC-Update.zip");
}

if (process.argv.includes("--upload")) {
  // A kept copy per version first, then the ones in use. In between, a zip and
  // release.json don't match and the CRM simply hands out nothing.
  for (const [name, bytes] of Object.entries(built)) {
    const kept = name.replace(".zip", `-${release[name].version}-backup.zip`);
    await upload(kept, bytes, "application/zip");
  }
  for (const [name, bytes] of Object.entries(built)) await upload(name, bytes, "application/zip");
  await upload("release.json", releaseJson, "application/json");
  console.log("Uploaded.");
}
