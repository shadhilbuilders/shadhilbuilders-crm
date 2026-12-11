// MarketingGrantsCard - the grant list, the empty state and the remove control.
//
// The empty state is the point of this test: revoking the last grant empties the
// manager's whole workspace, so the copy has to say so before anyone does it.
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/hooks/queries/users', () => ({
  useUserMarketingProjects: vi.fn(),
  useGrantMarketingProject: () => ({ mutate: vi.fn(), isPending: false }),
  useRevokeMarketingProject: () => ({ mutate: vi.fn(), isPending: false }),
}));

vi.mock('@/hooks/queries/projects', () => ({
  useProjects: () => ({
    data: [
      { id: 'proj-1', name: 'Palm Grove' },
      { id: 'proj-2', name: 'Lake View' },
    ],
  }),
}));

import { useUserMarketingProjects } from '@/hooks/queries/users';

import { MarketingGrantsCard } from './MarketingGrantsCard';

const mockedGrants = vi.mocked(useUserMarketingProjects);

function grantsResult(projects: Array<{ projectId: string; name: string; slug: string }>): never {
  return {
    data: { projects },
    isLoading: false,
    error: null,
    refetch: vi.fn(),
  } as never;
}

describe('MarketingGrantsCard', () => {
  it('says a manager with no grant opens an empty workspace', () => {
    mockedGrants.mockReturnValue(grantsResult([]));
    const html = renderToStaticMarkup(<MarketingGrantsCard userId="u-1" userName="Asha" />);
    expect(html).toContain('No project granted yet.');
    expect(html).toContain('empty workspace');
  });

  it('lists a granted project with its own remove control', () => {
    mockedGrants.mockReturnValue(
      grantsResult([{ projectId: 'proj-1', name: 'Palm Grove', slug: 'palm-grove' }]),
    );
    const html = renderToStaticMarkup(<MarketingGrantsCard userId="u-1" userName="Asha" />);
    expect(html).toContain('Palm Grove');
    expect(html).toContain('data-qa="user-marketing-grant-remove-proj-1"');
    expect(html).not.toContain('No project granted yet.');
  });
});
