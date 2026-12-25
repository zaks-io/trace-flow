import { formatModelDisplay } from '@/lib/format';

/** A router can record a model with a different provider prefix. Keep the stored name intact. */
export function formatRequestModel(model: string, provider?: string): string {
  return model.includes('/') ? model : formatModelDisplay(model, provider);
}
