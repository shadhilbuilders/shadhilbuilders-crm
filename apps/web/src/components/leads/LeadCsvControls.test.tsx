// LeadCsvControls - the browser side of import and export (2026-12-11).
//
// Import reads the chosen file in the browser and hands the text to the
// mutation with the page's projectId; export asks for the download scoped to
// the same project. Both are asserted at the hook boundary (the request shape
// is the contract; the API is not involved).
//
// Mounted with createRoot + act because the file input's change handler and the
// export's click are the behaviour under test - renderToStaticMarkup never runs
// them.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  importMutate: vi.fn(),
  exportMutate: vi.fn(),
}));

vi.mock('@/hooks/queries/crm', () => ({
  useImportLeads: () => ({ mutate: mocks.importMutate, isPending: false }),
  useExportLeadsCsv: () => ({ mutate: mocks.exportMutate, isPending: false }),
}));

import { LeadExportButton, LeadImportButton } from './LeadCsvControls';

let container: HTMLDivElement | null = null;
let root: Root | null = null;

async function mount(node: React.ReactNode) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(node);
  });
  return container;
}

afterEach(async () => {
  await act(async () => {
    root?.unmount();
  });
  root = null;
  container?.remove();
  container = null;
  vi.clearAllMocks();
});

describe('LeadImportButton', () => {
  it('reads the chosen CSV and posts its text with the current project', async () => {
    const host = await mount(<LeadImportButton projectId="proj-1" />);
    const input = host.querySelector<HTMLInputElement>('input[type="file"]');
    expect(input).not.toBeNull();
    expect(input?.accept).toBe('.csv,text/csv');

    const file = new File(['name,phone\nAsha,9876543210'], 'leads.csv', { type: 'text/csv' });
    Object.defineProperty(input, 'files', { value: [file] });

    await act(async () => {
      input?.dispatchEvent(new Event('change', { bubbles: true }));
    });

    expect(mocks.importMutate).toHaveBeenCalledWith(
      { projectId: 'proj-1', csv: 'name,phone\nAsha,9876543210' },
      expect.objectContaining({ onSuccess: expect.any(Function) }),
    );
  });

  it('sends nothing when no project is open', async () => {
    const host = await mount(<LeadImportButton projectId={null} />);
    const input = host.querySelector<HTMLInputElement>('input[type="file"]');
    const file = new File(['name,phone\nAsha,9876543210'], 'leads.csv', { type: 'text/csv' });
    Object.defineProperty(input, 'files', { value: [file] });

    await act(async () => {
      input?.dispatchEvent(new Event('change', { bubbles: true }));
    });

    expect(mocks.importMutate).not.toHaveBeenCalled();
  });
});

describe('LeadExportButton', () => {
  it('asks for the export of the current project', async () => {
    const host = await mount(<LeadExportButton projectId="proj-1" />);
    const button = host.querySelector<HTMLButtonElement>('button[data-qa="leads-export-button"]');
    expect(button).not.toBeNull();

    await act(async () => {
      button?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(mocks.exportMutate).toHaveBeenCalledWith(
      { projectId: 'proj-1' },
      expect.objectContaining({ onError: expect.any(Function) }),
    );
  });
});
