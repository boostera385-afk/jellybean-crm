import { useQuery } from "@tanstack/react-query";
import { Download } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useBridgeDownload } from "@/hooks/use-auto-run";
import { downloadBlob } from "@/lib/crm-lite";
import { getBridgePc } from "@/lib/incogniton";

export function BridgeDownloadDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const download = useBridgeDownload(open);
  const local = useQuery({
    queryKey: ["this_pc_bridge"],
    queryFn: getBridgePc,
    enabled: open,
    refetchInterval: 10_000,
    retry: false,
  });
  const file = download.data;
  const installed = typeof local.data === "object" ? local.data.bridge : null;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Download Incogniton Bridge</DialogTitle>
          <DialogDescription>
            Open the ZIP and run install.bat on the PC that runs profiles.
          </DialogDescription>
        </DialogHeader>
        <dl className="grid grid-cols-2 gap-3 rounded-lg border p-3 text-sm" aria-live="polite">
          <dt className="text-muted-foreground">Download version</dt>
          <dd className="font-medium">
            {download.isError ? "Unavailable" : file ? `v${file.version}` : "Checking…"}
          </dd>
          <dt className="text-muted-foreground">Installed on this PC</dt>
          <dd className="font-medium">
            {installed ? `v${installed}` : local.isPending ? "Checking…" : "Version unavailable"}
          </dd>
        </dl>
        {download.isError && (
          <p role="alert" className="text-sm text-destructive">
            {download.error.message}
          </p>
        )}
        <DialogFooter>
          {download.isError ? (
            <Button variant="outline" onClick={() => void download.refetch()}>
              Try again
            </Button>
          ) : (
            <Button
              disabled={!file}
              onClick={() =>
                file && downloadBlob(`incogniton-bridge-${file.version}.zip`, file.blob)
              }
            >
              <Download className="h-4 w-4" /> Download{file && ` v${file.version}`}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
