import JSZip from "jszip";

export const BRIDGE_OBJECT = "incogniton-bridge.zip";

/** Read the version from the archive that will actually be downloaded or installed. */
export async function readBridgeArchive(bytes: ArrayBuffer) {
  const zip = await JSZip.loadAsync(bytes);
  const manifest = Object.keys(zip.files)
    .filter((name) => /(^|\/)package\.json$/.test(name))
    .sort((a, b) => a.length - b.length)[0];
  if (!manifest) throw new Error("The Bridge zip has no package.json.");
  const { version } = JSON.parse(await zip.files[manifest].async("string")) as {
    version?: unknown;
  };
  if (typeof version !== "string" || !/^\d+(?:\.\d+){1,3}$/.test(version)) {
    throw new Error("The Bridge zip has no valid version.");
  }
  return { zip, version, folder: manifest.slice(0, -"package.json".length) };
}
