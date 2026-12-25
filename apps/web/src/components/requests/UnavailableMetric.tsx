import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';

interface UnavailableMetricProps {
  label: string;
  note: string | null;
}

/** A table dash that explains itself on hover and keyboard focus. Clicks still reach the row. */
export function UnavailableMetric({ label, note }: UnavailableMetricProps) {
  return (
    <Tooltip>
      <TooltipTrigger
        type="button"
        aria-label={`${label} unavailable`}
        className="-mx-2 rounded-sm px-2 text-muted-foreground/50 focus-visible:ring-2 focus-visible:ring-ring"
      >
        -
      </TooltipTrigger>
      {note && (
        <TooltipContent side="top">
          <span className="text-xs">{note}</span>
        </TooltipContent>
      )}
    </Tooltip>
  );
}
