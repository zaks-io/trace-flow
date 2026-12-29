# UI Redesign: Refined Data Canvas

## Overview

We are adopting a new design aesthetic called "Refined Data Canvas" for Trace Flow, moving away from the standard "Dark Mode SaaS / AI Tool" look (e.g., deep purples, neon glows, and heavy cards). Our goal is to create an interface that feels pleasant, highly usable, and akin to a beautifully curated data visualization or editorial piece. It will be clean, breathable, and rely on spacing and typography rather than heavy borders and glowing elements.

## Color Palette

Data visualizations without a provider identity (token types, latency) use an 8-slot categorical palette exposed as `--chart-1..8` (`bg-chart-N`, `var(--color-chart-N)`). Terracotta stays the brand accent as `--primary`; it is no longer a series color.

### Amendment (October 2026): colorblind-safe categorical palette

The original art-directed palette (terracotta, ochre, sage, cerulean, amethyst, coral, teal, umber) failed colorblind separation. Amethyst next to cerulean measured a CVD ΔE of 5.5 against a target of 8, and three slots sat outside the lightness band on the dark card surface. We replaced it with the dataviz skill's validated reference palette, keeping its slot order because the order is the colorblind-safety mechanism. The validator guarantees separation between adjacent slots, which covers a fixed-order stack or bar only while no segment drops out. Lines that cross, and stacks, bars and pies that omit zero segments, let any two series touch, so those charts are held to the all-pairs check described under the rules below.

| Slot | Hue     | Light (`:root`) | Dark (`.dark`) |
| ---- | ------- | --------------- | -------------- |
| 1    | blue    | `#2a78d6`       | `#3987e5`      |
| 2    | orange  | `#eb6834`       | `#d95926`      |
| 3    | aqua    | `#1baf7a`       | `#199e70`      |
| 4    | yellow  | `#eda100`       | `#c98500`      |
| 5    | magenta | `#e87ba4`       | `#d55181`      |
| 6    | green   | `#008300`       | `#008300`      |
| 7    | violet  | `#4a3aa7`       | `#9085e9`      |
| 8    | red     | `#e34948`       | `#e66767`      |

Validator results (`validate_palette.js`, OKLab ΔE ×100, Machado 2009 CVD simulation, adjacent pairs) against the app's own surfaces, converted from the OKLCH tokens:

| Check                                            | Dark card `#111114` | Dark page `#0c0d0f` | Light card `#f6f5f1`                                    | Light page `#fdfcf8`                       |
| ------------------------------------------------ | ------------------- | ------------------- | ------------------------------------------------------- | ------------------------------------------ |
| Lightness band (dark 0.48-0.67, light 0.43-0.77) | PASS                | PASS                | PASS                                                    | PASS                                       |
| Chroma floor (C >= 0.10)                         | PASS                | PASS                | PASS                                                    | PASS                                       |
| CVD separation (target >= 8)                     | PASS, worst 8.4     | PASS, worst 8.4     | PASS, worst 9.1                                         | PASS, worst 9.1                            |
| Normal-vision floor (>= 15)                      | PASS, worst 19.3    | PASS, worst 19.3    | PASS, worst 19.6                                        | PASS, worst 19.6                           |
| Contrast vs surface (>= 3:1)                     | PASS, all 8         | PASS, all 8         | WARN: orange 2.93, aqua 2.58, yellow 1.98, magenta 2.47 | WARN: aqua 2.74, yellow 2.11, magenta 2.62 |

The worst dark CVD pair is yellow and aqua (slots 4 and 3); the worst normal-vision pair is magenta and yellow (slots 5 and 4). No light slot hard-fails, so none was re-stepped. The app currently renders only the dark theme (`<html class="dark">`), so the light values are validated for when a light theme ships.

Rules that follow from the validation:

- **What is validated.** Adjacent pairs, in render order, for fixed-order stacks and bars that never omit a segment. All pairs (`--pairs all`) for everything else: lines that can cross, and stacks, bars and pies that drop zero segments. A chart that uses non-consecutive slots must pass on its exact set. Avoid slot 6 (green) and slot 8 (red) for series that carry ordinal weight, such as percentiles, or share a mark set with status colors, because they read as good and bad.
- **Three series max where any two marks can touch.** The first three slots pass all-pairs in both modes (worst CVD 9.4 dark, 9.2 light). On the dark card the best four slots (1, 4, 5, 6) clear all-pairs only in the 6-8 CVD floor band, and no five clear it at all, so a chart past three either folds into "Other", facets, or carries a secondary encoding that the rules below name.
- **Token types share one mapping and one stack order** (`components/shared/tokenTypes.ts`): Input slot 4, Cache Read slot 1, Cache Write slot 6, Output slot 5, Reasoning slot 7, stacked in that order everywhere (usage, operations, agents, traces, the cost pie). The order is part of the validation. Reasoning only exists alongside Output and stacks directly against it, so in stacks and the pie Reasoning only ever touches Output (and Input across the pie's wrap). Results on the dark card (CVD / normal-vision ΔE):
  - Adjacent, all five in order: PASS, 13.0 / 19.7.
  - All pairs among the four that can meet in a stack (Input, Cache Read, Cache Write, Output): PASS, 6.9 / 19.3. Input against Cache Write sits in the 6-8 CVD floor band, which is legal only with secondary encoding.
  - Output against Reasoning: PASS, 16.0 / 19.7.
  - All pairs, all five: FAIL, Cache Read against Reasoning at 1.9 / 9.8. They can only meet where lines cross, so line charts carry a dash per series.
  - Light card: PASS on every check above, including all pairs for all five.
- **Secondary encodings in use.** Bar cards (`BarCard`) leave a gap at every color change, so segments that meet after zero values drop out stay separable. The agents usage chart separates stacked bars with thin background strokes. The usage cost chart gives every series its own dash (`components/shared/seriesDash.ts`) with matching legend icons; no slot pair that fails the validator shares a dash. The cost pie keeps its padding gaps and the value table beside it.
- **Agent projects** (`repo`) use slots 1-8 in rank order and fold the rest into neutral “Other”. They pass adjacent (8.4 / 19.3) and fail all-pairs (1.6 / 7.1), so the stack keeps its separating strokes, legend and breakdown.
- **Validated non-consecutive sets** (render order, dark card `#111114`, CVD / normal-vision ΔE; all also pass on the light card):
  - Trace Duration bar, TTFT and Generation (slots 2, 1): 26.8 / 31.8.
  - Usage duration line, Avg and P95 (3, 7): 17.3 / 24.6.
  - Usage percentile labels, Median, P75, P95 and Max (3, 2, 7, 5): 9.4 / 19.7.
  - Operations latency labels, P95 and Max (7, 5): 16.0 / 19.7.
  - Caching cards, Uncached, Cached and Warmup in token-type colors (4, 1, 6): adjacent 27.3 / 29.9; all pairs 6.9 / 23.3, floor band, carried by the bar gap.
  - Estimated Cost card, token segments and the Upstream label (4, 1, 6, 5, 7, 2): 13.0 / 19.7.
  - Usage card tints, Requests through Caching with Projected Cost on slot 1 (5, 4, 1, 2, 7, 3): 13.2 / 19.3.
  - Admin operational totals, skip rate, TTFB, prompt and bytes (2, 7, 5, 1): 15.9 / 19.7.
- **Light-mode relief rule.** Light slots below 3:1 on their surface (the WARN rows above) may only ship with visible direct labels or a table view of the same values. The contrast WARN obligates that relief channel; it is not dismissable.

### Amendment (December 2026) · Provider and coding tool identity

Stack Anthropic, Google, OpenAI, Meta and Cursor in that order regardless of rank. Keep Google between Anthropic and OpenAI. The tool uses its owner's base color. A routed model uses its maker, while a provider column identifies the actual provider, including routers. Unassigned colors use muted ink. Monochrome marks identify the maker or owner beside names. The eight categorical slots stay unchanged.

Within each maker, rank models by current usage, breaking ties by prior usage. Assign the base, light and dark steps, then combine the rest in a diagonally hatched “Other” in the same base color. On light surfaces both auxiliary shades are deeper than the base to retain contrast, with the lighter of the two first. Show up to eight additional models from known makers without a color. Combine the rest and unidentified models in neutral “Other”. Group the legend and tooltip by maker and show subtotals. Keep contributions ranked by volume.

Yearly Recap uses the same colors for daily provider leaders and monthly model leaders. Rank models by total turns in months they led, reusing shades only within the same maker when more than three lead. The winning tool selects the agents scene tone. Canvas labels stay text only.

#### Palette measurements

Each triple follows base, light, dark order. Contrast ratios use the dark card `#111114` or light card `#f6f5f1`. Each ΔE entry gives normal vision / worst simulated CVD, in OKLab ×100 with Machado 2009 at full severity (protanopia, deuteranopia and tritanopia, clipped linear RGB).

| Maker and tool            | Theme | Hex colors                        | Contrast             | Base to light | Light to dark | Base to dark |
| ------------------------- | ----- | --------------------------------- | -------------------- | ------------- | ------------- | ------------ |
| Anthropic · Claude Code   | Dark  | `#d95926` / `#f1a185` / `#89533e` | 4.85 / 9.13 / 3.03   | 17.35/16.05   | 28.35/27.29   | 15.46/9.32   |
| Google · Antigravity      | Dark  | `#3987e5` / `#8ebef8` / `#42658b` | 5.18 / 9.76 / 3.11   | 17.90/14.88   | 29.35/29.13   | 15.31/14.75  |
| OpenAI · Codex CLI        | Dark  | `#199e70` / `#9cdbbc` / `#446a57` | 5.53 / 11.91 / 3.09  | 22.48/20.64   | 35.12/35.02   | 15.14/13.22  |
| Meta · Muse Code (orchid) | Dark  | `#b04aab` / `#e29dde` / `#715a6f` | 3.96 / 9.08 / 3.05   | 21.47/20.83   | 29.51/27.11   | 15.54/9.78   |
| Cursor                    | Dark  | `#c98500` / `#ffd17b` / `#885b09` | 6.14 / 13.16 / 3.18  | 21.54/20.30   | 37.58/35.81   | 16.68/15.40  |
| Anthropic · Claude Code   | Light | `#eb6834` / `#a23a0b` / `#611e05` | 2.93 / 6.12 / 11.35  | 18.21/17.05   | 15.95/13.56   | 34.09/30.54  |
| Google · Antigravity      | Light | `#2a78d6` / `#124888` / `#052044` | 4.05 / 8.34 / 14.85  | 17.54/17.12   | 16.40/15.94   | 33.93/33.05  |
| OpenAI · Codex CLI        | Light | `#1baf7a` / `#076f4c` / `#043920` | 2.58 / 5.68 / 11.95  | 19.30/18.93   | 17.86/17.48   | 37.15/36.40  |
| Meta · Muse Code (orchid) | Light | `#9e3699` / `#661362` / `#2f042c` | 5.59 / 10.49 / 16.39 | 15.67/14.71   | 15.99/13.78   | 31.55/28.39  |
| Cursor                    | Light | `#eda100` / `#a06100` / `#5e3600` | 1.98 / 4.58 / 9.61   | 21.86/21.09   | 18.05/16.80   | 39.86/38.24  |

All within-family pairs clear 15 normal and 8 CVD. Every auxiliary shade and both orchid bases clear 3:1. The fixed light orange, aqua and yellow bases retain the light-mode label or table requirement above.

Adjacent bases in stack order measure 31.84/26.81, 20.94/3.97, 30.65/11.68 and 26.87/10.87 on dark, and 33.59/24.74, 24.04/9.62, 35.23/18.89 and 36.56/25.12 on light. Dark Google and OpenAI drop to 3.97 under tritanopia (minimum 19.56 across protanopia and deuteranopia for that pair). Across all 15 colors, independent minima are 5.74/1.39 dark and 6.00/3.53 light. Missing segments can bring these colors together. Keep the strokes, grouped labels, hatching and value breakdown even when the base hues look distinct.

### Status colors

Status is a separate, fixed scale exposed as `--status-good` `#0ca30c`, `--status-warning` `#fab219`, `--status-serious` `#ec835a`, and `--status-critical` `#d03b3b` (`text-status-good`, `var(--color-status-good)`). It is identical in both themes. On the dark card all four clear 3:1 (good 5.62, warning 10.27, serious 7.15, critical 3.92). On the light card warning (1.68) and serious (2.42) sit below 3:1 by design, so a status color always pairs with an icon or a text label and never carries meaning alone.

When a series means good or bad (success and failure, errors, priced and unpriced, fast and slow), it wears status tokens. When it is just "series 4", it wears a chart slot. Never mix the two in one chart, and never use a chart slot to imply status: slot 6 is green and slot 8 is red only as identities.

### Themes

- **Dark Theme**: A neutral, sophisticated charcoal (e.g., `oklch(0.16 0.005 270)`) rather than saturated deep purple-blue.
- **Light Theme**: A soft, warm off-white (e.g., `oklch(0.99 0.005 90)`) to ensure it feels natural and is easy on the eyes.

## Typography

- **UI & Headings**: We use a typeface that brings character while preserving extreme legibility, such as `Plus Jakarta Sans` or `Manrope`. This provides a warmer, more open feel than typical technical sans-serifs.
- **Data & Code**: We retain a crisp monospace font (like `JetBrains Mono` or `Fira Code`) strictly for displaying data values, IDs, and code snippets.

## Layout & Components

- **De-box the UI**: Remove heavy background cards (`bg-card`). We allow data to sit directly on the canvas, using extremely subtle tonal shifts instead of stark borders to separate content.
- **Navigation**: The sidebar navigation will be lighter and cleaner, potentially utilizing a floating or minimalistic pattern that maximizes the screen real estate for data.
- **Spacing**: We embrace generous whitespace. Elements will be grouped by proximity rather than by drawing explicit lines around them.

## Principles for Future Development

1. **Prioritize Legibility**: The primary purpose of Trace Flow is to observe data. Typography and contrast must always prioritize reading data over aesthetic flourish.
2. **Subtle Transitions**: Use gentle color transitions and shadows (if any). Avoid harsh neon glows unless absolutely necessary for critical alerts.
3. **Consistent Visualization**: Use named provider families for makers and tools, and keep categorical slots consistent across other charts.
