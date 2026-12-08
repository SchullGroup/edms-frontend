import { useCallback, useRef, useState } from 'react';
import { useQuery, useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  documentsService,
  DocumentFilters,
  DocumentStatsParams,
  AccessRequestInboxFilters,
  type MetadataBatchItem,
} from '@/apis/services/documents.service';
import {
  CreateVersionRequest,
  Document,
  DocumentAccessKind,
  DocumentSummary,
  DocumentMetadataValueInput,
} from '@/types/models';
import { ACCESS_KIND_LABEL } from '@/constants/documentLevels';
import { useUIStore } from '@/store/useUIStore';
import { fetchAllPages } from '@/apis/utils/fetchAllPages';
import { downloadFileName, FileFetchError, filesService } from '@/apis/services/files.service';

export const documentKeys = {
  all: ['documents'] as const,
  lists: () => [...documentKeys.all, 'list'] as const,
  list: (filters: DocumentFilters) => [...documentKeys.lists(), filters] as const,
  details: () => [...documentKeys.all, 'detail'] as const,
  detail: (id: string) => [...documentKeys.details(), id] as const,
  metadata: (id: string) => [...documentKeys.detail(id), 'metadata'] as const,
  versions: (id: string) => [...documentKeys.detail(id), 'versions'] as const,
  /** Under `detail`, so every edit, metadata save, upload and restore refreshes it. */
  history: (id: string) => [...documentKeys.detail(id), 'history'] as const,
  /** Outside `documents` on purpose: each fetch is audited, so broad
   *  `['documents']` or detail invalidations must not refetch it. */
  summary: (id: string) => ['document-summary', id] as const,
  accessRequests: (id: string) => [...documentKeys.detail(id), 'access-requests'] as const,
};

export const accessRequestInboxKeys = {
  all: ['access-requests', 'inbox'] as const,
  list: (filters: AccessRequestInboxFilters) => [...accessRequestInboxKeys.all, filters] as const,
};

export function useDocuments(filters: DocumentFilters = {}, options?: { enabled?: boolean }) {
  return useQuery({
    queryKey: documentKeys.list(filters),
    queryFn: () => documentsService.getAll(filters),
    enabled: options?.enabled ?? true,
  });
}

/**
 * Walks every page of `GET /documents` for the given filter. The management
 * dashboards used to lean on this for org-wide totals — they now read
 * `GET /documents/stats` instead (see DRIFT-07). What's left needs the raw
 * rows themselves, not just counts: listing every document in one cabinet
 * for a folder-assignment UI (`admin/cabinets`, `staff/cabinets`), where
 * there's no aggregation endpoint that would do instead.
 *
 * `enabled` defaults to true so existing unconditional callers are unaffected
 * — pass `false` explicitly for a caller that only wants this scoped to a
 * cabinet/folder once one is selected, rather than walking every document in
 * the tenant while nothing is selected yet.
 */
export function useAllDocuments(
  filters: Omit<DocumentFilters, 'page' | 'limit'> = {},
  options?: { enabled?: boolean },
) {
  return useQuery({
    queryKey: [...documentKeys.list(filters), 'all'],
    queryFn: () => fetchAllPages(documentsService.getAll, filters),
    enabled: options?.enabled ?? true,
  });
}

/** Server-computed document count aggregates (`GET /documents/stats`) —
 *  one GROUP BY instead of walking every document client-side. */
export function useDocumentStats(
  params?: DocumentStatsParams,
  options?: { enabled?: boolean },
) {
  return useQuery({
    queryKey: [...documentKeys.all, 'stats', params ?? {}],
    queryFn: () => documentsService.getStats(params),
    enabled: options?.enabled ?? true,
    staleTime: 60_000,
  });
}

export function useDocumentSearch(query: string, filters: DocumentFilters = {}) {
  return useQuery({
    queryKey: ['documents', 'search', query, filters],
    queryFn: () => documentsService.search(query, filters),
    enabled: !!query,
  });
}

export function useDocument(id: string) {
  return useQuery({
    queryKey: documentKeys.detail(id),
    queryFn: () => documentsService.getById(id),
    enabled: !!id,
  });
}

export function useDocumentMetadata(id: string) {
  return useQuery({
    queryKey: documentKeys.metadata(id),
    queryFn: () => documentsService.getMetadata(id),
    enabled: !!id,
  });
}

export function useDocumentVersions(id: string) {
  return useQuery({
    queryKey: documentKeys.versions(id),
    queryFn: () => documentsService.getVersions(id),
    enabled: !!id,
  });
}

const HISTORY_PAGE_SIZE = 20;

/** The document's change history, a page at a time ("Load more"). */
export function useDocumentHistory(id: string) {
  return useInfiniteQuery({
    queryKey: documentKeys.history(id),
    queryFn: ({ pageParam }) =>
      documentsService.getHistory(id, { page: pageParam, limit: HISTORY_PAGE_SIZE }),
    initialPageParam: 1,
    getNextPageParam: (last) =>
      last.pagination.page < last.pagination.totalPages ? last.pagination.page + 1 : undefined,
    enabled: !!id,
  });
}

const SUMMARY_POLL_MS = 10_000;
/** Each fetch writes an audit row, so polling stops after a minute. */
const SUMMARY_POLL_WINDOW_MS = 60_000;

/** The current version's AI summary, read from the document until the user asks for one.
 *  `GET …/summary` queues a missing summary itself, so it's only polled after a request. */
export function useDocumentSummary(id: string) {
  const queryClient = useQueryClient();
  const pollStart = useRef<{ versionId: string; at: number } | null>(null);
  const doc = useDocument(id);
  // The summary cache is only ever filled by a request the user made.
  const [requestedId, setRequestedId] = useState<string | null>(null);
  const requested =
    requestedId === id || queryClient.getQueryData(documentKeys.summary(id)) !== undefined;
  const query = useQuery({
    queryKey: documentKeys.summary(id),
    queryFn: () => documentsService.getSummary(id),
    enabled: !!id && requested,
    retry: false,
    refetchInterval: (q) => {
      const data = q.state.data;
      const inProgress =
        !!data &&
        (data.summaryStatus === 'pending' || data.summaryStatus === 'processing') &&
        data.ocrStatus !== 'failed';
      if (!data || !inProgress) return false;
      if (pollStart.current?.versionId !== data.versionId) {
        pollStart.current = { versionId: data.versionId, at: Date.now() };
      }
      return Date.now() - pollStart.current.at < SUMMARY_POLL_WINDOW_MS ? SUMMARY_POLL_MS : false;
    },
  });
  const { refetch } = query;
  const { refetch: refetchDocument } = doc;
  const checkAgain = useCallback(() => {
    pollStart.current = null;
    return requested ? refetch() : refetchDocument();
  }, [requested, refetch, refetchDocument]);

  const request = useMutation({
    mutationFn: () => documentsService.requestSummary(id),
    onMutate: () => {
      pollStart.current = null;
    },
    onSuccess: (data) => {
      queryClient.setQueryData(documentKeys.summary(id), data);
      setRequestedId(id);
    },
    onError: (err: any) => {
      const code = err?.response?.data?.code;
      // One already running, or OCR still going: show and poll that instead of an error.
      if (code === 'SUMMARY_IN_PROGRESS') {
        setRequestedId(id);
        if (requested) refetch();
      } else if (code === 'OCR_IN_PROGRESS') {
        refetchDocument();
      }
    },
  });
  const { mutate } = request;
  const requestNew = useCallback(() => mutate(), [mutate]);

  const version = doc.data?.currentVersion;
  const fromDocument: DocumentSummary | undefined = version && {
    documentId: id,
    versionId: version.id,
    versionNumber: version.versionNumber,
    ocrStatus: version.ocrStatus,
    summaryStatus: version.summaryStatus ?? 'pending',
    summary: version.aiSummary ?? null,
    generatedAt: version.summaryGeneratedAt ?? null,
  };
  const source = requested ? query : doc;

  return {
    data: requested ? query.data : fromDocument,
    isLoading: source.isLoading,
    isError: source.isError,
    error: source.error,
    isFetching: source.isFetching,
    requested,
    checkAgain,
    requestNew,
    isRequesting: request.isPending,
    requestError: request.error as any,
  };
}

export function useDocumentVersion(id: string, versionId: string) {
  return useQuery({
    queryKey: [...documentKeys.versions(id), versionId],
    queryFn: () => documentsService.getVersion(id, versionId),
    enabled: !!id && !!versionId,
  });
}

export function useUpdateDocument() {
  const queryClient = useQueryClient();
  const { addToast } = useUIStore.getState();

  return useMutation({
    mutationFn: ({ id, updates }: { id: string; updates: Partial<Document> }) =>
      documentsService.update(id, updates),
    onSuccess: (data, { id }) => {
      queryClient.invalidateQueries({ queryKey: documentKeys.detail(id) });
      queryClient.invalidateQueries({ queryKey: documentKeys.lists() });
    },
    onError: (err: any) => {
      addToast(err.response?.data?.message || 'Failed to update document', 'error');
    },
  });
}

export function useCheckoutDocument() {
  const queryClient = useQueryClient();
  const { addToast } = useUIStore.getState();

  return useMutation({
    mutationFn: ({ id, expectedReturnAt }: { id: string; expectedReturnAt?: string }) =>
      documentsService.checkout(id, expectedReturnAt),
    onSuccess: (data, { id }) => {
      queryClient.invalidateQueries({ queryKey: documentKeys.detail(id) });
      queryClient.invalidateQueries({ queryKey: documentKeys.lists() });
      addToast('Document checked out successfully', 'success');
    },
    onError: (err: any) => {
      addToast(err.response?.data?.message || 'Failed to checkout document', 'error');
    },
  });
}

export function useCheckinDocument() {
  const queryClient = useQueryClient();
  const { addToast } = useUIStore.getState();

  return useMutation({
    mutationFn: (id: string) => documentsService.checkin(id),
    onSuccess: (_, id) => {
      queryClient.invalidateQueries({ queryKey: documentKeys.detail(id) });
      queryClient.invalidateQueries({ queryKey: documentKeys.lists() });
      addToast('Document checked in successfully', 'success');
    },
    onError: (err: any) => {
      addToast(err.response?.data?.message || 'Failed to checkin document', 'error');
    },
  });
}

/** Any authenticated user may request access to any document by id, one kind
 *  per call — 409 if a request of that kind is already pending. Each call gets
 *  its own toast naming the kind, so a two-kind request reports both. */
export function useRequestDocumentAccess() {
  const { addToast } = useUIStore.getState();

  return useMutation({
    mutationFn: ({
      id,
      permission,
      reason,
    }: {
      id: string;
      permission: DocumentAccessKind;
      reason?: string;
    }) => documentsService.requestAccess(id, permission, reason),
    onSuccess: (_, { permission }) => {
      addToast(`Requested: ${ACCESS_KIND_LABEL[permission]}`, 'success');
    },
    onError: (err: any, { permission }) => {
      const label = ACCESS_KIND_LABEL[permission];
      if (err.response?.status === 409) {
        addToast(`Already pending: ${label}. It's waiting to be reviewed.`, 'info');
        return;
      }
      addToast(
        `Couldn't request “${label}”: ${err.response?.data?.message || 'something went wrong'}`,
        'error',
      );
    },
  });
}

export function useDocumentAccessRequests(id?: string) {
  return useQuery({
    queryKey: documentKeys.accessRequests(id || ''),
    queryFn: () => documentsService.getAccessRequests(id as string),
    enabled: !!id,
  });
}

/** Access-request inbox across every document; needs `document_access_request:view`. */
export function useAccessRequestsInbox(
  filters: AccessRequestInboxFilters = {},
  options?: { enabled?: boolean },
) {
  return useQuery({
    queryKey: accessRequestInboxKeys.list(filters),
    queryFn: () => documentsService.getAccessRequestsInbox(filters),
    enabled: options?.enabled ?? true,
  });
}

export function useGrantAccessRequest() {
  const queryClient = useQueryClient();
  const { addToast } = useUIStore.getState();

  return useMutation({
    mutationFn: ({ id, requestId }: { id: string; requestId: string }) =>
      documentsService.grantAccessRequest(id, requestId),
    onSuccess: (_, { id }) => {
      queryClient.invalidateQueries({ queryKey: documentKeys.accessRequests(id) });
      queryClient.invalidateQueries({ queryKey: accessRequestInboxKeys.all });
      addToast('Access granted', 'success');
    },
    onError: (err: any) => {
      addToast(err.response?.data?.message || 'Failed to grant access', 'error');
    },
  });
}

export function useDenyAccessRequest() {
  const queryClient = useQueryClient();
  const { addToast } = useUIStore.getState();

  return useMutation({
    mutationFn: ({ id, requestId }: { id: string; requestId: string }) =>
      documentsService.denyAccessRequest(id, requestId),
    onSuccess: (_, { id }) => {
      queryClient.invalidateQueries({ queryKey: documentKeys.accessRequests(id) });
      queryClient.invalidateQueries({ queryKey: accessRequestInboxKeys.all });
      addToast('Access request denied', 'info');
    },
    onError: (err: any) => {
      addToast(err.response?.data?.message || 'Failed to deny access request', 'error');
    },
  });
}

export function useRevokeAccessGrant() {
  const queryClient = useQueryClient();
  const { addToast } = useUIStore.getState();

  return useMutation({
    mutationFn: ({
      id,
      userId,
      permission,
    }: {
      id: string;
      userId: string;
      permission: DocumentAccessKind;
    }) => documentsService.revokeAccessGrant(id, userId, permission),
    onSuccess: (_, { id }) => {
      queryClient.invalidateQueries({ queryKey: documentKeys.accessRequests(id) });
      queryClient.invalidateQueries({ queryKey: accessRequestInboxKeys.all });
      addToast('Access revoked', 'success');
    },
    onError: (err: any) => {
      if (err.response?.status === 404) {
        addToast('This access was already revoked', 'info');
        return;
      }
      addToast(err.response?.data?.message || 'Failed to revoke access', 'error');
    },
  });
}

export function useArchiveDocument() {
  const queryClient = useQueryClient();
  const { addToast } = useUIStore.getState();

  return useMutation({
    mutationFn: (id: string) => documentsService.archive(id),
    onSuccess: (_, id) => {
      queryClient.invalidateQueries({ queryKey: documentKeys.detail(id) });
      queryClient.invalidateQueries({ queryKey: documentKeys.lists() });
      addToast('Document archived', 'info');
    },
    onError: (err: any) => {
      addToast(err.response?.data?.message || 'Failed to archive document', 'error');
    },
  });
}

export function useUpdateDocumentMetadata() {
  const queryClient = useQueryClient();
  const { addToast } = useUIStore.getState();

  return useMutation({
    mutationFn: ({ id, values }: { id: string; values: DocumentMetadataValueInput[] }) =>
      documentsService.updateMetadata(id, values),
    onSuccess: (_, { id }) => {
      queryClient.invalidateQueries({ queryKey: documentKeys.metadata(id) });
      queryClient.invalidateQueries({ queryKey: documentKeys.detail(id) });
      addToast('Filing details saved', 'success');
    },
    onError: (err: any) => {
      addToast(err.response?.data?.message || 'Failed to save filing details', 'error');
    },
  });
}

/** The API's cap on one `PUT /documents/metadata/batch`. */
export const METADATA_BATCH_SIZE = 50;

/**
 * Mass indexing in sequential batches of 50. Each batch is all-or-nothing; a failure stops
 * the run and reports the documents already saved, so the caller can keep the rest.
 */
export function useUpdateMetadataBatch() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async ({
      items,
      onProgress,
    }: {
      items: MetadataBatchItem[];
      onProgress?: (saved: number) => void;
    }) => {
      const saved: string[] = [];
      try {
        for (let i = 0; i < items.length; i += METADATA_BATCH_SIZE) {
          const chunk = items.slice(i, i + METADATA_BATCH_SIZE);
          await documentsService.updateMetadataBatch(chunk);
          saved.push(...chunk.map((item) => item.documentId));
          onProgress?.(saved.length);
        }
      } catch (error) {
        throw new MetadataBatchError(saved, error);
      } finally {
        saved.forEach((id) => queryClient.invalidateQueries({ queryKey: documentKeys.detail(id) }));
        if (saved.length) queryClient.invalidateQueries({ queryKey: documentKeys.lists() });
      }
      return saved;
    },
  });
}

/** A failed mass-indexing run: `saved` made it in earlier batches, `cause` is the API error. */
export class MetadataBatchError extends Error {
  constructor(
    public saved: string[],
    public cause: unknown,
  ) {
    super((cause as any)?.response?.data?.message || 'Failed to save filing details');
  }
}

export function useAddDocumentVersion() {
  const queryClient = useQueryClient();
  const { addToast } = useUIStore.getState();

  return useMutation({
    mutationFn: ({ id, data }: { id: string; data: CreateVersionRequest }) =>
      documentsService.addVersion(id, data),
    onSuccess: (_, { id }) => {
      queryClient.invalidateQueries({ queryKey: documentKeys.versions(id) });
      queryClient.invalidateQueries({ queryKey: documentKeys.summary(id) });
      queryClient.invalidateQueries({ queryKey: documentKeys.detail(id) });
      // A new version resolves any pending `request_changes` revision on this
      // document, which shows on the task (`pendingDocumentRevisions`).
      queryClient.invalidateQueries({ queryKey: ['tasks'] });
      addToast('New version uploaded', 'success');
    },
    onError: (err: any) => {
      addToast(err.response?.data?.message || 'Failed to add version', 'error');
    },
  });
}

/** Toast text for a failed save; 415 means the type can't be watermarked, so only the original exists. */
function downloadErrorMessage(err: any, verb: 'download' | 'export') {
  const status = err.response?.status ?? err.status;
  if (status === 403) return `You don't have permission to ${verb} this document`;
  if (status === 415) return 'Only the original of this file type can be downloaded';
  return err.response?.data?.message || err.message || `Failed to ${verb} the file`;
}

/**
 * Saves a version from the link the backend issued this viewer: `downloadUrl` (watermarked) or,
 * with `original`, `originalUrl`. Links last 15 min, so they come fresh from the unaudited version list.
 */
export function useDownloadDocumentVersion() {
  const { addToast } = useUIStore.getState();

  return useMutation({
    mutationFn: async ({
      id,
      versionId,
      title,
      original = false,
    }: {
      id: string;
      versionId: string;
      title: string;
      original?: boolean;
    }) => {
      const version = (await documentsService.getVersions(id)).find((v) => v.id === versionId);
      if (!version) throw new FileFetchError('This version no longer exists', 404);
      const link = original ? version.originalUrl : version.downloadUrl;
      if (!link) throw new FileFetchError('Not permitted', 403);
      const name = downloadFileName(
        `${title} v${version.versionNumber}${original ? ' original' : ''}`,
        version.mimeType,
      );
      await filesService.save(link, name);
    },
    onError: (err: any) => addToast(downloadErrorMessage(err, 'download'), 'error'),
  });
}

/** `GET /documents/:id/print` — the permission check and audit entry that must
 *  succeed before the viewer prints. Resolves false (after a toast) if refused. */
export function usePrintDocument() {
  const { addToast } = useUIStore.getState();

  return useMutation({
    mutationFn: (id: string) => documentsService.printDocument(id),
    onError: (err: any) => {
      addToast(
        err.response?.status === 403
          ? "You don't have permission to print this document"
          : err.response?.data?.message || 'Failed to prepare the document for printing',
        'error',
      );
    },
  });
}

/** `GET /documents/:id/export` checks `document:export`, audits `document.exported`, and returns a
 *  `downloadUrl` the files service accepts on `document:export` alone. */
export function useExportDocument() {
  const { addToast } = useUIStore.getState();

  return useMutation({
    mutationFn: async ({ id }: { id: string }) => {
      const doc = await documentsService.exportDocument(id);
      const link = doc.currentVersion?.downloadUrl;
      if (!link) throw new FileFetchError('This document has no file to export');
      await filesService.save(link, downloadFileName(doc.title, doc.currentVersion?.mimeType ?? ''));
    },
    onError: (err: any) => addToast(downloadErrorMessage(err, 'export'), 'error'),
  });
}

export function useRestoreDocumentVersion() {
  const queryClient = useQueryClient();
  const { addToast } = useUIStore.getState();

  return useMutation({
    mutationFn: ({ id, versionId }: { id: string; versionId: string }) =>
      documentsService.restoreVersion(id, versionId),
    onSuccess: (_, { id }) => {
      queryClient.invalidateQueries({ queryKey: documentKeys.versions(id) });
      queryClient.invalidateQueries({ queryKey: documentKeys.summary(id) });
      queryClient.invalidateQueries({ queryKey: documentKeys.detail(id) });
      addToast('Version restored', 'success');
    },
    onError: (err: any) => {
      addToast(err.response?.data?.message || 'Failed to restore version', 'error');
    },
  });
}
