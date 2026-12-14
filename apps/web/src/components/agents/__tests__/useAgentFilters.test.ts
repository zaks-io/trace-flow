import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { agentsHref, groupHref, readAgentFilters, useAgentFilters } from '../useAgentFilters';

vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams() }));

const home = readAgentFilters(new URLSearchParams(), true);
const follow = (href: string) =>
  readAgentFilters(new URL(href, 'https://example.org').searchParams, false);

describe('dashboard drill-down', () => {
  it('carries the home week to Agents without changing its standalone default', () => {
    expect(home.timeRange).toBe('7d');
    expect(follow('/app/agents').timeRange).toBe('30d');
    expect(follow(agentsHref(home))).toEqual(home);
  });

  it('preserves the chosen measure, range and other filters while narrowing the selected group', () => {
    const params = new URLSearchParams({
      range: 'this-month',
      metric: 'total_tokens',
      sources: 'codex,claude',
      repos: 'one,two',
      models: 'provider/v1+large',
    });
    const state = readAgentFilters(params, true);
    expect(follow(agentsHref(state))).toEqual(state);
    const byModel = follow(groupHref(state, 'codex'));
    expect(byModel).toEqual({ ...state, sources: ['codex'], usageGroupBy: 'model' });
    const byProject = follow(groupHref(byModel, 'provider/v1+large'));
    expect(byProject).toEqual({ ...byModel, usageGroupBy: 'repo' });
    expect(follow(groupHref(byProject, 'two'))).toEqual({ ...byModel, repos: ['two'] });
  });

  it('keeps both selections when the next click precedes the router render', () => {
    let toggleSource: (source: string) => void;
    function Probe() {
      toggleSource = useAgentFilters(366, true).toggleSource;
      return null;
    }
    const browser = {
      location: new URL('https://example.org/app?metric=message_count'),
      history: {
        replaceState(_state: null, _title: string, url: URL) {
          browser.location = url;
        },
      },
    };
    vi.stubGlobal('window', browser);
    try {
      renderToStaticMarkup(createElement(Probe));
      toggleSource!('claude');
      toggleSource!('codex');
      expect(browser.location.searchParams.get('sources')).toBe('claude,codex');
      expect(browser.location.searchParams.get('metric')).toBe('message_count');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('limits chart parameters to supported options and deduplicates selections', () => {
    expect(
      follow('/app/agents?range=7d&metric=unknown&group=__proto__&sources=codex,,bad,codex'),
    ).toEqual({ ...home, sources: ['codex'] });
  });
});
