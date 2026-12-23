import { describe, expect, it, vi } from "vitest";
import JSZip from "jszip";

vi.mock("@/integrations/supabase/client", () => ({ supabase: {} }));

import {
  buildExtensionZip,
  extensionDownloadName,
  readExtensionVersion,
  type ExtensionSettings,
} from "./extension-settings";
import { LATEST_JELLYJAR_VERSION } from "./extension-heartbeat";
import { checkStoredVersion, JELLYJAR_RELEASE_NOTES } from "./jellyjar-releases";

async function zipOf(files: Record<string, string>) {
  const zip = new JSZip();
  for (const [name, body] of Object.entries(files)) zip.file(name, body);
  return new Blob([await zip.generateAsync({ type: "arraybuffer" })]);
}

const SETTINGS: ExtensionSettings = {
  searches: [
    { label: "Sliding door", query: "sliding door repair", durationSeconds: 60, enabled: true },
  ],
  includeKeywords: ["Sliding"],
  excludeKeywords: [],
  revision: 2,
  updatedAt: null,
};

describe("readExtensionVersion", () => {
  it("reads the version from the extension's own manifest", async () => {
    const zip = await zipOf({
      "JellyJar/lib/manifest.json": '{"version":"1.0.0"}',
      "JellyJar/manifest.json": '{"version":"7.4.0"}',
    });
    expect(await readExtensionVersion(zip)).toBe("7.4.0");
  });

  it("is null when there is no manifest, or no readable version", async () => {
    expect(await readExtensionVersion(await zipOf({ "a.txt": "x" }))).toBeNull();
    expect(await readExtensionVersion(await zipOf({ "manifest.json": "not json" }))).toBeNull();
    expect(
      await readExtensionVersion(await zipOf({ "manifest.json": '{"version":"../x"}' })),
    ).toBeNull();
  });

  it("still reads the version after the CRM settings are written in", async () => {
    const base = await zipOf({
      "JellyJar/manifest.json": '{"version":"7.5.0"}',
      "JellyJar/apply-crm-config.js": "",
      "JellyJar/crm-config.js": "",
    });
    const built = await buildExtensionZip(base, SETTINGS);
    expect(built.supportsCrmSettings).toBe(true);
    expect(await readExtensionVersion(built.blob)).toBe("7.5.0");
    const zip = await JSZip.loadAsync(await built.blob.arrayBuffer());
    expect(await zip.file("JellyJar/crm-config.js")!.async("string")).toContain(
      "sliding door repair",
    );
  });
});

describe("extensionDownloadName", () => {
  it("carries the version, so old and new downloads can be told apart", () => {
    expect(extensionDownloadName("7.5.0")).toBe("JellyJar-7.5.0.zip");
    expect(extensionDownloadName(null)).toBe("JellyJar.zip");
  });
});

describe("checkStoredVersion", () => {
  it("flags a stored zip that is not the latest version", () => {
    expect(checkStoredVersion("7.5.0", "7.5.0")).toBe("ok");
    expect(checkStoredVersion("7.4.0", "7.5.0")).toBe("older");
    expect(checkStoredVersion("7.10.0", "7.5.0")).toBe("newer");
    expect(checkStoredVersion(null, "7.5.0")).toBe("unknown");
  });
});

it("the latest JellyJar version has release notes", () => {
  expect(JELLYJAR_RELEASE_NOTES[LATEST_JELLYJAR_VERSION]?.length).toBeGreaterThan(0);
});
