import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { toast } from "sonner";
import { useAuth } from "@/hooks/use-auth";
import { friendlyError } from "@/lib/error-messages";
import {
  getDirectoryPerson,
  getDirectorySummary,
  removeDirectoryPerson,
  searchDirectory,
} from "@/lib/people-directory.functions";
import {
  canUseDirectory,
  type DirectoryFilters,
  type DirectoryPersonKey,
} from "@/lib/people-directory-search";

const KEY = "people-directory";

export function useDirectorySummary() {
  const request = useServerFn(getDirectorySummary);
  const auth = useAuth();
  return useQuery({
    queryKey: [KEY, auth.user?.id, "summary"],
    queryFn: () => request(),
    enabled: canUseDirectory(auth.primaryRole),
    staleTime: 5 * 60_000,
    retry: 1,
  });
}

/** Each search is written to Activity, so it never repeats by itself. */
const ONCE = { staleTime: 5 * 60_000, refetchOnWindowFocus: false, retry: false } as const;

export function useDirectorySearch(filters: DirectoryFilters | null, page: number) {
  const request = useServerFn(searchDirectory);
  const auth = useAuth();
  return useQuery({
    queryKey: [KEY, auth.user?.id, "search", filters, page],
    queryFn: () => request({ data: { filters: filters!, page } }),
    enabled: !!filters && canUseDirectory(auth.primaryRole),
    placeholderData: keepPreviousData,
    ...ONCE,
  });
}

export function useDirectoryPerson(key: DirectoryPersonKey | null) {
  const request = useServerFn(getDirectoryPerson);
  const auth = useAuth();
  return useQuery({
    queryKey: [KEY, auth.user?.id, "person", key],
    queryFn: () => request({ data: key! }),
    enabled: !!key && canUseDirectory(auth.primaryRole),
    ...ONCE,
  });
}

export function useRemoveDirectoryPerson(onRemoved: () => void) {
  const request = useServerFn(removeDirectoryPerson);
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (key: DirectoryPersonKey) => request({ data: key }),
    onSuccess: ({ removed }) => {
      if (removed) toast.success("Person removed from the People Directory.");
      else toast.info("This person was already removed.");
      onRemoved();
      void qc.invalidateQueries({ queryKey: [KEY] });
    },
    onError: (error) => toast.error(friendlyError(error)),
  });
}
