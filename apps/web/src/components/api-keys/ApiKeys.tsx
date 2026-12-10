'use client';

import Link from 'next/link';
import { type Preloaded, useAction, usePreloadedQuery, useMutation, useQuery } from 'convex/react';
import { KeyRound } from 'lucide-react';
import { api } from '@trace-flow/convex/_generated/api';
import {
  apiKeyPermissions,
  hasApiKeyPermission,
  type ApiKeyPermission,
} from '@trace-flow/convex/apiKeyPermissions';
import { useEffect, useMemo, useState } from 'react';
import type { Id } from '@trace-flow/convex/_generated/dataModel';
import { CopyCodeButton } from '@/components/docs/CopyCodeButton';
import { ConfirmDialog } from '@/components/shared/ConfirmDialog';
import { PageToolbar } from '@/components/shared/PageToolbar';
import { ApiKeyQuickStart } from '@/components/onboarding/ApiKeyQuickStart';
import { SetupCallout } from '@/components/onboarding/SetupCallout';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { useDefaultApiKey } from '@/hooks/useDefaultApiKey';
import { formatApiKeyPrefix } from '@/hooks/useDefaultApiKey.shared';
import { ApiKeyAccessFields } from './ApiKeyAccessFields';
import { ApiKeyAccessBadges } from './ApiKeyAccessBadges';

export default function ApiKeys({
  preloadedApiKeys,
}: {
  preloadedApiKeys: Preloaded<typeof api.apiKeys.list>;
}) {
  const sessionContext = useQuery(api.app.sessionContext);
  const apiKeys = usePreloadedQuery(preloadedApiKeys);
  // Sort inline — the hook's sortedApiKeys loses Id<"apiKeys"> because
  // Convex codegen types the list return as `any`, collapsing the generic.
  const sortedApiKeys = useMemo(
    () =>
      [...apiKeys].sort((a, b) => {
        const nameA = a.name ?? '';
        const nameB = b.name ?? '';
        if (nameA !== nameB) {
          if (!nameA) return 1;
          if (!nameB) return -1;
          return nameA.localeCompare(nameB);
        }
        return a._creationTime - b._creationTime;
      }),
    [apiKeys],
  );
  const { createdDefaultKey, clearCreatedDefaultKey, isCreatingDefaultKey, defaultKeyError } =
    useDefaultApiKey(apiKeys, Boolean(sessionContext?.user));
  const createApiKey = useAction(api.apiKeys.createKey);
  const updateApiKey = useMutation(api.apiKeys.update);
  const deleteApiKey = useMutation(api.apiKeys.remove);

  const [isCreating, setIsCreating] = useState(false);
  const [showCreateDialog, setShowCreateDialog] = useState(false);
  const [newKeyName, setNewKeyName] = useState('');
  const [newKeyPermissions, setNewKeyPermissions] = useState<ApiKeyPermission[]>(['ingest']);
  const [editingKey, setEditingKey] = useState<{
    id: Id<'apiKeys'>;
    name: string;
    expiresAt: number;
    permissions: readonly ApiKeyPermission[];
  } | null>(null);
  const [isUpdating, setIsUpdating] = useState(false);
  const [newlyCreatedKey, setNewlyCreatedKey] = useState<{
    id: Id<'apiKeys'>;
    key: string;
    name?: string;
    permissions: readonly ApiKeyPermission[];
    seenInList: boolean;
  } | null>(null);
  const [deletingId, setDeletingId] = useState<Id<'apiKeys'> | null>(null);
  const [pendingDelete, setPendingDelete] = useState<{ id: Id<'apiKeys'>; label: string } | null>(
    null,
  );
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<{
    message: string;
    mcpReadAccess?: boolean;
  } | null>(null);

  const resetCreateDialog = (open: boolean) => {
    setShowCreateDialog(open);
    setNewKeyName('');
    setNewKeyPermissions(['ingest']);
  };

  const withGuard = async (setLoading: (v: boolean) => void, fn: () => Promise<void>) => {
    setLoading(true);
    setError(null);
    setSuccess(null);
    try {
      await fn();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Request failed');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!newlyCreatedKey) return;
    const existsInList = apiKeys.some((apiKey) => apiKey._id === newlyCreatedKey.id);
    if (existsInList && !newlyCreatedKey.seenInList) {
      setNewlyCreatedKey({ ...newlyCreatedKey, seenInList: true });
    } else if (!existsInList && newlyCreatedKey.seenInList) {
      setNewlyCreatedKey(null);
    }
  }, [apiKeys, newlyCreatedKey]);

  const handleCreateKey = () =>
    void withGuard(setIsCreating, async () => {
      const trimmedName = newKeyName.trim() || undefined;
      const selectedPermissions = [...newKeyPermissions];
      const created = await createApiKey({
        expiresAt: Date.now() + 90 * 24 * 60 * 60 * 1000,
        name: trimmedName,
        permissions: selectedPermissions,
      });
      if (created && typeof created === 'object' && 'key' in created) {
        setNewlyCreatedKey({
          id: created.id,
          key: created.key,
          name: trimmedName,
          permissions: selectedPermissions,
          seenInList: apiKeys.some((apiKey) => apiKey._id === created.id),
        });
      }
      setSuccess({
        message: 'API key created successfully',
        mcpReadAccess: hasApiKeyPermission({ permissions: selectedPermissions }, 'mcp:read'),
      });
      resetCreateDialog(false);
    });

  const handleDeleteKey = (id: Id<'apiKeys'>) => {
    setDeletingId(id);
    void withGuard(
      () => {},
      async () => {
        try {
          await deleteApiKey({ id });
          setNewlyCreatedKey((current) => (current?.id === id ? null : current));
          clearCreatedDefaultKey(id);
          setSuccess({ message: 'API key deleted successfully' });
        } finally {
          setDeletingId(null);
        }
      },
    );
  };

  const handleUpdateKey = () =>
    void withGuard(setIsUpdating, async () => {
      if (!editingKey) return;
      await updateApiKey({
        id: editingKey.id,
        name: editingKey.name.trim() || undefined,
        expiresAt: editingKey.expiresAt,
      });
      setSuccess({ message: 'API key updated successfully' });
      setEditingKey(null);
    });

  const toLocalDatetime = (ts: number) => {
    const d = new Date(ts);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}T${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  };

  const formatExpiration = (timestamp: number) => {
    const date = new Date(timestamp);
    const now = Date.now();
    const isExpired = timestamp < now;

    return {
      formatted: date.toLocaleString(),
      isExpired,
    };
  };

  const isExpiringSoon = (timestamp: number) => {
    const now = Date.now();
    const sevenDays = 7 * 24 * 60 * 60 * 1000;
    return timestamp - now < sevenDays && timestamp > now;
  };

  return (
    <div className="animate-fade-in">
      <PageToolbar>
        <p className="text-sm text-muted-foreground">
          Manage your API keys for sending traces and connecting coding agents.
        </p>
        <div className="flex-1" />
        <button
          onClick={() => resetCreateDialog(true)}
          className="inline-flex items-center rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground shadow-sm transition-all hover:bg-primary/90 hover:shadow-md hover:shadow-primary/20 focus:outline-none focus:ring-2 focus:ring-primary focus:ring-offset-2 focus:ring-offset-background"
        >
          Create API Key
        </button>
      </PageToolbar>

      {showCreateDialog && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50">
          <div className="w-full max-w-md rounded-xl border border-border bg-card p-6 shadow-lg">
            <h2 className="mb-4 text-lg font-semibold text-foreground">Create API Key</h2>
            <div className="mb-4">
              <label htmlFor="keyName" className="mb-1.5 block text-sm font-medium text-foreground">
                Name (optional)
              </label>
              <input
                id="keyName"
                type="text"
                value={newKeyName}
                onChange={(e) => setNewKeyName(e.target.value)}
                placeholder="e.g., Production, Development, My App"
                className="w-full rounded-lg border border-border bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary"
              />
              <p className="mt-1.5 text-xs text-muted-foreground">
                Give your key a name to help identify its purpose
              </p>
            </div>
            <div className="mb-4">
              <ApiKeyAccessFields
                permissions={newKeyPermissions}
                onChange={setNewKeyPermissions}
                disabled={isCreating}
              />
            </div>
            <div className="flex justify-end gap-3">
              <button
                onClick={() => resetCreateDialog(false)}
                className="rounded-lg px-4 py-2 text-sm font-medium text-muted-foreground transition-colors hover:text-foreground"
              >
                Cancel
              </button>
              <button
                onClick={handleCreateKey}
                disabled={isCreating || newKeyPermissions.length === 0}
                className="inline-flex items-center rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground shadow-sm transition-all hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {isCreating ? (
                  <>
                    <div className="mr-2 h-4 w-4 animate-spin rounded-full border-2 border-primary-foreground border-t-transparent" />
                    Creating...
                  </>
                ) : (
                  'Create'
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      {editingKey && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50">
          <div className="w-full max-w-md rounded-xl border border-border bg-card p-6 shadow-lg">
            <h2 className="mb-4 text-lg font-semibold text-foreground">Edit API Key</h2>
            <div className="mb-4 space-y-2">
              <p className="text-sm font-medium text-foreground">Access</p>
              <ApiKeyAccessBadges apiKey={editingKey} />
              <p className="text-xs text-muted-foreground">
                Create a new key for different access.
              </p>
            </div>
            <div className="mb-4">
              <label
                htmlFor="editKeyName"
                className="mb-1.5 block text-sm font-medium text-foreground"
              >
                Name
              </label>
              <input
                id="editKeyName"
                type="text"
                value={editingKey.name}
                onChange={(e) => setEditingKey({ ...editingKey, name: e.target.value })}
                placeholder="e.g., Production, Development, My App"
                className="w-full rounded-lg border border-border bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary"
              />
            </div>
            <div className="mb-4">
              <label
                htmlFor="editKeyExpiration"
                className="mb-1.5 block text-sm font-medium text-foreground"
              >
                Expiration
              </label>
              <input
                id="editKeyExpiration"
                type="datetime-local"
                value={toLocalDatetime(editingKey.expiresAt)}
                onChange={(e) => {
                  const ms = new Date(e.target.value).getTime();
                  if (!Number.isNaN(ms)) {
                    setEditingKey({ ...editingKey, expiresAt: ms });
                  }
                }}
                className="w-full rounded-lg border border-border bg-background px-3 py-2 text-sm text-foreground focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary"
              />
              <div className="mt-2 flex gap-2">
                {[30, 90, 365].map((days) => (
                  <button
                    key={days}
                    type="button"
                    onClick={() =>
                      setEditingKey({
                        ...editingKey,
                        expiresAt: Date.now() + days * 24 * 60 * 60 * 1000,
                      })
                    }
                    className="rounded-md border border-border px-2 py-1 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                  >
                    {days}d from now
                  </button>
                ))}
              </div>
            </div>
            <div className="flex justify-end gap-3">
              <button
                onClick={() => setEditingKey(null)}
                className="rounded-lg px-4 py-2 text-sm font-medium text-muted-foreground transition-colors hover:text-foreground"
              >
                Cancel
              </button>
              <button
                onClick={handleUpdateKey}
                disabled={isUpdating}
                className="inline-flex items-center rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground shadow-sm transition-all hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {isUpdating ? (
                  <>
                    <div className="mr-2 h-4 w-4 animate-spin rounded-full border-2 border-primary-foreground border-t-transparent" />
                    Saving...
                  </>
                ) : (
                  'Save'
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      {error && (
        <div className="mb-4 rounded-xl border border-destructive/50 bg-destructive/10 p-4">
          <p className="text-sm text-destructive">{error}</p>
        </div>
      )}

      {success && (
        <div className="mb-4 rounded-xl border border-emerald-500/50 bg-emerald-500/10 p-4">
          <p className="text-sm text-emerald-400">{success.message}</p>
          {success.mcpReadAccess && (
            <Link
              className="mt-2 inline-block text-sm text-primary hover:underline"
              href="/docs/mcp"
            >
              Connect your coding agent with MCP
            </Link>
          )}
        </div>
      )}

      {newlyCreatedKey ? (
        <div className="mb-6 space-y-2">
          {hasApiKeyPermission(newlyCreatedKey, 'ingest') ? (
            <ApiKeyQuickStart
              apiKey={newlyCreatedKey.key}
              title={newlyCreatedKey.name ? `New API key: ${newlyCreatedKey.name}` : 'New API key'}
              description="Copy this key now. For security, the full key is shown only once and cannot be retrieved again."
              keyLabel={newlyCreatedKey.name ?? 'API key'}
            />
          ) : (
            <Card className="border-primary/20 bg-card/80">
              <CardHeader>
                <div className="flex items-center gap-2 text-primary">
                  <KeyRound className="h-4 w-4" />
                  <span className="text-xs font-medium uppercase tracking-[0.2em]">
                    MCP Read Access
                  </span>
                </div>
                <CardTitle>
                  {newlyCreatedKey.name
                    ? `New MCP API key: ${newlyCreatedKey.name}`
                    : 'New MCP API key'}
                </CardTitle>
                <CardDescription>
                  Copy this key now. For security, the full key is shown only once and cannot be
                  retrieved again.
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                <div className="rounded-xl border border-border/60 bg-background/80 p-4">
                  <div className="mb-3 flex items-start justify-between gap-3">
                    <div>
                      <p className="text-sm font-medium text-foreground">
                        {newlyCreatedKey.name ?? 'MCP API key'}
                      </p>
                      <p className="text-xs text-muted-foreground">
                        Use this bearer key in your MCP client to read organization traces, usage,
                        and coding-agent analytics. It does not allow sending proxy traffic.
                      </p>
                    </div>
                    <CopyCodeButton code={newlyCreatedKey.key} />
                  </div>
                  <div className="rounded-lg bg-muted/50 p-3">
                    <code className="break-all text-xs text-foreground">{newlyCreatedKey.key}</code>
                  </div>
                </div>
                <Link
                  className="inline-block text-sm text-primary hover:underline"
                  href="/docs/mcp"
                >
                  Open MCP setup instructions
                </Link>
              </CardContent>
            </Card>
          )}
          <div className="flex justify-end">
            <button
              type="button"
              onClick={() => setNewlyCreatedKey(null)}
              className="text-xs text-muted-foreground hover:text-foreground"
            >
              I have saved this key
            </button>
          </div>
        </div>
      ) : createdDefaultKey ? (
        <div className="mb-6">
          <ApiKeyQuickStart
            apiKey={createdDefaultKey}
            title="Use this key in your app"
            description="Copy your newly generated default key now. For security, the full key is shown only once."
          />
        </div>
      ) : null}

      {isCreatingDefaultKey ? (
        <div className="mb-6 rounded-xl border border-border bg-card/60 p-4 text-sm text-muted-foreground">
          Generating your default API key...
        </div>
      ) : null}

      {defaultKeyError ? (
        <div className="mb-6 rounded-xl border border-destructive/50 bg-destructive/10 p-4 text-sm text-destructive">
          {defaultKeyError}
        </div>
      ) : null}

      {sortedApiKeys.length === 0 ? (
        <SetupCallout
          title="No API keys yet"
          description="Trace Flow generates a default key automatically. If it does not show up here, return to getting started and finish the first-run setup."
          primaryHref="/app"
          primaryLabel="Return to getting started"
          secondaryHref="/docs/quick-start"
          secondaryLabel="Open quick start"
        />
      ) : (
        <div className="card-elevated overflow-hidden rounded-xl bg-card/40">
          <div className="overflow-x-auto">
            <table className="min-w-full divide-y divide-border">
              <thead className="bg-muted/30">
                <tr>
                  <th className="px-6 py-3.5 text-left text-xs font-medium uppercase tracking-wider text-muted-foreground">
                    Name
                  </th>
                  <th className="px-6 py-3.5 text-left text-xs font-medium uppercase tracking-wider text-muted-foreground">
                    API Key
                  </th>
                  <th className="px-6 py-3.5 text-left text-xs font-medium uppercase tracking-wider text-muted-foreground">
                    Access
                  </th>
                  <th className="px-6 py-3.5 text-left text-xs font-medium uppercase tracking-wider text-muted-foreground">
                    Created
                  </th>
                  <th className="px-6 py-3.5 text-left text-xs font-medium uppercase tracking-wider text-muted-foreground">
                    Expires
                  </th>
                  <th className="px-6 py-3.5 text-left text-xs font-medium uppercase tracking-wider text-muted-foreground">
                    Status
                  </th>
                  <th className="px-6 py-3.5 text-right text-xs font-medium uppercase tracking-wider text-muted-foreground">
                    Actions
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border bg-card">
                {sortedApiKeys.map((apiKey) => {
                  const { formatted, isExpired } = formatExpiration(apiKey.expiresAt);
                  const expiringSoon = isExpiringSoon(apiKey.expiresAt);

                  return (
                    <tr key={apiKey._id} className="table-row-interactive">
                      <td className="whitespace-nowrap px-6 py-4 text-sm text-foreground">
                        {apiKey.name ?? <span className="text-muted-foreground">Unnamed</span>}
                      </td>
                      <td className="whitespace-nowrap px-6 py-4 text-sm">
                        <code className="rounded bg-muted/50 px-1.5 py-0.5 font-mono text-xs text-foreground">
                          {formatApiKeyPrefix(apiKey.keyPrefix)}
                        </code>
                      </td>
                      <td className="whitespace-nowrap px-6 py-4">
                        <ApiKeyAccessBadges apiKey={apiKey} />
                      </td>
                      <td className="whitespace-nowrap px-6 py-4 text-sm text-foreground">
                        {new Date(apiKey._creationTime).toLocaleDateString()}
                      </td>
                      <td className="whitespace-nowrap px-6 py-4 text-sm text-foreground">
                        {formatted}
                      </td>
                      <td className="whitespace-nowrap px-6 py-4">
                        {isExpired ? (
                          <span className="inline-flex items-center rounded-full bg-destructive/20 px-2 py-0.5 text-xs font-medium text-destructive">
                            Expired
                          </span>
                        ) : expiringSoon ? (
                          <span className="inline-flex items-center rounded-full bg-yellow-500/20 px-2 py-0.5 text-xs font-medium text-yellow-400">
                            Expiring Soon
                          </span>
                        ) : (
                          <span className="inline-flex items-center rounded-full bg-emerald-500/20 px-2 py-0.5 text-xs font-medium text-emerald-400">
                            Active
                          </span>
                        )}
                      </td>
                      <td className="whitespace-nowrap px-6 py-4 text-right text-sm">
                        <button
                          onClick={() =>
                            setEditingKey({
                              id: apiKey._id,
                              name: apiKey.name ?? '',
                              expiresAt: apiKey.expiresAt,
                              permissions: apiKeyPermissions(apiKey),
                            })
                          }
                          className="mr-3 font-medium text-primary transition-colors hover:text-primary/80"
                        >
                          Edit
                        </button>
                        <button
                          onClick={() =>
                            setPendingDelete({
                              id: apiKey._id,
                              label: apiKey.name
                                ? `${apiKey.name} (${formatApiKeyPrefix(apiKey.keyPrefix)})`
                                : formatApiKeyPrefix(apiKey.keyPrefix),
                            })
                          }
                          disabled={deletingId === apiKey._id}
                          className="font-medium text-destructive transition-colors hover:text-destructive/80 disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          {deletingId === apiKey._id ? 'Deleting...' : 'Delete'}
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <div className="border-t border-border bg-muted/20 px-6 py-3">
            <div className="flex flex-wrap items-center justify-between gap-3 text-xs text-muted-foreground">
              <p>
                Showing {sortedApiKeys.length} {sortedApiKeys.length === 1 ? 'key' : 'keys'}
              </p>
              <Link className="text-primary hover:underline" href="/app">
                Back to getting started
              </Link>
            </div>
          </div>
        </div>
      )}

      <ConfirmDialog
        target={pendingDelete}
        onClose={() => setPendingDelete(null)}
        onConfirm={(apiKey) => handleDeleteKey(apiKey.id)}
        title={() => 'Delete this API key?'}
        description={(apiKey) => (
          <>
            <code className="break-all font-mono text-foreground">{apiKey.label}</code> will stop
            working immediately, and the traces and usage recorded with it will be deleted. This
            action cannot be undone.
          </>
        )}
        confirmLabel="Delete"
      />
    </div>
  );
}
