// The JellyJar download window on Browser Profiles: which version the stored
// zip really contains, what changed, and how to update a profile. The version
// is read from the file, because the zip is uploaded by hand and can be older
// than the version in this repository.
import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { AlertTriangle, Download, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { type jellyJarSummary, LATEST_JELLYJAR_VERSION } from "@/lib/extension-heartbeat";
import {
  buildExtensionZip,
  EXTENSION_SETTINGS_QUERY_KEY,
  extensionDownloadName,
  fetchExtensionProfiles,
  fetchExtensionSettings,
  fetchStoredExtension,
  STORED_EXTENSION_QUERY_KEY,
  type ExtensionProfile,
  type ExtensionSettings,
} from "@/lib/extension-settings";
import { checkStoredVersion, JELLYJAR_RELEASE_NOTES } from "@/lib/jellyjar-releases";
import { formatPKT } from "@/lib/timezone";

const UPDATE_STEPS = [
  "Stop the runs and close all Incogniton profiles on the PC.",
  "Unzip the download and replace the files in the JellyJar folder you already use. Not sure which one? See “Loaded from” under Details on the JellyJar card.",
  "In every profile, open chrome://extensions and press Reload on the JellyJar card. Don't press Remove. Profiles already on 7.6.0 reload themselves within about 2 minutes, once their run ends. Keep Developer mode on.",
  "Check the card shows the new version, then check the popup shows the right profile. If it is empty, pick it once from the list.",
];

function saveBlob(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

export function ExtensionDownloadDialog({
  open,
  onOpenChange,
  counts,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Profiles by JellyJar state, or null while the reports are loading. */
  counts: ReturnType<typeof jellyJarSummary> | null;
}) {
  const qc = useQueryClient();
  const [downloading, setDownloading] = useState(false);
  const stored = useQuery({
    queryKey: STORED_EXTENSION_QUERY_KEY,
    queryFn: fetchStoredExtension,
    enabled: open,
    staleTime: 0,
    gcTime: 60_000,
    refetchOnWindowFocus: false,
    retry: 1,
  });

  const file = stored.data;
  const check = file ? checkStoredVersion(file.version) : null;
  const notes = file?.version ? JELLYJAR_RELEASE_NOTES[file.version] : undefined;

  // Saves the zip with the saved extension settings written into it
  // (crm-config.js), so a fresh install starts with the team's current list.
  const download = async () => {
    if (!file) return;
    setDownloading(true);
    try {
      const name = extensionDownloadName(file.version);
      let settings: ExtensionSettings | null = null;
      try {
        settings = await qc.fetchQuery({
          queryKey: EXTENSION_SETTINGS_QUERY_KEY,
          queryFn: fetchExtensionSettings,
          staleTime: 0,
        });
      } catch {
        settings = null;
      }
      if (!settings) {
        toast.warning("Couldn't load the extension settings", {
          description: "Downloading the extension with its built-in searches and keywords.",
        });
        saveBlob(file.blob, name);
        return;
      }
      let profiles: ExtensionProfile[] = [];
      try {
        profiles = await fetchExtensionProfiles();
      } catch {
        toast.warning("Couldn't load the profile list", {
          description: "JellyJar won't fill in the profile name and Account area by itself.",
        });
      }
      const built = await buildExtensionZip(file.blob, settings, profiles);
      saveBlob(built.blob, name);
      if (!built.supportsCrmSettings) {
        toast.warning("This extension version ignores the CRM settings", {
          description:
            "The zip in storage is older than JellyJar 7.3.0. Upload the new version to use the searches and keywords saved here.",
        });
      }
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "An unexpected error occurred.");
    } finally {
      setDownloading(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] max-w-lg overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Download JellyJar</DialogTitle>
          <DialogDescription>
            The Nextdoor extension, with the team&apos;s current searches and keywords.
          </DialogDescription>
        </DialogHeader>

        {stored.isError ? (
          <div className="flex items-center justify-between gap-3 rounded-lg border border-destructive/40 p-3 text-sm">
            <span>
              {stored.error instanceof Error
                ? stored.error.message
                : "Couldn't load the extension file."}
            </span>
            <Button variant="outline" size="sm" onClick={() => void stored.refetch()}>
              Try again
            </Button>
          </div>
        ) : !file ? (
          <p className="flex items-center gap-2 rounded-lg border p-3 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" /> Checking the stored version…
          </p>
        ) : (
          <div className="rounded-lg border p-3">
            <div className="text-xl font-semibold tabular-nums">
              {file.version ? `v${file.version}` : "Unknown version"}
            </div>
            {file.uploadedAt && (
              <div className="text-xs text-muted-foreground">
                Uploaded {formatPKT(file.uploadedAt)}
              </div>
            )}
          </div>
        )}

        {file && check !== "ok" && (
          <p className="flex gap-2 rounded-lg border border-amber-400/60 bg-amber-50 p-3 text-sm text-amber-900 dark:bg-amber-950/40 dark:text-amber-200">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            <span>
              {check === "older" &&
                `The stored file is v${file.version}, but the latest is v${LATEST_JELLYJAR_VERSION}. Ask an admin to upload the new zip before updating profiles.`}
              {check === "newer" &&
                `The stored file is newer than the version this CRM expects (v${LATEST_JELLYJAR_VERSION}). Refresh the page, or publish the latest CRM.`}
              {check === "unknown" &&
                "The version could not be read from the stored file. Ask an admin to check the upload."}
            </span>
          </p>
        )}

        {notes && (
          <div className="text-sm">
            <h3 className="mb-1 font-medium">What&apos;s new</h3>
            <ul className="list-disc space-y-1 pl-5 text-muted-foreground">
              {notes.map((note) => (
                <li key={note}>{note}</li>
              ))}
            </ul>
          </div>
        )}

        {counts && (
          <p className="text-sm text-muted-foreground">
            Profiles: {counts.current} up to date ·{" "}
            {counts.ready > 0 && `${counts.ready} updated, loads at next open · `}
            {counts.outdated} out of date · {counts.launched_silent} launched but not reporting ·{" "}
            {counts.not_reporting} not reporting
          </p>
        )}

        <div className="text-sm">
          <h3 className="mb-1 font-medium">How to update with one click</h3>
          <p className="text-muted-foreground">
            A PC connected under <strong>Auto Run</strong> updates JellyJar by itself. On other PCs
            with the Bridge, press <strong>Update all profiles</strong> on this page.
          </p>
        </div>

        <div className="text-sm">
          <h3 className="mb-1 font-medium">How to update by hand</h3>
          <ol className="list-decimal space-y-1 pl-5 text-muted-foreground">
            {UPDATE_STEPS.map((step) => (
              <li key={step}>{step}</li>
            ))}
          </ol>
        </div>

        <DialogFooter>
          <Button onClick={() => void download()} disabled={!file || downloading}>
            {downloading ? (
              <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
            ) : (
              <Download className="mr-1.5 h-3.5 w-3.5" />
            )}
            {file?.version ? `Download v${file.version}` : "Download"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
