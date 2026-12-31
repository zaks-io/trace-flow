import type { SVGProps } from 'react';
import { createCustomization, customizeComponents } from 'likec4/react';

// The lockup from the Web landing page header (apps/web/src/components/landing/HeroSection.tsx):
// a terracotta tile with the trace pulse, then the name in the monospace face.
const TILE = 28;
const NAME_X = TILE + 12;
const NAME_WIDTH = 84;

function Mark() {
  return (
    <g style={{ color: 'var(--trace-flow-primary)' }}>
      <rect
        x={0.5}
        y={0.5}
        width={TILE - 1}
        height={TILE - 1}
        rx={5.5}
        fill="currentColor"
        fillOpacity={0.1}
        stroke="currentColor"
        strokeOpacity={0.35}
      />
      <path
        d="M3 12h4l2.2-7 5.2 14 2.2-7H21"
        transform="translate(6 6) scale(0.6667)"
        fill="none"
        stroke="currentColor"
        strokeWidth={2}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </g>
  );
}

const components = customizeComponents({
  LogoIcon: (props: SVGProps<SVGSVGElement>) => (
    <svg
      viewBox={`0 0 ${TILE} ${TILE}`}
      width={20}
      height={20}
      role="img"
      aria-label="Trace Flow"
      {...props}
    >
      <Mark />
    </svg>
  ),
  Logo: (props: SVGProps<SVGSVGElement>) => (
    <svg
      viewBox={`0 0 ${NAME_X + NAME_WIDTH} ${TILE}`}
      height={22}
      role="img"
      aria-label="Trace Flow"
      {...props}
    >
      <Mark />
      <text
        x={NAME_X}
        y={TILE / 2}
        dominantBaseline="central"
        fontSize={14}
        fontWeight={600}
        textLength={NAME_WIDTH}
        lengthAdjust="spacingAndGlyphs"
        style={{ fontFamily: 'var(--fonts-mono)', fill: 'var(--colors-text)' }}
      >
        Trace Flow
      </text>
    </svg>
  ),
});

export default createCustomization({ components });
