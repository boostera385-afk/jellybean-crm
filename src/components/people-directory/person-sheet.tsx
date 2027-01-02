// One saved person in full: numbers with what CS said about them, contact details,
// and a link to check them by eye. Admins can remove the person.
import { useState } from "react";
import { Copy, ExternalLink, Loader2, Trash2 } from "lucide-react";
import { toast } from "sonner";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { useDirectoryPerson, useRemoveDirectoryPerson } from "@/hooks/use-people-directory";
import { friendlyError } from "@/lib/error-messages";
import { type DirectoryRow, phoneKind, SOURCE_LABELS } from "@/lib/people-directory-search";
import { buildPeopleLookupUrl } from "@/lib/people-lookup";
import { formatPKT } from "@/lib/timezone";

async function copyText(value: string) {
  try {
    await navigator.clipboard.writeText(value);
    toast.success("Copied.");
  } catch {
    toast.error("Could not copy. Select the number and copy it by hand.");
  }
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section>
      <h3 className="crm-card-label mb-1.5">{title}</h3>
      {children}
    </section>
  );
}

export function PersonSheet({
  row,
  canRemove,
  onClose,
}: {
  row: DirectoryRow | null;
  canRemove: boolean;
  onClose: () => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const key = row && {
    name_key: row.name_key,
    place_key: row.place_key,
    person_key: row.person_key,
  };
  const query = useDirectoryPerson(key);
  const remove = useRemoveDirectoryPerson(() => {
    setConfirming(false);
    onClose();
  });
  const person = query.data?.person;
  const verdicts = query.data?.verdicts ?? {};
  const searchUrl = row && buildPeopleLookupUrl({ name: row.name, neighborhood: row.place });
  const link = person?.url ?? searchUrl;

  return (
    <Sheet open={!!row} onOpenChange={(open) => !open && onClose()}>
      <SheetContent className="w-full overflow-y-auto sm:max-w-md">
        <SheetHeader>
          <SheetTitle>{row?.name}</SheetTitle>
          <SheetDescription>
            {[row?.age ? `Age ${row.age}` : null, row?.place].filter(Boolean).join(" · ")}
          </SheetDescription>
        </SheetHeader>

        {query.isLoading ? (
          <div className="flex justify-center p-10" role="status" aria-label="Loading person">
            <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
          </div>
        ) : query.error ? (
          <p className="mt-4 text-sm text-destructive">{friendlyError(query.error)}</p>
        ) : !person ? (
          <p className="mt-4 text-sm text-muted-foreground">This person is no longer saved.</p>
        ) : (
          <div className="mt-5 space-y-5 text-sm">
            <Section title="Phone numbers">
              <ul className="space-y-1.5">
                {person.phones.map((p) => (
                  <li key={p.digits} className="flex items-center gap-2">
                    <span className="tabular-nums">{p.formatted}</span>
                    <span className="text-xs text-muted-foreground">{phoneKind(p.kind)}</span>
                    {verdicts[p.digits] === "verified" && (
                      <span
                        className="rounded bg-success/15 px-1.5 py-0.5 text-[10.5px] font-medium text-success"
                        title="CS reached a customer on this number before"
                      >
                        Verified
                      </span>
                    )}
                    {verdicts[p.digits] === "blocked" && (
                      <span
                        className="rounded bg-destructive/10 px-1.5 py-0.5 text-[10.5px] font-medium text-destructive"
                        title="CS marked this number wrong or undeliverable before"
                      >
                        CS: bad number
                      </span>
                    )}
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="ml-auto h-7 px-2"
                      aria-label={`Copy ${p.formatted}`}
                      onClick={() => void copyText(p.formatted)}
                    >
                      <Copy className="h-3.5 w-3.5" aria-hidden />
                    </Button>
                  </li>
                ))}
              </ul>
            </Section>

            {query.data!.other_places.length > 0 && (
              <Section title="Also saved in">
                <p>{query.data!.other_places.join(" · ")}</p>
              </Section>
            )}

            {person.addresses.length > 0 && (
              <Section title="Addresses">
                <ul className="space-y-1">
                  {person.addresses.map((a) => (
                    <li key={a}>{a}</li>
                  ))}
                </ul>
              </Section>
            )}

            {query.data!.customer_addresses.length > 0 && (
              <Section title="Address in Marshmallow">
                <ul className="space-y-1">
                  {query.data!.customer_addresses.map((a) => (
                    <li key={a}>{a}</li>
                  ))}
                </ul>
              </Section>
            )}

            {person.emails.length > 0 && (
              <Section title="Emails">
                <ul className="space-y-1 break-all">
                  {person.emails.map((e) => (
                    <li key={e}>{e}</li>
                  ))}
                </ul>
              </Section>
            )}

            {link && (
              <a
                href={link}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 text-primary hover:underline"
              >
                {person.url ? "Open profile" : "Search on TruePeopleSearch"}
                <ExternalLink className="h-3.5 w-3.5" aria-hidden />
              </a>
            )}

            <p className="text-xs text-muted-foreground">
              {SOURCE_LABELS[query.data!.source]}, {formatPKT(query.data!.found_at)}. It can be a
              different person with the same name, so check before using a number.
            </p>

            {canRemove && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="text-destructive"
                onClick={() => setConfirming(true)}
              >
                <Trash2 className="mr-1.5 h-3.5 w-3.5" aria-hidden /> Remove person
              </Button>
            )}
          </div>
        )}

        <AlertDialog open={confirming} onOpenChange={setConfirming}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Remove {row?.name}?</AlertDialogTitle>
              <AlertDialogDescription>
                They are deleted from the People Directory and from saved searches, and the
                directory will not save them again. Their leads stay in the CRM. This can&apos;t be
                undone.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Cancel</AlertDialogCancel>
              <AlertDialogAction
                disabled={remove.isPending}
                onClick={(event) => {
                  event.preventDefault();
                  if (key) remove.mutate(key);
                }}
              >
                {remove.isPending ? "Removing…" : "Remove person"}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </SheetContent>
    </Sheet>
  );
}
