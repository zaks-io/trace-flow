'use client';

import { type Preloaded, usePreloadedQuery, useMutation, useAction } from 'convex/react';
import { api } from '@trace-flow/convex/_generated/api';
import { useLayoutEffect, useRef, useState } from 'react';
import type { Id, Doc } from '@trace-flow/convex/_generated/dataModel';
import { ConfirmDialog } from '@/components/shared/ConfirmDialog';
import { PageToolbar } from '@/components/shared/PageToolbar';

type ModelPricing = Doc<'modelPricing'>;

const emptyForm = {
  provider: '',
  model: '',
  promptCostPerMillion: '',
  completionCostPerMillion: '',
  cacheReadCostPerMillion: '',
  cacheWriteCostPerMillion: '',
  reasoningCostPerMillion: '',
};

function formatMicrodollarsToDisplay(microdollars: number): string {
  // Convert from microdollars per million to dollars per million. Show cents by default but keep
  // up to 6 decimals so sub-cent per-million prices (e.g. $0.075/M) aren't truncated to $0.07.
  const dollarsPerMillion = microdollars / 1_000_000;
  const precise = parseFloat(dollarsPerMillion.toFixed(6));
  const str = Number.isInteger(precise * 100) ? precise.toFixed(2) : String(precise);
  return `$${str}`;
}

function microToInputValue(microdollars: number | undefined): string {
  if (microdollars === undefined) return '';
  if (!Number.isSafeInteger(microdollars)) return String(microdollars / 1_000_000);
  const digits = String(microdollars).padStart(7, '0');
  return `${digits.slice(0, -6)}.${digits.slice(-6)}`.replace(/\.?0+$/, '');
}

function parseRate(input: string, label: string): number {
  const text = input.trim();
  if (!/^(?:\d+|\d*\.\d{1,6}0*)$/.test(text)) {
    throw new Error(`${label} must be a nonnegative price with up to six decimal places.`);
  }
  const [whole, fraction = ''] = text.split('.');
  // Shift the decimal point as text so even the last supported digit is exact.
  const rate = Number(whole + fraction.padEnd(6, '0').slice(0, 6));
  if (!Number.isSafeInteger(rate)) throw new Error(`${label} is too large.`);
  return rate;
}

function optionalRate(text: string, label: string) {
  return text.trim() === '' ? undefined : parseRate(text, label);
}

function focusInView(target: HTMLElement | null) {
  target?.focus({ preventScroll: true });
  target?.scrollIntoView({ block: 'center', inline: 'nearest' });
}

// A held Enter can follow focus into the form and back to its opener.
function preventRepeatedEnter(event: React.KeyboardEvent) {
  if (event.key === 'Enter' && event.repeat) event.preventDefault();
}

export default function Pricing({
  preloadedPricing,
}: {
  preloadedPricing: Preloaded<typeof api.billing.modelPricing.list>;
}) {
  const pricing = usePreloadedQuery(preloadedPricing);
  const upsertPricing = useMutation(api.billing.modelPricing.upsert);
  const deletePricing = useMutation(api.billing.modelPricing.remove);
  const syncAllToKV = useAction(api.billing.modelPricing.syncAllToKV);
  const importFromOpenRouter = useAction(api.billing.modelPricing.importFromOpenRouter);

  const syncDefaults = useAction(api.billing.modelPricing.syncDefaults);

  const [isImporting, setIsImporting] = useState(false);
  const [isSyncing, setIsSyncing] = useState(false);
  const [isSyncingDefaults, setIsSyncingDefaults] = useState(false);
  const [deletingId, setDeletingId] = useState<Id<'modelPricing'> | null>(null);
  const [pendingDelete, setPendingDelete] = useState<ModelPricing | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [editor, setEditor] = useState<{ editingId?: Id<'modelPricing'> } | null>(null);
  const editingId = editor?.editingId;
  const [formData, setFormData] = useState(emptyForm);
  const [isSaving, setIsSaving] = useState(false);
  const [saveError, setSaveError] = useState<Error | null>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const providerInput = useRef<HTMLInputElement>(null);
  const saveAlert = useRef<HTMLDivElement>(null);
  const [filterProvider, setFilterProvider] = useState<string>('');

  useLayoutEffect(() => {
    if (!saveError) return;
    const active = document.activeElement;
    if (active === document.body || providerInput.current?.form?.contains(active)) {
      focusInView(saveAlert.current);
    }
  }, [saveError]);

  useLayoutEffect(() => {
    if (editor) {
      focusInView(providerInput.current);
      return;
    }
    if (!opener.current) return;
    const button = opener.current;
    opener.current = null;
    // Closing the form leaves focus on the body unless the user moved elsewhere.
    if (document.activeElement === document.body) {
      focusInView(button.isConnected ? button : addButton.current);
    }
  }, [editor]);

  const handleImportFromOpenRouter = async () => {
    setIsImporting(true);
    setError(null);
    setSuccess(null);

    try {
      const result = await importFromOpenRouter();
      setSuccess(`Updated pricing for ${result.imported} models from OpenRouter`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to import from OpenRouter');
    } finally {
      setIsImporting(false);
    }
  };

  const handleSyncAllToKV = async () => {
    setIsSyncing(true);
    setError(null);
    setSuccess(null);

    try {
      const result = await syncAllToKV();
      setSuccess(
        result.pending > 0
          ? `Synced ${result.synced} pricing entries to KV (${result.pending} queued for retry)`
          : `Synced ${result.synced} pricing entries to KV`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to sync to KV');
    } finally {
      setIsSyncing(false);
    }
  };

  const handleSyncDefaults = async () => {
    setIsSyncingDefaults(true);
    setError(null);
    setSuccess(null);

    try {
      const result = await syncDefaults();
      setSuccess(`Updated ${result.synced} default pricing entries`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to sync defaults');
    } finally {
      setIsSyncingDefaults(false);
    }
  };

  const handleDelete = async (id: Id<'modelPricing'>) => {
    setDeletingId(id);
    setError(null);
    setSuccess(null);

    try {
      await deletePricing({ id });
      setSuccess('Pricing deleted successfully');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete pricing');
    } finally {
      setDeletingId(null);
    }
  };

  const { provider, model } = formData;
  // Upsert replaces the row at this key. Only service tiers are retained server-side.
  const existing = pricing.find((item) => item.provider === provider && item.model === model);
  const retainedRates = [
    existing?.cacheWrite1hCostPerMillion !== undefined && 'one-hour cache write rate',
    existing?.contextTier && 'long-context rates',
  ]
    .filter(Boolean)
    .join(' and ');

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSaving) return;
    setError(null);
    setSuccess(null);

    setSaveError(null);
    setIsSaving(true);
    try {
      await upsertPricing({
        provider,
        model,
        promptCostPerMillion: parseRate(formData.promptCostPerMillion, 'Input cost'),
        completionCostPerMillion: parseRate(formData.completionCostPerMillion, 'Output cost'),
        cacheReadCostPerMillion: optionalRate(formData.cacheReadCostPerMillion, 'Cache read cost'),
        cacheWriteCostPerMillion: optionalRate(
          formData.cacheWriteCostPerMillion,
          'Cache write cost',
        ),
        reasoningCostPerMillion: optionalRate(formData.reasoningCostPerMillion, 'Reasoning cost'),
        cacheWrite1hCostPerMillion: existing?.cacheWrite1hCostPerMillion,
        contextTier: existing?.contextTier,
        source: 'manual',
      });
      setSuccess(editingId ? 'Pricing updated successfully' : 'Pricing created successfully');
      setEditor(null);
    } catch (err) {
      setSaveError(err instanceof Error ? err : new Error('Failed to save pricing'));
    } finally {
      setIsSaving(false);
    }
  };

  const openForm = (button: HTMLButtonElement, item?: ModelPricing) => {
    opener.current = button;
    setSaveError(null);
    setError(null);
    setSuccess(null);
    setEditor({ editingId: item?._id });
    setFormData(
      item
        ? {
            provider: item.provider,
            model: item.model,
            promptCostPerMillion: microToInputValue(item.promptCostPerMillion),
            completionCostPerMillion: microToInputValue(item.completionCostPerMillion),
            cacheReadCostPerMillion: microToInputValue(item.cacheReadCostPerMillion),
            cacheWriteCostPerMillion: microToInputValue(item.cacheWriteCostPerMillion),
            reasoningCostPerMillion: microToInputValue(item.reasoningCostPerMillion),
          }
        : emptyForm,
    );
  };

  function rateInput(
    field: Exclude<keyof typeof emptyForm, 'provider' | 'model'>,
    label: string,
    example?: string,
  ) {
    return (
      <div>
        <label htmlFor={field} className="mb-1 block text-sm font-medium text-foreground">
          {label}
        </label>
        <input
          id={field}
          type="text"
          inputMode="decimal"
          value={formData[field]}
          onChange={(e) => setFormData({ ...formData, [field]: e.target.value })}
          placeholder={example ?? 'Optional'}
          className="w-full rounded-lg border border-border bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary"
          required={field === 'promptCostPerMillion' || field === 'completionCostPerMillion'}
          readOnly={isSaving}
        />
      </div>
    );
  }

  const filteredPricing = pricing?.filter(
    (p: ModelPricing) => !filterProvider || p.provider === filterProvider,
  );

  const uniqueProviders = [
    ...new Set(pricing?.map((p: ModelPricing) => p.provider) ?? []),
  ].sort() as string[];

  return (
    <div className="animate-fade-in">
      <PageToolbar>
        <p className="text-sm text-muted-foreground">Manage model pricing for cost calculation</p>
        <div className="flex-1" />
        <div className="flex flex-wrap gap-2">
          <button
            onClick={() => void handleSyncDefaults()}
            disabled={isSyncingDefaults}
            className="inline-flex items-center rounded-lg border border-border bg-card px-4 py-2 text-sm font-medium text-foreground shadow-sm transition-all hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
          >
            {isSyncingDefaults ? (
              <>
                <div className="mr-2 h-4 w-4 animate-spin rounded-full border-2 border-foreground border-t-transparent" />
                Syncing...
              </>
            ) : (
              'Sync Defaults'
            )}
          </button>
          <button
            onClick={() => void handleImportFromOpenRouter()}
            disabled={isImporting}
            className="inline-flex items-center rounded-lg border border-border bg-card px-4 py-2 text-sm font-medium text-foreground shadow-sm transition-all hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
          >
            {isImporting ? (
              <>
                <div className="mr-2 h-4 w-4 animate-spin rounded-full border-2 border-foreground border-t-transparent" />
                Importing...
              </>
            ) : (
              'Import from OpenRouter'
            )}
          </button>
          <button
            onClick={() => void handleSyncAllToKV()}
            disabled={isSyncing}
            className="inline-flex items-center rounded-lg border border-border bg-card px-4 py-2 text-sm font-medium text-foreground shadow-sm transition-all hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
          >
            {isSyncing ? (
              <>
                <div className="mr-2 h-4 w-4 animate-spin rounded-full border-2 border-foreground border-t-transparent" />
                Syncing...
              </>
            ) : (
              'Sync All to KV'
            )}
          </button>
          <button
            ref={addButton}
            onKeyDown={preventRepeatedEnter}
            onClick={(event) => openForm(event.currentTarget)}
            disabled={isSaving}
            className="inline-flex items-center rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground shadow-sm transition-all hover:bg-primary/90 hover:shadow-md hover:shadow-primary/20 focus:outline-none focus:ring-2 focus:ring-primary focus:ring-offset-2 focus:ring-offset-background"
          >
            Add Pricing
          </button>
        </div>
      </PageToolbar>

      {error && (
        <div
          role="alert"
          className="mb-4 rounded-xl border border-destructive/50 bg-destructive/10 p-4"
        >
          <p className="text-sm text-destructive">{error}</p>
        </div>
      )}

      <div role="status">
        {success && (
          <div className="mb-4 rounded-xl border border-emerald-500/50 bg-emerald-500/10 p-4">
            <p className="text-sm text-emerald-400">{success}</p>
          </div>
        )}
      </div>

      {editor && (
        <div className="mb-6 rounded-xl border border-border bg-card p-6">
          <h3 className="mb-4 text-lg font-medium">
            {editingId ? 'Edit Pricing' : 'Add New Pricing'}
          </h3>
          <form
            onKeyDown={preventRepeatedEnter}
            onSubmit={(e) => void handleSubmit(e)}
            className="space-y-4"
          >
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div>
                <label
                  htmlFor="pricingProvider"
                  className="mb-1 block text-sm font-medium text-foreground"
                >
                  Provider
                </label>
                <input
                  id="pricingProvider"
                  ref={providerInput}
                  type="text"
                  readOnly={isSaving}
                  value={formData.provider}
                  onChange={(e) => setFormData({ ...formData, provider: e.target.value })}
                  placeholder="e.g., openai, anthropic"
                  className="w-full rounded-lg border border-border bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary"
                  required
                />
              </div>
              <div>
                <label
                  htmlFor="pricingModel"
                  className="mb-1 block text-sm font-medium text-foreground"
                >
                  Model
                </label>
                <input
                  id="pricingModel"
                  type="text"
                  readOnly={isSaving}
                  value={formData.model}
                  onChange={(e) => setFormData({ ...formData, model: e.target.value })}
                  placeholder="e.g., gpt-4-turbo, claude-3-5-sonnet"
                  className="w-full rounded-lg border border-border bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary"
                  required
                />
              </div>
            </div>
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              {rateInput('promptCostPerMillion', 'Input Cost ($/M tokens)', 'e.g., 3.00')}
              {rateInput('completionCostPerMillion', 'Output Cost ($/M tokens)', 'e.g., 15.00')}
            </div>
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
              {rateInput('cacheReadCostPerMillion', 'Cache Read Cost ($/M)')}
              {rateInput('cacheWriteCostPerMillion', 'Cache Write Cost ($/M)')}
              {rateInput('reasoningCostPerMillion', 'Reasoning Cost ($/M)')}
            </div>
            {retainedRates && (
              <p className="text-sm text-muted-foreground">
                Saving leaves the {retainedRates} unchanged.
              </p>
            )}
            {saveError && (
              <div
                ref={saveAlert}
                role="alert"
                tabIndex={-1}
                className="rounded-xl border border-destructive/50 bg-destructive/10 p-4 text-sm text-destructive"
              >
                {saveError.message}
              </div>
            )}
            <div className="flex justify-end gap-2">
              <button
                type="button"
                disabled={isSaving}
                onClick={() => {
                  setError(null);
                  setEditor(null);
                }}
                className="rounded-lg border border-border bg-card px-4 py-2 text-sm font-medium text-foreground transition-all hover:bg-muted"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={isSaving}
                className="rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition-all hover:bg-primary/90"
              >
                {isSaving ? 'Saving...' : editingId ? 'Update' : 'Create'}
              </button>
            </div>
          </form>
        </div>
      )}

      <div className="mb-4">
        <select
          value={filterProvider}
          onChange={(e) => setFilterProvider(e.target.value)}
          className="rounded-lg border border-border bg-background px-3 py-2 text-sm text-foreground focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary"
        >
          <option value="">All Providers</option>
          {uniqueProviders.map((provider) => (
            <option key={provider} value={provider}>
              {provider}
            </option>
          ))}
        </select>
      </div>

      {filteredPricing?.length === 0 ? (
        <div className="card-elevated rounded-xl border border-border bg-card p-12 text-center">
          <p className="text-muted-foreground">No pricing data found</p>
          <p className="mt-1 text-sm text-muted-foreground/70">
            Import from OpenRouter or add pricing manually
          </p>
        </div>
      ) : (
        <div className="card-elevated overflow-hidden rounded-xl bg-card/40">
          <div className="overflow-x-auto">
            <table className="min-w-full divide-y divide-border">
              <thead className="bg-muted/30">
                <tr>
                  <th className="px-6 py-3.5 text-left text-xs font-medium uppercase tracking-wider text-muted-foreground">
                    Provider
                  </th>
                  <th className="px-6 py-3.5 text-left text-xs font-medium uppercase tracking-wider text-muted-foreground">
                    Model
                  </th>
                  <th className="px-6 py-3.5 text-right text-xs font-medium uppercase tracking-wider text-muted-foreground">
                    Input Cost
                  </th>
                  <th className="px-6 py-3.5 text-right text-xs font-medium uppercase tracking-wider text-muted-foreground">
                    Output Cost
                  </th>
                  <th className="px-6 py-3.5 text-left text-xs font-medium uppercase tracking-wider text-muted-foreground">
                    Source
                  </th>
                  <th className="px-6 py-3.5 text-left text-xs font-medium uppercase tracking-wider text-muted-foreground">
                    Updated
                  </th>
                  <th className="px-6 py-3.5 text-right text-xs font-medium uppercase tracking-wider text-muted-foreground">
                    Actions
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border bg-card">
                {filteredPricing?.map((item: ModelPricing) => (
                  <tr key={item._id} className="table-row-interactive">
                    <td className="whitespace-nowrap px-6 py-4 text-sm text-foreground">
                      {item.provider}
                    </td>
                    <td className="max-w-xs truncate px-6 py-4 text-sm">
                      <code className="rounded bg-muted/50 px-1.5 py-0.5 font-mono text-xs text-foreground">
                        {item.model}
                      </code>
                    </td>
                    <td className="whitespace-nowrap px-6 py-4 text-right text-sm text-foreground">
                      {formatMicrodollarsToDisplay(item.promptCostPerMillion)}/M
                    </td>
                    <td className="whitespace-nowrap px-6 py-4 text-right text-sm text-foreground">
                      {formatMicrodollarsToDisplay(item.completionCostPerMillion)}/M
                    </td>
                    <td className="whitespace-nowrap px-6 py-4">
                      <span
                        className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium ${
                          item.source === 'default'
                            ? 'bg-emerald-500/20 text-emerald-400'
                            : item.source === 'openrouter'
                              ? 'bg-blue-500/20 text-blue-400'
                              : 'bg-purple-500/20 text-purple-400'
                        }`}
                      >
                        {item.source}
                      </span>
                    </td>
                    <td className="whitespace-nowrap px-6 py-4 text-sm text-muted-foreground">
                      {new Date(item.updatedAt).toLocaleDateString()}
                    </td>
                    <td className="whitespace-nowrap px-6 py-4 text-right text-sm">
                      <button
                        onKeyDown={preventRepeatedEnter}
                        onClick={(event) => openForm(event.currentTarget, item)}
                        disabled={isSaving}
                        className="mr-3 font-medium text-primary transition-colors hover:text-primary/80"
                      >
                        Edit
                      </button>
                      <button
                        onClick={() => setPendingDelete(item)}
                        disabled={deletingId === item._id}
                        className="font-medium text-destructive transition-colors hover:text-destructive/80 disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        {deletingId === item._id ? 'Deleting...' : 'Delete'}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="border-t border-border bg-muted/20 px-6 py-3">
            <p className="text-xs text-muted-foreground">
              Showing {filteredPricing?.length ?? 0} of {pricing?.length ?? 0} pricing entries
            </p>
          </div>
        </div>
      )}

      <ConfirmDialog
        target={pendingDelete}
        onClose={() => setPendingDelete(null)}
        onConfirm={(item) => void handleDelete(item._id)}
        title={(item) => `Delete pricing for ${item.provider}/${item.model}?`}
        description={() => 'This action cannot be undone.'}
        confirmLabel="Delete"
      />
    </div>
  );
}
