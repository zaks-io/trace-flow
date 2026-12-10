'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useAction } from 'convex/react';
import { api } from '@trace-flow/convex/_generated/api';
import {
  DEFAULT_API_KEY_NAME,
  getPrimaryApiKey,
  sortApiKeys,
  type ApiKeyLike,
} from './useDefaultApiKey.shared';

const DEFAULT_API_KEY_TTL_MS = 90 * 24 * 60 * 60 * 1000;

interface CreatedDefaultKeyState {
  id: unknown;
  key: string;
  seenInList: boolean;
}

export function useDefaultApiKey<T extends ApiKeyLike>(
  apiKeys: readonly T[],
  enabled: boolean,
): {
  sortedApiKeys: T[];
  primaryApiKey: T | null;
  createdDefaultKey: string | null;
  createdDefaultKeyId: unknown;
  clearCreatedDefaultKey: (id?: unknown) => void;
  isCreatingDefaultKey: boolean;
  defaultKeyError: string | null;
} {
  const createApiKey = useAction(api.apiKeys.createKey);
  const [createdDefaultKeyState, setCreatedDefaultKeyState] =
    useState<CreatedDefaultKeyState | null>(null);
  const [isCreatingDefaultKey, setIsCreatingDefaultKey] = useState(false);
  const [defaultKeyError, setDefaultKeyError] = useState<string | null>(null);
  const hasAttemptedCreation = useRef(false);

  const sortedApiKeys = useMemo(() => sortApiKeys(apiKeys), [apiKeys]);
  const primaryApiKey = useMemo(() => getPrimaryApiKey(apiKeys), [apiKeys]);

  const clearCreatedDefaultKey = useCallback((id?: unknown) => {
    setCreatedDefaultKeyState((current) => {
      if (!current) return null;
      if (id !== undefined && current.id !== id) return current;
      return null;
    });
  }, []);

  useEffect(() => {
    if (!createdDefaultKeyState) return;
    const existsInList = apiKeys.some((apiKey) => apiKey._id === createdDefaultKeyState.id);
    if (existsInList && !createdDefaultKeyState.seenInList) {
      setCreatedDefaultKeyState({ ...createdDefaultKeyState, seenInList: true });
    } else if (!existsInList && createdDefaultKeyState.seenInList) {
      // The auto-created default key appeared in the list and was subsequently deleted.
      setCreatedDefaultKeyState(null);
    }
  }, [apiKeys, createdDefaultKeyState]);

  useEffect(() => {
    if (primaryApiKey) {
      hasAttemptedCreation.current = false;
      setDefaultKeyError(null);
    }
  }, [primaryApiKey]);

  useEffect(() => {
    if (!enabled || primaryApiKey || hasAttemptedCreation.current) {
      return;
    }

    hasAttemptedCreation.current = true;
    setIsCreatingDefaultKey(true);
    setDefaultKeyError(null);

    void createApiKey({
      expiresAt: Date.now() + DEFAULT_API_KEY_TTL_MS,
      name: DEFAULT_API_KEY_NAME,
    })
      .then((created) => {
        if (created && typeof created === 'object' && 'key' in created) {
          setCreatedDefaultKeyState({
            id: created.id,
            key: created.key,
            seenInList: false,
          });
        }
      })
      .catch((error: unknown) => {
        hasAttemptedCreation.current = false;
        setDefaultKeyError(
          error instanceof Error ? error.message : 'Failed to create default API key',
        );
      })
      .finally(() => {
        setIsCreatingDefaultKey(false);
      });
  }, [createApiKey, enabled, primaryApiKey]);

  return {
    sortedApiKeys,
    primaryApiKey,
    createdDefaultKey: createdDefaultKeyState?.key ?? null,
    createdDefaultKeyId: createdDefaultKeyState?.id ?? null,
    clearCreatedDefaultKey,
    isCreatingDefaultKey,
    defaultKeyError,
  };
}
