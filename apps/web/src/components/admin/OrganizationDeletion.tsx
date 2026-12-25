'use client';

import { useState } from 'react';
import { useAction, useQuery } from 'convex/react';
import type { FunctionReturnType } from 'convex/server';
import { AlertTriangle, Loader2, Trash2 } from 'lucide-react';
import { api } from '@trace-flow/convex/_generated/api';
import type { Id } from '@trace-flow/convex/_generated/dataModel';
import { Button } from '@/components/ui/button';

type DeletionStatus = NonNullable<FunctionReturnType<typeof api.admin.admin.orgDeletionStatus>>;
type ConvexCounts = DeletionStatus['convexDeleted'];

const stepLabels: Record<DeletionStatus['step'], string> = {
  agentIngestion: 'Agent ingestion erasure',
  tinybird: 'Tinybird trace erasure',
  convexRecords: 'Convex record deletion',
  billing: 'Stripe subscription cancellation',
  analyst: 'Analyst conversation erasure',
  finalSweep: 'Final Convex sweep',
  complete: 'Organization deletion complete',
};

const stripeLabels: Record<DeletionStatus['stripe'], string> = {
  pending: 'Cancellation pending',
  canceled: 'Cancellation confirmed',
  no_subscription: 'No Stripe subscription',
  unknown: 'Cancellation status unavailable',
};

const countLabels: Record<keyof ConvexCounts, string> = {
  apiKeys: 'API keys',
  collectorCredentials: 'Collector Credentials',
  usage: 'usage records',
  addonPurchases: 'add-on purchases',
  membersRemoved: 'members removed',
  invites: 'invites',
  alerts: 'alerts',
  mcpSessions: 'MCP sessions',
  mcpRefreshTokens: 'MCP refresh tokens',
  analystUsage: 'Analyst usage records',
  agentSessionOwners: 'Agent Session owners',
  providerQuotas: 'subscription quota accounts',
  providerQuotaSamples: 'subscription quota readings',
};

function DeletionProgress({ progress }: { progress: DeletionStatus }) {
  const { step, stripe, failed, leaseExpiresAt, nextRunAt, convexDeleted } = progress;
  const complete = step === 'complete';
  const label =
    step === 'finalSweep' && stripe === 'pending' ? stepLabels.billing : stepLabels[step];
  const counts = (Object.keys(countLabels) as (keyof ConvexCounts)[])
    .filter((key) => (convexDeleted[key] ?? 0) > 0)
    .map((key) => `${convexDeleted[key]} ${countLabels[key]}`);
  return (
    <div
      className={`space-y-1 rounded-lg border p-3 text-xs ${
        failed
          ? 'border-red-500/30 bg-red-500/10 text-red-400'
          : complete
            ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-400'
            : 'border-border bg-background text-muted-foreground'
      }`}
    >
      <p className="font-medium">
        {label}
        {failed ? ' failed' : complete ? '' : ' pending'}
      </p>
      {(stripe !== 'pending' || label !== stepLabels.billing) && (
        <p>Stripe: {stripeLabels[stripe]}</p>
      )}
      {nextRunAt !== undefined ? (
        <p>Next attempt scheduled for {new Date(nextRunAt).toLocaleString()}.</p>
      ) : leaseExpiresAt !== undefined ? (
        <p>
          If the current attempt stops responding, retry after{' '}
          {new Date(leaseExpiresAt).toLocaleString()}.
        </p>
      ) : failed ? (
        <p>Retry deletion to resume the pending work.</p>
      ) : null}
      {counts.length > 0 && <p>Convex cleanup: {counts.join(', ')}.</p>}
    </div>
  );
}

export function OrganizationDeletion() {
  const orgs = useQuery(api.admin.admin.listOrgs);
  const deleteOrgData = useAction(api.admin.admin.deleteOrgData);
  const [selectedOrgId, setSelectedOrgId] = useState<Id<'organizations'> | ''>('');
  const [confirmText, setConfirmText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const progress = useQuery(
    api.admin.admin.orgDeletionStatus,
    selectedOrgId ? { orgId: selectedOrgId } : 'skip',
  );

  const selectedOrg = orgs?.find((org) => org._id === selectedOrgId);
  const canDelete =
    selectedOrgId &&
    confirmText === selectedOrg?.name &&
    progress !== undefined &&
    progress?.step !== 'complete';
  const complete = progress?.step === 'complete';

  async function handleDelete() {
    if (!canDelete || busy) return;
    setBusy(true);
    setError('');
    try {
      await deleteOrgData({ orgId: selectedOrgId, reportProgress: true });
    } catch {
      setError('Could not reach the deletion action. Check the current progress before retrying.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section>
      <div className="mb-4 flex items-center gap-2">
        <AlertTriangle className="h-4 w-4 text-red-400" />
        <h2 className="text-base font-medium text-red-400">Danger Zone</h2>
      </div>

      <div className="space-y-4 rounded-xl border border-red-500/20 bg-card p-4">
        <div>
          <p className="text-sm font-medium text-foreground">Delete All Organization Data</p>
          <p className="text-xs text-muted-foreground">
            Permanently deletes traces, API keys, usage records, and Convex data for an
            organization.
          </p>
        </div>

        <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
          <div className="flex-1">
            <label htmlFor="deletion-org" className="mb-1 block text-xs text-muted-foreground">
              Organization
            </label>
            <select
              id="deletion-org"
              className="w-full rounded-lg border border-border bg-background px-3 py-2 text-sm text-foreground"
              disabled={(!orgs?.length && !selectedOrgId) || busy}
              value={selectedOrgId}
              onChange={(event) => {
                setSelectedOrgId(event.target.value as Id<'organizations'> | '');
                setConfirmText('');
                setError('');
              }}
            >
              <option value="">
                {orgs === undefined
                  ? 'Loading organizations…'
                  : orgs.length === 0
                    ? 'No organizations'
                    : 'Select an organization…'}
              </option>
              {complete && !selectedOrg && (
                <option value={selectedOrgId}>{progress.orgName}</option>
              )}
              {orgs?.map((org) => (
                <option key={org._id} value={org._id}>
                  {org.name}
                </option>
              ))}
            </select>
          </div>

          {selectedOrg && !complete && (
            <div className="flex-1">
              <label
                htmlFor="deletion-confirm"
                className="mb-1 block text-xs text-muted-foreground"
              >
                Type <span className="font-mono font-semibold">{selectedOrg.name}</span> to confirm
              </label>
              <input
                id="deletion-confirm"
                className="w-full rounded-lg border border-border bg-background px-3 py-2 text-sm text-foreground"
                disabled={busy}
                value={confirmText}
                onChange={(event) => setConfirmText(event.target.value)}
              />
            </div>
          )}

          <Button
            size="sm"
            variant="destructive"
            disabled={!canDelete || busy}
            onClick={() => void handleDelete()}
            className="min-w-[140px]"
          >
            {busy ? (
              <Loader2
                className="h-3.5 w-3.5 animate-spin"
                role="img"
                aria-label="Deleting organization data"
              />
            ) : (
              <>
                <Trash2 className="mr-1.5 h-3.5 w-3.5" />
                {progress && !complete ? 'Retry Deletion' : 'Delete Org Data'}
              </>
            )}
          </Button>
        </div>

        <div role="status">
          {selectedOrgId && progress === undefined && (
            <p className="text-xs text-muted-foreground">Loading deletion progress…</p>
          )}
          {progress && <DeletionProgress progress={progress} />}
        </div>
        {error && (
          <p
            role="alert"
            className="rounded-lg border border-red-500/30 bg-red-500/10 p-3 text-xs text-red-400"
          >
            {error}
          </p>
        )}
      </div>
    </section>
  );
}
