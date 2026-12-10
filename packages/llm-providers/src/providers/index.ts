import type { ProviderId } from '../types';
import { anthropic } from './anthropic';
import { google } from './google';
import { groq } from './groq';
import { meta } from './meta';
import { openai } from './openai';
import { openrouter } from './openrouter';
import { typesafe } from './typesafe';
import type { Provider } from './types';

export const PROVIDERS: Record<ProviderId, Provider> = {
  openai,
  anthropic,
  google,
  openrouter,
  groq,
  meta,
  typesafe,
};

export function getProvider(id: ProviderId): Provider {
  return PROVIDERS[id];
}
