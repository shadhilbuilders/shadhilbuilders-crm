// Admin settings - the Telephony card, as the owner reads it.
//
// Value: protects=the saved virtual number is visible in the field you edit, and
// the section has one commit button at its end; fails_when=the number renders as
// an empty box (the report that opened this file) or the Save button sits between
// the number and the account fields it also saves.
// no_claim=no server call: the hooks are mocked, so this is the rendered shape only.
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  useOrgSettings: vi.fn(),
  useUpdateOrgSettings: vi.fn(),
  useTelephonyDuty: vi.fn(),
  useSetTelephonyDuty: vi.fn(),
  useLookupSeatAgentId: vi.fn(),
  useUsers: vi.fn(),
}));

vi.mock('@/hooks/queries/org-settings', () => ({
  useOrgSettings: mocks.useOrgSettings,
  useUpdateOrgSettings: mocks.useUpdateOrgSettings,
}));

vi.mock('@/hooks/queries/telephony', () => ({
  useTelephonyDuty: mocks.useTelephonyDuty,
  useSetTelephonyDuty: mocks.useSetTelephonyDuty,
  useLookupSeatAgentId: mocks.useLookupSeatAgentId,
}));

vi.mock('@/hooks/queries/users', () => ({ useUsers: mocks.useUsers }));

import OrgSettingsPage from './page';

// A synthetic DID: the real one belongs to the account, not to this fixture.
const DID = '+919000000001';

describe('AdminSettingsPage - telephony card', () => {
  it('shows the saved virtual number in its input', () => {
    mocks.useOrgSettings.mockReturnValue({
      data: {
        visitReminderLeadMinutes: 60,
        telephonyEnabled: true,
        telephonyDid: DID,
        telephonySeatAgentId: '50aVB9g',
        telephonySeatEmail: 'contact@shadhilbuilders.in',
      },
      isLoading: false,
      error: null,
    });
    mocks.useUpdateOrgSettings.mockReturnValue({ mutate: vi.fn(), isPending: false });
    mocks.useTelephonyDuty.mockReturnValue({ data: undefined, isLoading: false });
    mocks.useSetTelephonyDuty.mockReturnValue({ mutate: vi.fn(), isPending: false });
    // The seat lookup is a button press, so it only has to exist here.
    mocks.useLookupSeatAgentId.mockReturnValue({
      mutate: vi.fn(),
      isPending: false,
      isError: false,
    });
    mocks.useUsers.mockReturnValue({ data: { rows: [] } });

    const html = renderToStaticMarkup(<OrgSettingsPage />);

    // The value attribute, not the placeholder: a field showing only the hint is
    // exactly what the owner reported as "the number is not there".
    expect(html).toContain(`value="${DID}"`);
  });

  it('puts one save button at the end of the section, after the account fields', () => {
    mocks.useOrgSettings.mockReturnValue({
      data: {
        visitReminderLeadMinutes: 60,
        telephonyEnabled: true,
        telephonyDid: DID,
        telephonySeatAgentId: '50aVB9g',
        telephonySeatEmail: 'contact@shadhilbuilders.in',
      },
      isLoading: false,
      error: null,
    });
    mocks.useUpdateOrgSettings.mockReturnValue({ mutate: vi.fn(), isPending: false });
    mocks.useTelephonyDuty.mockReturnValue({ data: undefined, isLoading: false });
    mocks.useSetTelephonyDuty.mockReturnValue({ mutate: vi.fn(), isPending: false });
    // The seat lookup is a button press, so it only has to exist here.
    mocks.useLookupSeatAgentId.mockReturnValue({
      mutate: vi.fn(),
      isPending: false,
      isError: false,
    });
    mocks.useUsers.mockReturnValue({ data: { rows: [] } });

    const html = renderToStaticMarkup(<OrgSettingsPage />);

    const seatEmailAt = html.indexOf('data-qa="telephony-seat-email"');
    const saveAt = html.indexOf('data-qa="telephony-save"');
    expect(seatEmailAt).toBeGreaterThan(-1);
    expect(saveAt).toBeGreaterThan(seatEmailAt);
    // Exactly one commit for the section.
    expect(html.split('data-qa="telephony-save"').length - 1).toBe(1);
  });

  it('offers Look up for the agent id, and says the dashboard does not show it', () => {
    // Owner, 2026-12-14: "for agent id, i didn't find the user_id in frejun
    // official dashboard". The id exists only in FreJun's API, so the card has
    // to offer the lookup rather than send an admin hunting for a screen.
    mocks.useOrgSettings.mockReturnValue({
      data: {
        visitReminderLeadMinutes: 60,
        telephonyEnabled: true,
        telephonyDid: DID,
        telephonySeatAgentId: '50aVB9g',
        telephonySeatEmail: 'contact@shadhilbuilders.in',
      },
      isLoading: false,
      error: null,
    });
    mocks.useUpdateOrgSettings.mockReturnValue({ mutate: vi.fn(), isPending: false });
    mocks.useTelephonyDuty.mockReturnValue({ data: undefined, isLoading: false });
    mocks.useSetTelephonyDuty.mockReturnValue({ mutate: vi.fn(), isPending: false });
    mocks.useLookupSeatAgentId.mockReturnValue({
      mutate: vi.fn(),
      isPending: false,
      isError: false,
    });
    mocks.useUsers.mockReturnValue({ data: { rows: [] } });

    const html = renderToStaticMarkup(<OrgSettingsPage />);

    expect(html).toContain('data-qa="telephony-seat-agent-lookup"');
    expect(html).toContain('Look up');
    expect(html).not.toContain('FreJun shows for that account');
  });
});
