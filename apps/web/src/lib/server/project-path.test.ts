import { describe, expect, it } from 'vitest';

import { projectSlugFromPath } from '@/lib/server/project-path';

describe('projectSlugFromPath', () => {
  it('protects= the org layout only pre-resolves real project routes', () => {
    const cases: Array<[string, string | null]> = [
      ['/demo/projects/demo-villas/leads', 'demo-villas'],
      ['/demo/projects/demo-villas', 'demo-villas'],
      ['/demo/projects/demo-villas/', 'demo-villas'],
      ['/demo/projects/demo-villas/site/cmume5udc0008nhu8q81wlbx9', 'demo-villas'],
      ['/demo/settings', null],
      ['/demo/projects', null],
      ['/demo/projects/', null],
      ['/projects/demo-villas/leads', null],
      ['/demo/projects/shadhil%2Dmetro', 'shadhil-metro'],
      ['/demo/projects/%2E%2E', null],
      ['/demo/projects/%E0%A4%A', null],
      ['/', null],
      ['', null],
    ];

    for (const [pathname, expected] of cases) {
      expect([pathname, projectSlugFromPath(pathname)]).toEqual([pathname, expected]);
    }
  });
});
