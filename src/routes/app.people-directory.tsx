import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
import { Loader2, Search } from "lucide-react";
import { PageBody, PageHeader, RoleGate } from "@/components/page";
import { PersonSheet } from "@/components/people-directory/person-sheet";
import { RouteSkeleton } from "@/components/route-skeleton";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { useAuth } from "@/hooks/use-auth";
import { useDirectorySearch, useDirectorySummary } from "@/hooks/use-people-directory";
import { friendlyError } from "@/lib/error-messages";
import {
  canShowAllPeople,
  canUseDirectory,
  directoryPages,
  DIRECTORY_MAX_PAGES,
  DIRECTORY_PAGE_SIZE,
  DIRECTORY_ROLES,
  type DirectoryFilters,
  type DirectoryRow,
  type DirectorySort,
  parseDirectorySearch,
} from "@/lib/people-directory-search";
import { formatPKT } from "@/lib/timezone";

export const Route = createFileRoute("/app/people-directory")({
  head: () => ({ meta: [{ title: "People Directory · JellyBean" }] }),
  pendingComponent: () => <RouteSkeleton />,
  pendingMs: 200,
  component: PeopleDirectoryPage,
});

function PeopleDirectoryPage() {
  const auth = useAuth();
  return (
    <div>
      <PageHeader
        title="People Directory"
        description="People found by earlier lookups. Search here before paying for a new one."
      />
      <PageBody>
        <RoleGate allow={DIRECTORY_ROLES} current={auth.primaryRole}>
          {canUseDirectory(auth.primaryRole) && (
            <DirectoryWorkspace
              canRemove={auth.primaryRole === "admin"}
              canShowAll={canShowAllPeople(auth.primaryRole)}
            />
          )}
        </RoleGate>
      </PageBody>
    </div>
  );
}

function Tile({ label, value }: { label: string; value: number | undefined }) {
  return (
    <div className="crm-surface-card p-4">
      <div className="crm-card-label">{label}</div>
      <div className="mt-1 text-xl font-semibold tabular-nums">
        {value === undefined ? "–" : value.toLocaleString()}
      </div>
    </div>
  );
}

function Pager({
  page,
  pages,
  busy,
  onPage,
}: {
  page: number;
  pages: number;
  busy: boolean;
  onPage: (page: number) => void;
}) {
  const step = (label: string, to: number, disabled: boolean) => (
    <Button
      type="button"
      variant="outline"
      size="sm"
      disabled={disabled || busy}
      onClick={() => onPage(to)}
    >
      {label}
    </Button>
  );
  function go(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const typed = Number(new FormData(event.currentTarget).get("page"));
    if (Number.isInteger(typed) && typed >= 1 && typed <= pages) onPage(typed);
  }
  return (
    <div className="flex flex-wrap items-center gap-2">
      {step("First", 1, page <= 1)}
      {step("Previous", page - 1, page <= 1)}
      <form onSubmit={go} className="flex items-center gap-1.5">
        Page
        <Input
          key={page}
          name="page"
          type="number"
          min={1}
          max={pages}
          required
          defaultValue={page}
          aria-label={`Page number, 1 to ${pages}`}
          className="h-8 w-20 text-xs"
        />
        of {pages.toLocaleString()}
        <Button type="submit" variant="outline" size="sm" disabled={busy}>
          Go
        </Button>
      </form>
      {step("Next", page + 1, page >= pages)}
      {step("Last", pages, page >= pages)}
    </div>
  );
}

function DirectoryWorkspace({
  canRemove,
  canShowAll,
}: {
  canRemove: boolean;
  canShowAll: boolean;
}) {
  const summary = useDirectorySummary();
  const [text, setText] = useState("");
  const [state, setState] = useState("");
  const [mobile, setMobile] = useState(false);
  const [sort, setSort] = useState<DirectorySort>("newest");
  const [problem, setProblem] = useState<string | null>(null);
  const [filters, setFilters] = useState<DirectoryFilters | null>(null);
  const [page, setPage] = useState(1);
  const [open, setOpen] = useState<DirectoryRow | null>(null);
  const results = useDirectorySearch(filters, page);

  const s = summary.data;
  const total = results.data?.total ?? 0;
  const pages = directoryPages(total, filters?.all);

  function run(next: DirectoryFilters) {
    setProblem(null);
    setPage(1);
    setFilters(next);
  }

  function showAll(next: { state?: string; mobile?: boolean } = {}) {
    const inState = next.state ?? state;
    run({
      all: true,
      sort,
      ...(inState ? { state: inState } : {}),
      ...((next.mobile ?? mobile) ? { mobile: true } : {}),
    });
  }

  function submit(event: React.FormEvent) {
    event.preventDefault();
    const parsed = parseDirectorySearch(text, { state, mobile });
    if (typeof parsed === "string") {
      setProblem(canShowAll ? `${parsed} Or press Show all to see everyone.` : parsed);
      return;
    }
    run({ ...parsed, sort });
  }

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
        <Tile label="People saved" value={s?.people} />
        <Tile label="With a mobile number" value={s?.with_mobile} />
        <Tile label="Cities" value={s?.cities} />
        <Tile label="Found in the last 7 days" value={s?.found_7d} />
        <Tile label="Leads answered at no cost" value={s?.answered_free} />
      </div>
      {summary.error && (
        <p className="text-xs text-destructive">
          Could not load the totals: {friendlyError(summary.error)}
        </p>
      )}

      <form onSubmit={submit} className="crm-surface-card space-y-2 p-4">
        <div className="flex flex-wrap items-center gap-2">
          <Input
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder="Name, city or full phone number"
            aria-label="Name, city or full phone number"
            aria-describedby="directory-help"
            aria-invalid={!!problem}
            autoComplete="off"
            maxLength={200}
            className="min-w-[220px] flex-1"
          />
          <select
            value={state}
            onChange={(e) => {
              setState(e.target.value);
              if (filters?.all) showAll({ state: e.target.value });
            }}
            aria-label="State"
            className="h-9 rounded-md border border-input bg-background px-2 text-sm"
          >
            <option value="">All states</option>
            {s?.states.map((code) => (
              <option key={code} value={code}>
                {code}
              </option>
            ))}
          </select>
          <label className="flex items-center gap-2 text-sm">
            <Checkbox
              checked={mobile}
              onCheckedChange={(v) => {
                setMobile(v === true);
                if (filters?.all) showAll({ mobile: v === true });
              }}
            />
            Has mobile
          </label>
          <select
            value={sort}
            onChange={(e) => {
              const next: DirectorySort = e.target.value === "name" ? "name" : "newest";
              setSort(next);
              if (filters) run({ ...filters, sort: next });
            }}
            aria-label="Sort by"
            className="h-9 rounded-md border border-input bg-background px-2 text-sm"
          >
            <option value="newest">Newest first</option>
            <option value="name">Name A–Z</option>
          </select>
          <Button type="submit" disabled={results.isFetching}>
            {results.isFetching ? (
              <Loader2 className="mr-1.5 h-4 w-4 animate-spin" aria-hidden />
            ) : (
              <Search className="mr-1.5 h-4 w-4" aria-hidden />
            )}
            Search
          </Button>
          {canShowAll && (
            <Button
              type="button"
              variant="outline"
              disabled={results.isFetching}
              onClick={() => {
                setText("");
                showAll();
              }}
            >
              Show all
            </Button>
          )}
        </div>
        <p id="directory-help" className="text-xs text-muted-foreground">
          Examples: Ann Smith · Ann Smith, Dallas, TX · Dallas, TX · (512) 555-0100. Searches are
          recorded in Activity.
        </p>
        {problem && (
          <p role="alert" className="text-xs text-destructive">
            {problem}
          </p>
        )}
      </form>

      {results.error ? (
        <p role="alert" className="text-sm text-destructive">
          {friendlyError(results.error)}
        </p>
      ) : !filters ? null : !results.data ? (
        <div className="flex justify-center p-10" role="status" aria-label="Searching">
          <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
        </div>
      ) : total === 0 ? (
        <div className="crm-surface-card p-10 text-center text-sm text-muted-foreground">
          {filters.all
            ? "No saved person matches these filters."
            : "No saved person matches. Check the spelling, or use Look up on the lead."}
        </div>
      ) : (
        <div className="crm-surface-card overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="bg-muted/20 text-xs text-muted-foreground">
              <tr>
                <th className="px-3 py-2 text-left font-medium">Name</th>
                <th className="px-3 py-2 text-left font-medium">Age</th>
                <th className="px-3 py-2 text-left font-medium">Lives in</th>
                <th className="px-3 py-2 text-left font-medium">Numbers</th>
                <th className="px-3 py-2 text-left font-medium">Found</th>
              </tr>
            </thead>
            <tbody className={results.isPlaceholderData ? "opacity-50" : undefined}>
              {results.data.people.map((p) => (
                <tr
                  key={`${p.name_key}|${p.place_key}|${p.person_key}`}
                  className="border-t border-border align-top"
                >
                  <td className="px-3 py-2">
                    <button
                      type="button"
                      className="text-left font-medium text-primary hover:underline"
                      onClick={() => setOpen(p)}
                    >
                      {p.name}
                    </button>
                  </td>
                  <td className="px-3 py-2 tabular-nums">{p.age ?? "–"}</td>
                  <td className="px-3 py-2">{p.place ?? "–"}</td>
                  <td className="px-3 py-2">
                    {p.phones.slice(0, 2).map((ph) => (
                      <div key={ph.digits} className="whitespace-nowrap tabular-nums">
                        {ph.formatted}
                        {ph.kind && (
                          <span className="ml-1.5 text-xs text-muted-foreground">{ph.kind}</span>
                        )}
                      </div>
                    ))}
                    {p.phones.length > 2 && (
                      <div className="text-xs text-muted-foreground">
                        +{p.phones.length - 2} more
                      </div>
                    )}
                  </td>
                  <td className="whitespace-nowrap px-3 py-2 text-xs text-muted-foreground">
                    {formatPKT(p.found_at)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border px-3 py-2 text-xs text-muted-foreground">
            <span>
              {total.toLocaleString()} {total === 1 ? "person" : "people"}
              {!filters.all &&
                total > DIRECTORY_MAX_PAGES * DIRECTORY_PAGE_SIZE &&
                ` · showing the first ${DIRECTORY_MAX_PAGES * DIRECTORY_PAGE_SIZE}, add a city or state`}
            </span>
            {pages > 1 && (
              <Pager page={page} pages={pages} busy={results.isFetching} onPage={setPage} />
            )}
          </div>
        </div>
      )}

      <PersonSheet row={open} canRemove={canRemove} onClose={() => setOpen(null)} />
    </div>
  );
}
