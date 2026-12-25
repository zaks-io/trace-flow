import { describe, expect, it } from 'vitest';
import { deriveRepoLabel } from '../repoLabel';

describe('deriveRepoLabel', () => {
  it('derives owner/repo from a normalized git remote', () => {
    expect(deriveRepoLabel('github.com/acme/widgets', '', 'fp_gh')).toBe('acme/widgets');
  });

  it('strips a scheme, user, and .git suffix from the remote', () => {
    expect(deriveRepoLabel('https://github.com/acme/widgets.git', '', 'fp')).toBe('acme/widgets');
    expect(deriveRepoLabel('git@github.com:acme/widgets.git', '', 'fp')).toBe('acme/widgets');
  });

  it('falls back to a local label from the path when there is no remote', () => {
    expect(deriveRepoLabel('', '/Users/dev/projects/scratch-pad', 'fp_local')).toBe(
      'local: scratch-pad',
    );
  });

  it('falls back to a short fingerprint when neither remote nor path exists', () => {
    expect(deriveRepoLabel('', '', 'abcdef0123456789')).toBe('abcdef01');
  });

  it('prefers the remote over the path when both are present', () => {
    expect(deriveRepoLabel('github.com/acme/widgets', '/tmp/widgets', 'fp')).toBe('acme/widgets');
  });
});
