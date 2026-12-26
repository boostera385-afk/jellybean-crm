// "Update all profiles" on Browser Profiles: sends the stored JellyJar, with
// the team's current searches, keywords and profile list, to the Bridge on this
// PC. The Bridge replaces the files; JellyJar 7.6.0 and later reload themselves.
import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, CheckCircle2, Download, Loader2, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { compareVersions } from "@/lib/extension-heartbeat";
import {
  buildExtensionZip,
  extensionFiles,
  fetchExtensionProfiles,
  fetchExtensionSettings,
  fetchStoredExtension,
  STORED_EXTENSION_QUERY_KEY,
} from "@/lib/extension-settings";
import {
  getBridgeJellyJar,
  updateJellyJarFiles,
  type JellyJarUpdateResult,
} from "@/lib/incogniton";
import { checkStoredVersion } from "@/lib/jellyjar-releases";

/** From this version JellyJar reloads itself when its files change. */
const SELF_RELOAD_VERSION = "7.6.0";

const INSTALL_STEPS = [
  "Download the Bridge, unzip it and double-click install.bat. It replaces an older Bridge.",
  "It finds the JellyJar folder by itself. If it asks, paste the folder shown under Details → “Loaded from” on the JellyJar card at chrome://extensions.",
  "Come back here and press Check again.",
];

const messageOf = (e: unknown) =>
  e instanceof Error ? e.message : "An unexpected error occurred.";

export function UpdateProfilesDialog({
  open,
  onOpenChange,
  bridgeVersion,
  onDownloadBridge,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  bridgeVersion?: string;
  onDownloadBridge: () => void;
}) {
  const [updating, setUpdating] = useState(false);
  const [results, setResults] = useState<JellyJarUpdateResult[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setResults(null);
    setError(null);
  }, [open]);

  const stored = useQuery({
    queryKey: STORED_EXTENSION_QUERY_KEY,
    queryFn: fetchStoredExtension,
    enabled: open,
    staleTime: 0,
    gcTime: 60_000,
    refetchOnWindowFocus: false,
    retry: 1,
  });
  const bridge = useQuery({
    queryKey: ["bridge_jellyjar"],
    queryFn: getBridgeJellyJar,
    enabled: open,
    staleTime: 0,
    gcTime: 0,
    refetchOnWindowFocus: false,
    retry: false,
  });

  const file = stored.data;
  const pc = bridge.data;
  const folders = pc?.state === "ready" ? pc.folders : [];
  const needsBridge = !!pc && (pc.state !== "ready" || folders.length === 0);
  const storedOk = !!file && checkStoredVersion(file.version) === "ok";
  const newestLocal = folders
    .map((folder) => folder.version)
    .filter((version) => version !== null)
    .sort((a, b) => compareVersions(b, a))[0];
  const useNewerLocal =
    pc?.state === "ready" &&
    compareVersions(pc.bridge, "2.2.3") >= 0 &&
    !!file?.version &&
    !!newestLocal &&
    compareVersions(newestLocal, file.version) > 0;
  const targetVersion = useNewerLocal ? newestLocal : file?.version;
  const canUpdate = (storedOk || useNewerLocal) && !!newestLocal && !updating && !bridge.isFetching;
  const loadError = stored.error ?? bridge.error;

  const update = async () => {
    if (!file) return;
    setUpdating(true);
    setError(null);
    try {
      // Unlike the download, stop when these can't be loaded: writing the
      // built-in lists would change the searches in every profile.
      const [settings, profiles] = await Promise.all([
        fetchExtensionSettings(),
        fetchExtensionProfiles(),
      ]);
      if (!settings) throw new Error("Couldn't load the extension settings. Nothing was changed.");
      const built = await buildExtensionZip(file.blob, settings, profiles);
      setResults(await updateJellyJarFiles(await extensionFiles(built.blob)));
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setUpdating(false);
    }
  };

  const updated = (results ?? []).filter((r) => r.ok);
  const manualReload = updated.some((r) => compareVersions(r.from, SELF_RELOAD_VERSION) < 0);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] max-w-lg overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Update all profiles on this PC</DialogTitle>
          <DialogDescription>
            Puts the latest JellyJar, with the team&apos;s current searches, keywords and profile
            list, into every JellyJar folder on this PC.
          </DialogDescription>
        </DialogHeader>
        {pc?.state === "ready" && (
          <p className="text-sm text-muted-foreground">Installed Bridge v{pc.bridge}</p>
        )}

        {loadError ? (
          <p className="rounded-lg border border-destructive/40 p-3 text-sm">
            {messageOf(loadError)}
          </p>
        ) : !file || !pc ? (
          <p className="flex items-center gap-2 rounded-lg border p-3 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" /> Checking this PC…
          </p>
        ) : results?.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            All detected folders already have the newest available JellyJar version.
          </p>
        ) : results ? (
          <ul className="space-y-2 text-sm">
            {results.map((r) => (
              <li key={r.folder} className="flex gap-2 rounded-lg border p-3">
                {r.ok ? (
                  <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-success" />
                ) : (
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-destructive" />
                )}
                <span className="min-w-0">
                  <span className="block break-all font-medium">{r.folder}</span>
                  {r.ok
                    ? r.from === r.version
                      ? `v${r.version}, with the current settings`
                      : `v${r.from} → v${r.version}`
                    : r.error}
                </span>
              </li>
            ))}
          </ul>
        ) : needsBridge ? (
          <div className="space-y-2 text-sm">
            <p className="flex gap-2 rounded-lg border border-amber-400/60 bg-amber-50 p-3 text-amber-900 dark:bg-amber-950/40 dark:text-amber-200">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              <span>
                {pc.state === "missing" &&
                  "The Bridge did not answer on this PC. If Chrome asks to access other apps or the local network, press Allow, then Check again."}
                {pc.state === "old" &&
                  "The Bridge on this PC is an old version that can't update JellyJar."}
                {pc.state === "ready" &&
                  "The Bridge doesn't know a JellyJar folder on this PC yet."}
              </span>
            </p>
            <h3 className="font-medium">Do this once on this PC</h3>
            <ol className="list-decimal space-y-1 pl-5 text-muted-foreground">
              {INSTALL_STEPS.map((step) => (
                <li key={step}>{step}</li>
              ))}
            </ol>
          </div>
        ) : (
          <>
            <ul className="space-y-2 text-sm">
              {folders.map((f) => (
                <li key={f.folder} className="rounded-lg border p-3">
                  <span className="block break-all font-medium">{f.folder}</span>
                  <span className="text-muted-foreground">
                    {f.version
                      ? f.version === targetVersion
                        ? useNewerLocal
                          ? `v${f.version}`
                          : `v${f.version}. Updating refreshes its searches, keywords and profiles.`
                        : `v${f.version} → v${targetVersion ?? "unknown"}`
                      : "JellyJar is not in this folder any more. Run install.bat again."}
                  </span>
                </li>
              ))}
            </ul>
            {!storedOk && !useNewerLocal && (
              <p className="text-sm text-destructive">
                The stored JellyJar file doesn&apos;t match the version this CRM expects. Refresh
                the page, or ask an admin to upload the right zip.
              </p>
            )}
          </>
        )}

        {error && <p className="text-sm text-destructive">{error}</p>}

        {updated.length > 0 && (
          <p className="text-sm text-muted-foreground">
            {manualReload
              ? "The old version can't reload itself. This one time, press Reload on the JellyJar card at chrome://extensions in every profile. Don't press Remove."
              : "Open profiles reload within about 2 minutes, once their run ends. Then press Start again. Keep Developer mode on."}{" "}
            Profiles turn green here after their next run.
          </p>
        )}

        <DialogFooter>
          {results ? (
            <Button onClick={() => onOpenChange(false)}>Done</Button>
          ) : needsBridge || loadError ? (
            <>
              {needsBridge && (
                <Button variant="outline" onClick={onDownloadBridge}>
                  <Download className="mr-1.5 h-3.5 w-3.5" /> Download Bridge
                  {bridgeVersion && ` v${bridgeVersion}`}
                </Button>
              )}
              <Button
                disabled={bridge.isFetching || stored.isFetching}
                onClick={() => {
                  void bridge.refetch();
                  if (stored.isError) void stored.refetch();
                }}
              >
                Check again
              </Button>
            </>
          ) : (
            <Button onClick={() => void update()} disabled={!canUpdate}>
              {updating ? (
                <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
              ) : (
                <RefreshCw className="mr-1.5 h-3.5 w-3.5" />
              )}
              Update this PC
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
