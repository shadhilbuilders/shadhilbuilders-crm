import { describe, expect, it } from 'vitest';

import { decideProjectAccess } from '@/lib/server/project-access';
import type { ProjectLookup, SessionIdentity, TenantResult } from '@/lib/server/tenant';

const project: ProjectLookup = {
  id: 'proj-metro',
  slug: 'shadhil-metro-heights',
  name: 'Shadhil Metro Heights',
  isMember: true,
};

function identity(role: string): SessionIdentity {
  return {
    userId: 'user-1',
    role,
    organizationId: 'org-1',
    email: 'someone@example.com',
  };
}

const hidden: TenantResult<ProjectLookup> = { ok: false, failure: { kind: 'not-found' } };

describe('decideProjectAccess', () => {
  describe('protects= a staffed caller is not shown an access notice', () => {
    it('renders the project', () => {
      expect(decideProjectAccess({ ok: true, data: project }, identity('ENGINEER'))).toBe(
        'show-project',
      );
    });
  });

  describe('protects= an org member who is not on the project is told, not 404ed', () => {
    it('shows the notice when the lookup resolves but staffing is false', () => {
      const notStaffed: TenantResult<ProjectLookup> = {
        ok: true,
        data: { ...project, isMember: false },
      };

      expect(decideProjectAccess(notStaffed, identity('MANAGER'))).toBe('show-notice');
    });

    it('sends an ENGINEER miss to the guard so it answers 404, not a 200 body', () => {
      // project_select_team_member makes a hidden project indistinguishable from a
      // missing one, so no role can say which it is. The 404 comes from the org
      // layout (the last place a status can be set) and the root not-found page
      // explains both reasons.
      expect(decideProjectAccess(hidden, identity('ENGINEER'))).toBe('pass-to-guard');
    });
  });

  describe('protects= every unresolved project still answers 404', () => {
    it('hands an unresolved project to the guard for an OWNER', () => {
      expect(decideProjectAccess(hidden, identity('OWNER'))).toBe('pass-to-guard');
    });

    it('hands an unresolved project to the guard for a MANAGER', () => {
      expect(decideProjectAccess(hidden, identity('MANAGER'))).toBe('pass-to-guard');
    });
  });

  describe('protects= the guard still owns session and outage failures', () => {
    it('passes an ENGINEER with no session to the guard so it can redirect to login', () => {
      expect(decideProjectAccess(hidden, null)).toBe('pass-to-guard');
    });

    it('passes an ENGINEER to the guard when the backend is down', () => {
      const outage: TenantResult<ProjectLookup> = {
        ok: false,
        failure: { kind: 'unavailable', status: 503 },
      };

      expect(decideProjectAccess(outage, identity('ENGINEER'))).toBe('pass-to-guard');
    });

    it('passes an ENGINEER to the guard when the rotation gate is shut', () => {
      const gate: TenantResult<ProjectLookup> = {
        ok: false,
        failure: { kind: 'password-change-required' },
      };

      expect(decideProjectAccess(gate, identity('ENGINEER'))).toBe('pass-to-guard');
    });
  });
});
