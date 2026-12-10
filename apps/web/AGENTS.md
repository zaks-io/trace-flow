<!-- BEGIN:nextjs-agent-rules -->

# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

## Testing

Test behavior rather than rendered markup or component source. Do not write
`renderToStaticMarkup` plus `toContain(...)` assertions or tests that read/grep TSX
source for class names or JSX strings — they break on cosmetic changes without verifying
real behavior. Verify behavioral UI changes in the running app when a browser or runtime
is available, or state what could not be verified.
