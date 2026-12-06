import { defineAppConfig } from 'likec4/config';

// The Web app ships only its dark theme, so the map opens dark too.
export default defineAppConfig({
  title: 'Trace Flow architecture',
  theme: 'dark',
  customization: './theme/customization.tsx',
  publicDir: './theme/public',
});
